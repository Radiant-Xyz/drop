//! Handle-relative filesystem access. Each parent component is opened without
//! following symlinks, including Windows reparse points, before touching a leaf.
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, OpenOptions},
};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
};

pub struct Root {
    directory: Dir,
    path: PathBuf,
}

impl Root {
    pub fn open(path: &Path) -> io::Result<Self> {
        Ok(Self {
            directory: Dir::open_ambient_dir(path, ambient_authority())?,
            path: path.into(),
        })
    }
    pub fn try_clone(&self) -> io::Result<Self> {
        Ok(Self {
            directory: self.directory.try_clone()?,
            path: self.path.clone(),
        })
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn entries(&self) -> io::Result<Vec<std::ffi::OsString>> {
        self.directory
            .entries()?
            .map(|entry| entry.map(|entry| entry.file_name()))
            .collect()
    }
    pub fn lock_install(&self) -> anyhow::Result<super::FileLock> {
        self.lock_exclusive(false)
    }
    /// Pool ownership follows the directory across bind mounts and container
    /// namespaces. Unlike an installation, a pool is retained during removal.
    pub fn lock_store(&self, wait: bool) -> anyhow::Result<super::FileLock> {
        let lock = self.open_lock(&self.path.join(".drop-cas-writer.lock"))?;
        if !lock.metadata()?.is_file() {
            anyhow::bail!("CAS writer lock is not a regular file");
        }
        lock.sync_all()?;
        self.sync_directory(&self.path)?;
        Self::acquire_lock(lock, wait)
    }
    pub fn lock_exclusive(&self, wait: bool) -> anyhow::Result<super::FileLock> {
        // Keep the lock outside the game directory so Windows can remove the
        // installation while its operation still owns the lease. Persistent lock
        // files must not be unlinked while another process could be waiting.
        let canonical = fs::canonicalize(&self.path)?;
        let parent = canonical
            .parent()
            .ok_or_else(|| io::Error::other("Cannot own a filesystem root"))?;
        let parent_root = Root::open(parent)?;
        let identity = blake3::hash(canonical.as_os_str().as_encoded_bytes());
        let lock = parent_root.open_lock(&parent.join(format!(".drop-cas-lock-{identity}")))?;
        Self::acquire_lock(lock, wait)
    }
    fn acquire_lock(lock: fs::File, wait: bool) -> anyhow::Result<super::FileLock> {
        if wait {
            lock.lock()?;
        } else {
            lock.try_lock().map_err(|error| {
                anyhow::anyhow!("Another operation is using this directory: {error}")
            })?;
        }
        Ok(super::FileLock::held(lock))
    }
    fn relative(&self, path: &Path) -> io::Result<PathBuf> {
        let relative = path
            .strip_prefix(&self.path)
            .map_err(|_| io::Error::other("Path outside install root"))?;
        if relative
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
        {
            return Err(io::Error::other("Invalid relative filesystem path"));
        }
        Ok(relative.into())
    }
    fn directory(&self, relative: &Path, create: bool) -> io::Result<Dir> {
        let mut dir = self.directory.try_clone()?;
        for component in relative.components() {
            let Component::Normal(name) = component else {
                return Err(io::Error::other("Invalid directory component"));
            };
            if create {
                match dir.create_dir(name) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(error),
                }
            }
            dir = dir.open_dir_nofollow(name)?;
        }
        Ok(dir)
    }
    fn parent(&self, path: &Path, create: bool) -> io::Result<(Dir, PathBuf)> {
        let relative = self.relative(path)?;
        let name = relative
            .file_name()
            .ok_or_else(|| io::Error::other("Missing filename"))?
            .into();
        let dir = self.directory(relative.parent().unwrap_or(Path::new("")), create)?;
        Ok((dir, name))
    }
    pub fn create_dir_all(&self, path: &Path) -> io::Result<()> {
        self.directory(&self.relative(path)?, true).map(|_| ())
    }
    pub fn open_file(&self, path: &Path) -> io::Result<fs::File> {
        let (dir, name) = self.parent(path, false)?;
        if !dir.symlink_metadata(&name)?.is_file() {
            return Err(io::Error::other("Install path is not a regular file"));
        }
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_fs_ext::OpenOptionsSyncExt;
            options.nonblock(true);
        }
        let file = dir.open_with(name, &options)?.into_std();
        if !file.metadata()?.is_file() {
            return Err(io::Error::other(
                "Install path changed to a non-regular file",
            ));
        }
        Ok(file)
    }
    pub fn create_new(&self, path: &Path) -> io::Result<fs::File> {
        let (dir, name) = self.parent(path, true)?;
        Ok(dir
            .open_with(
                name,
                OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .follow(FollowSymlinks::No),
            )?
            .into_std())
    }
    pub fn open_lock(&self, path: &Path) -> io::Result<fs::File> {
        let (dir, name) = self.parent(path, true)?;
        Ok(dir
            .open_with(
                name,
                OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create(true)
                    .follow(FollowSymlinks::No),
            )?
            .into_std())
    }
    /// Only for owned scratch files. Unlink rather than truncating an inode which
    /// might have another hard link outside the installation.
    pub fn create_file(&self, path: &Path) -> io::Result<fs::File> {
        let (dir, name) = self.parent(path, true)?;
        match dir.remove_file(&name) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        Ok(dir
            .open_with(
                name,
                OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .follow(FollowSymlinks::No),
            )?
            .into_std())
    }
    pub fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        let mut data = Vec::new();
        self.open_file(path)?.read_to_end(&mut data)?;
        Ok(data)
    }
    pub fn write(&self, path: &Path, bytes: &[u8]) -> io::Result<()> {
        self.create_file(path)?.write_all(bytes)
    }
    pub fn copy(&self, from: &Path, to: &Path) -> io::Result<u64> {
        io::copy(&mut self.open_file(from)?, &mut self.create_file(to)?)
    }
    pub fn metadata(&self, path: &Path) -> io::Result<fs::Metadata> {
        self.open_file(path)?.metadata()
    }
    pub fn symlink_metadata(&self, path: &Path) -> io::Result<cap_std::fs::Metadata> {
        let (dir, name) = self.parent(path, false)?;
        dir.symlink_metadata(name)
    }
    pub fn is_file(&self, path: &Path) -> bool {
        self.metadata(path).is_ok_and(|m| m.is_file())
    }
    pub fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        let (from_dir, from_name) = self.parent(from, false)?;
        let (to_dir, to_name) = self.parent(to, true)?;
        from_dir.rename(from_name, &to_dir, to_name)
    }
    pub fn hard_link(&self, from: &Path, to: &Path) -> io::Result<()> {
        let (from_dir, from_name) = self.parent(from, false)?;
        let (to_dir, to_name) = self.parent(to, true)?;
        from_dir.hard_link(from_name, &to_dir, to_name)
    }
    pub fn remove_file(&self, path: &Path) -> io::Result<()> {
        let (dir, name) = self.parent(path, false)?;
        dir.remove_file(name)
    }
    pub fn remove_dir(&self, path: &Path) -> io::Result<()> {
        let (dir, name) = self.parent(path, false)?;
        dir.remove_dir(name)
    }
    pub fn remove_dir_all(&self, path: &Path) -> io::Result<()> {
        let (dir, name) = self.parent(path, false)?;
        // Fail closed on a substituted staging link, rather than following it.
        let owned = dir.open_dir_nofollow(&name)?;
        drop(owned);
        dir.remove_dir_all(name)
    }
    pub fn remove_owned_if_empty(self) -> io::Result<()> {
        self.directory.remove_open_dir()
    }
    pub fn set_permissions(&self, path: &Path, permissions: fs::Permissions) -> io::Result<()> {
        self.open_file(path)?.set_permissions(permissions)
    }
    pub fn sync_directory(&self, path: &Path) -> io::Result<()> {
        #[cfg(unix)]
        {
            self.directory(&self.relative(path)?, false)?
                .open(".")?
                .sync_all()?;
        }
        #[cfg(not(unix))]
        let _ = path;
        Ok(())
    }
    pub fn hash_file(&self, path: &Path) -> anyhow::Result<String> {
        super::hash_reader(self.open_file(path)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn symlink_parents_cannot_escape_for_reads_writes_or_cleanup() {
        let install = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("keep"), b"player data").unwrap();
        std::os::unix::fs::symlink(outside.path(), install.path().join("linked")).unwrap();
        let root = Root::open(install.path()).unwrap();
        let linked = install.path().join("linked/keep");
        assert!(root.read(&linked).is_err());
        assert!(root.write(&linked, b"replacement").is_err());
        assert!(root.remove_file(&linked).is_err());
        assert!(root.remove_dir_all(&install.path().join("linked")).is_err());
        assert_eq!(
            fs::read(outside.path().join("keep")).unwrap(),
            b"player data"
        );
    }

    #[test]
    fn scratch_replacement_never_truncates_external_hard_links() {
        let install = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("keep"), b"player data").unwrap();
        let scratch = install.path().join("scratch");
        fs::hard_link(outside.path().join("keep"), &scratch).unwrap();
        Root::open(install.path())
            .unwrap()
            .write(&scratch, b"new data")
            .unwrap();
        assert_eq!(
            fs::read(outside.path().join("keep")).unwrap(),
            b"player data"
        );
    }

    #[cfg(unix)]
    #[test]
    fn hard_link_creates_sibling_and_blocks_symlink_escape() {
        let install = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), install.path().join("linked")).unwrap();
        let root = Root::open(install.path()).unwrap();

        let source = install.path().join("config.ini");
        let sibling = install.path().join("config.ini.modified.20261217");
        fs::write(&source, b"player config").unwrap();

        root.hard_link(&source, &sibling).unwrap();
        assert_eq!(fs::read(&sibling).unwrap(), b"player config");

        assert!(
            root.hard_link(&source, &install.path().join("linked/escaped"))
                .is_err()
        );
        assert!(!outside.path().join("escaped").exists());
    }
}
