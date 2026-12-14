//! Serialized, atomic state updates. Invalid existing state is never replaced.
use super::Root;
use anyhow::{Context, Result};
use serde::{Serialize, de::DeserializeOwned};
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

pub fn read_state<T: DeserializeOwned + Default>(path: &Path) -> Result<T> {
    let parent = path.parent().context("State path has no parent")?;
    let root = match Root::open(parent) {
        Ok(root) => root,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(T::default()),
        Err(error) => return Err(error.into()),
    };
    let lock = root.open_lock(&path.with_extension("lock"))?;
    lock.lock_shared()?;
    let _lease = super::FileLock::held(lock);
    read_unlocked(&root, path)
}

fn read_unlocked<T: DeserializeOwned + Default>(root: &Root, path: &Path) -> Result<T> {
    let bytes = match root.read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(T::default()),
        Err(error) => return Err(error.into()),
    };
    serde_json::from_slice(&bytes).with_context(|| {
        format!(
            "Cannot read {}; existing state was preserved",
            path.display()
        )
    })
}

pub fn update_state<T, R>(path: &Path, update: impl FnOnce(&mut T) -> Result<R>) -> Result<R>
where
    T: DeserializeOwned + Serialize + Default,
{
    let parent = path.parent().context("State path has no parent")?;
    fs::create_dir_all(parent)?;
    let root = Root::open(parent)?;
    let lock = root.open_lock(&path.with_extension("lock"))?;
    lock.lock()?;
    let _lease = super::FileLock::held(lock);
    let mut state = read_unlocked(&root, path)?;
    let result = update(&mut state)?;
    let bytes = serde_json::to_vec_pretty(&state)?;
    let temporary = parent.join(format!(".cas-state-{}.tmp", uuid::Uuid::new_v4()));
    let saved = (|| -> Result<()> {
        let mut file = root.create_new(&temporary)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        root.rename(&temporary, path)?;
        root.sync_directory(parent)?;
        Ok(())
    })();
    if saved.is_err() {
        let _ = root.remove_file(&temporary);
    }
    saved?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::BTreeMap, sync::Arc};

    #[test]
    fn concurrent_updates_keep_every_game_and_malformed_state_is_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let path = Arc::new(dir.path().join("installs.json"));
        let tasks: Vec<_> = (0..16)
            .map(|id| {
                let path = path.clone();
                std::thread::spawn(move || {
                    update_state::<BTreeMap<String, u32>, _>(&path, |map| {
                        map.insert(id.to_string(), id);
                        Ok(())
                    })
                    .unwrap()
                })
            })
            .collect();
        for task in tasks {
            task.join().unwrap();
        }
        assert_eq!(
            read_state::<BTreeMap<String, u32>>(&path).unwrap().len(),
            16
        );
        fs::write(&*path, b"broken existing state").unwrap();
        assert!(
            update_state::<BTreeMap<String, u32>, _>(&path, |map| {
                map.clear();
                Ok(())
            })
            .is_err()
        );
        assert_eq!(fs::read(&*path).unwrap(), b"broken existing state");
    }

    #[test]
    fn failed_mutations_keep_the_previous_valid_state() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pending.json");
        update_state::<BTreeMap<String, u32>, _>(&path, |map| {
            map.insert("game".into(), 1);
            Ok(())
        })
        .unwrap();
        let before = fs::read(&path).unwrap();
        assert!(
            update_state::<BTreeMap<String, u32>, ()>(&path, |map| {
                map.clear();
                anyhow::bail!("fixture failure")
            })
            .is_err()
        );
        assert_eq!(fs::read(path).unwrap(), before);
    }
}
