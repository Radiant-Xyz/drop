//! Private RAR scratch ownership. A crashed process releases its advisory lock;
//! later ingests reclaim only marked, unlocked directories created by this module.
use anyhow::Result;
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::Path,
};
const PREFIX: &str = ".rar-decoder-";
const OWNER: &str = ".drop-owner";
const MARKER: &[u8] = b"drop-cas-rar-scratch-v1\n";
pub(super) struct Scratch {
    // Fields drop in declaration order: close the marker before deleting its directory.
    _owner: File,
    directory: tempfile::TempDir,
}
impl Scratch {
    pub fn new(parent: &Path) -> Result<Self> {
        {
            // Serialize reapers, including the close-before-delete step on Windows.
            let gc = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(parent.join(".rar-scratch-gc.lock"))?;
            if gc.try_lock().is_ok() {
                for entry in fs::read_dir(parent)? {
                    let entry = entry?;
                    if !entry.file_name().to_string_lossy().starts_with(PREFIX)
                        || !entry.file_type()?.is_dir()
                    {
                        continue;
                    }
                    let marker = entry.path().join(OWNER);
                    if !fs::symlink_metadata(&marker).is_ok_and(|meta| meta.file_type().is_file()) {
                        continue;
                    }
                    let Ok(mut owner) = OpenOptions::new().read(true).write(true).open(&marker)
                    else {
                        continue;
                    };
                    if owner.try_lock().is_err() {
                        continue;
                    }
                    let mut contents = Vec::new();
                    Read::by_ref(&mut owner)
                        .take((MARKER.len() + 1) as u64)
                        .read_to_end(&mut contents)?;
                    if contents != MARKER {
                        continue;
                    }
                    // Windows cannot remove the still-open marker. No archive task reuses a
                    // previously allocated directory; concurrent reapers may only race each other.
                    drop(owner);
                    match fs::remove_dir_all(entry.path()) {
                        Ok(()) => {}
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                        Err(error) => return Err(error.into()),
                    }
                }
            }
        }
        let directory = tempfile::Builder::new().prefix(PREFIX).tempdir_in(parent)?;
        let mut owner = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(directory.path().join(OWNER))?;
        // Some network filesystems do not support advisory locking. Normal RAII
        // cleanup still works there; leave the marker empty to disable crash reaping.
        if owner.try_lock().is_ok() {
            owner.write_all(MARKER)?;
            owner.sync_data()?;
        }
        Ok(Self {
            _owner: owner,
            directory,
        })
    }
    pub fn path(&self) -> &Path {
        self.directory.path()
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scratch_reclaims_only_owned_inactive_directories() {
        let parent = tempfile::tempdir().unwrap();
        let active = Scratch::new(parent.path()).unwrap();
        let active_path = active.path().to_path_buf();
        let stale = Scratch::new(parent.path()).unwrap();
        let Scratch {
            _owner: owner,
            directory,
        } = stale;
        drop(owner);
        let stale_path = directory.keep();
        let unmarked = parent.path().join(".rar-decoder-user-data");
        fs::create_dir(&unmarked).unwrap();
        fs::write(unmarked.join("keep"), b"user fixture").unwrap();
        let next = Scratch::new(parent.path()).unwrap();
        assert!(active_path.is_dir());
        assert!(!stale_path.exists());
        assert!(unmarked.join("keep").exists());
        let next_path = next.path().to_path_buf();
        drop(next);
        assert!(!next_path.exists());
        drop(active);
        assert!(!active_path.exists());
    }
}
