//! Flush data before atomic publication, then commit the directory entry.
use std::{fs::File, io, path::Path};
use tempfile::NamedTempFile;

pub(super) fn create_dir_all(path: &Path) -> io::Result<()> {
    if path.is_dir() {
        return Ok(());
    }
    #[cfg(unix)]
    let created = {
        let mut directories = Vec::new();
        let mut directory = path;
        while !directory.is_dir() {
            directories.push(directory.to_path_buf());
            directory = directory
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
        }
        directories
    };
    std::fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        for directory in &created {
            File::open(directory)?.sync_all()?;
        }
        if let Some(directory) = created.last() {
            synchronize_parent(directory)?;
        }
    }
    Ok(())
}

fn synchronize_parent(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        File::open(parent)?.sync_all()?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// tempfile provides atomic publication on Unix; Windows also needs the platform's
/// write-through move after synchronizing data, rather than a delayed rename.
pub(super) fn persist(file: NamedTempFile, destination: &Path, replace: bool) -> io::Result<()> {
    publish(file, destination, replace, File::sync_all)
}

fn publish(
    file: NamedTempFile,
    destination: &Path,
    replace: bool,
    synchronize: impl FnOnce(&File) -> io::Result<()>,
) -> io::Result<()> {
    // Never make an unsynchronized object reusable by its permanent hash. A
    // failed writer can be retried without trusting partially written payloads.
    synchronize(file.as_file())?;
    #[cfg(not(windows))]
    {
        if replace {
            file.persist(destination).map_err(|error| error.error)?;
        } else {
            file.persist_noclobber(destination)
                .map_err(|error| error.error)?;
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MoveFileExW, SetFileAttributesW, FILE_ATTRIBUTE_NORMAL, MOVEFILE_REPLACE_EXISTING,
            MOVEFILE_WRITE_THROUGH,
        };
        let mut temporary = file.into_temp_path();
        let from: Vec<u16> = temporary.as_os_str().encode_wide().chain(Some(0)).collect();
        let to: Vec<u16> = destination
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        let flags = MOVEFILE_WRITE_THROUGH
            | if replace {
                MOVEFILE_REPLACE_EXISTING
            } else {
                0
            };
        // SAFETY: both UTF-16 paths are NUL-terminated and live through these calls.
        unsafe {
            if SetFileAttributesW(from.as_ptr(), FILE_ATTRIBUTE_NORMAL) == 0
                || MoveFileExW(from.as_ptr(), to.as_ptr(), flags) == 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        temporary.disable_cleanup(true);
    }
    synchronize_parent(destination)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Write};

    #[test]
    fn durable_publication_preserves_noclobber_and_atomic_replacement() {
        let parent = tempfile::tempdir().unwrap();
        let destination = parent.path().join("record");
        for (bytes, replace, accepted) in [
            (b"first".as_slice(), false, true),
            (b"collision".as_slice(), false, false),
            (b"updated".as_slice(), true, true),
        ] {
            let mut file = NamedTempFile::new_in(parent.path()).unwrap();
            file.write_all(bytes).unwrap();
            let result = persist(file, &destination, replace);
            assert_eq!(result.is_ok(), accepted);
            if !accepted {
                assert_eq!(result.unwrap_err().kind(), io::ErrorKind::AlreadyExists);
            }
        }
        assert_eq!(fs::read(destination).unwrap(), b"updated");
    }

    #[test]
    fn writeback_failure_never_publishes_or_overwrites_a_reusable_record() {
        let parent = tempfile::tempdir().unwrap();
        let destination = parent.path().join("record");
        fs::write(&destination, b"previous durable value").unwrap();
        for (target, replace) in [
            (&destination, true),
            (&parent.path().join("new-object"), false),
        ] {
            let mut file = NamedTempFile::new_in(parent.path()).unwrap();
            file.write_all(b"uncommitted data").unwrap();
            let temporary = file.path().to_path_buf();
            let result = publish(file, target, replace, |_| {
                Err(io::Error::other("fixture writeback failure"))
            });
            assert!(result.is_err());
            assert!(!temporary.exists());
            assert_eq!(fs::read(&destination).unwrap(), b"previous durable value");
            assert!(!parent.path().join("new-object").exists());
        }
        let mut file = NamedTempFile::new_in(parent.path()).unwrap();
        file.write_all(b"valid retry").unwrap();
        persist(file, &destination, true).unwrap();
        assert_eq!(fs::read(&destination).unwrap(), b"valid retry");
    }
}
