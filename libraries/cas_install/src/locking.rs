use std::fs::File;

/// Explicit release matters when a fork/duplicate briefly retains the same open
/// file description: closing only our descriptor would leave its lease held.
#[derive(Debug)]
pub struct FileLock(File);
impl FileLock {
    pub(crate) fn held(file: File) -> Self {
        Self(file)
    }
}
impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

#[cfg(test)]
mod tests {
    use crate::Root;

    #[test]
    fn pool_ownership_follows_the_directory_when_its_path_changes() {
        let parent = tempfile::tempdir().unwrap();
        let original = parent.path().join("pool");
        let moved = parent.path().join("renamed-pool");
        std::fs::create_dir(&original).unwrap();
        let first = Root::open(&original).unwrap().lock_store(false).unwrap();
        std::fs::rename(&original, &moved).unwrap();
        let alias = Root::open(&moved).unwrap();
        assert!(alias.lock_store(false).is_err());
        drop(first);
        assert!(alias.lock_store(false).is_ok());
    }

    #[test]
    fn ending_a_lease_releases_it_even_if_an_inherited_handle_remains_open() {
        let parent = tempfile::tempdir().unwrap();
        let path = parent.path().join("game");
        std::fs::create_dir(&path).unwrap();
        let root = Root::open(&path).unwrap();
        let first = root.lock_install().unwrap();
        let inherited = first.0.try_clone().unwrap();
        assert!(root.lock_install().is_err());
        drop(first);
        let next = root
            .lock_install()
            .expect("an inherited descriptor retained the expired lease");
        drop(inherited);
        assert!(
            root.lock_install().is_err(),
            "closing an old descriptor released the new owner's lease"
        );
        drop(next);
        assert!(root.lock_install().is_ok());
    }
}
