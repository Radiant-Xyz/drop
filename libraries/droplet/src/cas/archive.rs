//! Sequential Rust archive decoders. No decoder extracts paths into the filesystem.
use super::{ingest::normalize_rel_path, volumes::ArchiveVolumes};
use anyhow::{ensure, Context, Result};
use std::{
    collections::{HashMap, HashSet},
    io::{self, PipeReader, PipeWriter, Read, Write},
    path::{Path, PathBuf},
    sync::mpsc::{self, SyncSender},
};

// Bound decoder-controlled allocations independently of CAS's per-file delta buffer.
const DECODER_MEMORY_BYTES: u64 = 512 * 1024 * 1024;
// Preserve the previous libarchive RAR5 dictionary ceiling.
const RAR_DICTIONARY_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Clone, Copy)]
pub(super) enum Format {
    SevenZip,
    Rar,
    Tar(Compression),
}
#[derive(Clone, Copy)]
pub(super) enum Compression {
    None,
    Gzip,
    Bzip2,
    Xz,
    Zstd,
}
pub(super) fn format(path: &Path) -> Option<Format> {
    let mut name = path.file_name()?.to_str()?.to_ascii_lowercase();
    if let Some((base, part)) = name.rsplit_once('.') {
        if part.len() >= 3 && part.bytes().all(|c| c.is_ascii_digit()) {
            name = base.to_owned();
        }
    }
    Some(if name.ends_with(".7z") {
        Format::SevenZip
    } else if name.ends_with(".rar") {
        Format::Rar
    } else if name.ends_with(".tar") {
        Format::Tar(Compression::None)
    } else if name.ends_with(".tar.gz") || name.ends_with(".tgz") {
        Format::Tar(Compression::Gzip)
    } else if name.ends_with(".tar.bz2") || name.ends_with(".tbz2") {
        Format::Tar(Compression::Bzip2)
    } else if name.ends_with(".tar.xz") || name.ends_with(".txz") {
        Format::Tar(Compression::Xz)
    } else if name.ends_with(".tar.zst") || name.ends_with(".tzst") {
        Format::Tar(Compression::Zstd)
    } else {
        return None;
    })
}
#[derive(Clone)]
pub(super) struct Entry {
    pub path: String,
    pub size: u64,
    pub executable: bool,
}
pub(super) struct EntryStream {
    pub entry: Entry,
    pub reader: PipeReader,
}

enum Decoder {
    SevenZip(Box<sevenz_rust2::ArchiveReader<ArchiveVolumes>>),
    Rar {
        archives: Vec<rars::Archive>,
        password: Option<Vec<u8>>,
        by_name: HashMap<Vec<u8>, Entry>,
    },
    Tar {
        paths: Vec<PathBuf>,
        compression: Compression,
    },
}
pub(super) struct Prepared {
    decoder: Decoder,
    pub count: usize,
    pub bytes: u64,
}
fn rar_options(password: Option<&[u8]>) -> rars::ArchiveReadOptions<'_> {
    rars::ArchiveReadOptions::with_optional_password(password)
        .with_max_reader_workspace_bytes(DECODER_MEMORY_BYTES)
        .with_max_rar50_dictionary_bytes(RAR_DICTIONARY_BYTES)
}
fn regular_rar(directory: bool, redirection: bool, attr: u64, source: rars::AttrSource) -> bool {
    !directory
        && !redirection
        && (!matches!(source, rars::AttrSource::Unix) || matches!(attr & 0o170000, 0 | 0o100000))
}
fn sevenzip_entry(entry: &sevenz_rust2::ArchiveEntry) -> Result<Option<Entry>> {
    let unix = entry.has_windows_attributes && entry.windows_attributes & 0x8000 != 0;
    let mode = entry.windows_attributes >> 16;
    if entry.is_directory
        || entry.is_anti_item
        || (unix && !matches!(mode & 0o170000, 0 | 0o100000))
    {
        return Ok(None);
    }
    Ok(Some(Entry {
        path: normalize_rel_path(&entry.name)?,
        size: entry.size,
        executable: unix && mode & 0o111 != 0,
    }))
}
fn tar_reader(paths: &[PathBuf], compression: Compression) -> Result<Box<dyn Read + Send>> {
    let file = ArchiveVolumes::open(paths)?;
    Ok(match compression {
        Compression::None => Box::new(file),
        Compression::Gzip => Box::new(flate2::read::MultiGzDecoder::new(file)),
        Compression::Bzip2 => Box::new(bzip2::read::MultiBzDecoder::new(file)),
        Compression::Xz => Box::new(lzma_rust2::XzReader::new_mem_limit(
            file,
            true,
            (DECODER_MEMORY_BYTES / 1024) as u32,
        )),
        Compression::Zstd => Box::new(zstd::stream::read::Decoder::new(file)?),
    })
}
fn tar_regular(entry: &tar::Entry<'_, Box<dyn Read + Send>>) -> bool {
    entry.header().entry_type().is_file() || entry.header().entry_type().is_gnu_sparse()
}
fn tar_entry(entry: &tar::Entry<'_, Box<dyn Read + Send>>) -> Result<Entry> {
    let path = entry.path()?;
    Ok(Entry {
        path: normalize_rel_path(&path.to_string_lossy())?,
        size: entry.size(),
        executable: entry.header().mode()? & 0o111 != 0,
    })
}
impl Prepared {
    pub fn open(paths: &[PathBuf], kind: Format, password: Option<&[u8]>) -> Result<Self> {
        let mut entries = Vec::new();
        let decoder = match kind {
            Format::SevenZip => {
                let key = std::str::from_utf8(password.unwrap_or_default())
                    .context("7z passwords must be UTF-8")?;
                let reader = sevenz_rust2::ArchiveReader::new_with_memory_limit(
                    ArchiveVolumes::open(paths)?,
                    sevenz_rust2::Password::from(key),
                    (DECODER_MEMORY_BYTES / 1024) as usize,
                )?;
                for entry in &reader.archive().files {
                    if let Some(entry) = sevenzip_entry(entry)? {
                        entries.push(entry);
                    }
                }
                Decoder::SevenZip(Box::new(reader))
            }
            Format::Rar => {
                let raw_split = paths[0]
                    .extension()
                    .and_then(|v| v.to_str())
                    .is_some_and(|v| v.len() >= 3 && v.bytes().all(|b| b.is_ascii_digit()));
                let archives = if raw_split {
                    vec![rars::ArchiveReader::read_reader_with_options(
                        ArchiveVolumes::open(paths)?,
                        rar_options(password),
                    )?]
                } else {
                    paths
                        .iter()
                        .map(|path| {
                            rars::ArchiveReader::read_path_with_options(path, rar_options(password))
                        })
                        .collect::<rars::Result<Vec<_>>>()?
                };
                let mut by_name = HashMap::new();
                for member in rars::volume_members(&archives)? {
                    let meta = &member.meta;
                    if !regular_rar(
                        meta.is_directory,
                        meta.is_redirection,
                        meta.file_attr,
                        meta.attr_source(),
                    ) {
                        continue;
                    }
                    let name = member.decoded_name(None)?;
                    let entry = Entry {
                        path: normalize_rel_path(
                            std::str::from_utf8(&name)
                                .context("RAR filename is not valid UTF-8")?,
                        )?,
                        size: meta.unpacked_size,
                        executable: matches!(meta.attr_source(), rars::AttrSource::Unix)
                            && meta.file_attr & 0o111 != 0,
                    };
                    ensure!(
                        by_name.insert(meta.name.clone(), entry.clone()).is_none(),
                        "Duplicate RAR member"
                    );
                    entries.push(entry);
                }
                Decoder::Rar {
                    archives,
                    password: password.map(<[u8]>::to_vec),
                    by_name,
                }
            }
            Format::Tar(compression) => {
                ensure!(password.is_none(), "TAR archives do not support passwords");
                let mut archive = tar::Archive::new(tar_reader(paths, compression)?);
                for entry in archive.entries()? {
                    let entry = entry?;
                    if tar_regular(&entry) {
                        entries.push(tar_entry(&entry)?);
                    }
                }
                // Force compressed trailers/checksums even if the TAR end marker appears first.
                io::copy(&mut archive.into_inner(), &mut io::sink())?;
                Decoder::Tar {
                    paths: paths.to_vec(),
                    compression,
                }
            }
        };
        let mut names = HashSet::new();
        let mut bytes = 0u64;
        for entry in &entries {
            ensure!(
                names.insert(entry.path.clone()),
                "Duplicate archive path: {}",
                entry.path
            );
            bytes = bytes
                .checked_add(entry.size)
                .context("Archive size overflow")?;
        }
        Ok(Self {
            decoder,
            count: entries.len(),
            bytes,
        })
    }
    /// The producer owns the decoder; the consumer owns CAS state. Pipe capacity
    /// provides backpressure, and dropping the receiver/readers cancels blocked writes.
    pub fn consume<F>(self, scratch_parent: &Path, mut consume: F) -> Result<()>
    where
        F: FnMut(Entry, PipeReader) -> Result<()>,
    {
        std::thread::scope(|scope| {
            let (send, recv) = mpsc::sync_channel::<EntryStream>(1);
            let producer = scope.spawn(move || self.decode(send, scratch_parent));
            let consumed: Result<()> = (|| {
                while let Ok(stream) = recv.recv() {
                    consume(stream.entry, stream.reader)?;
                }
                Ok(())
            })();
            drop(recv);
            let decoded = producer
                .join()
                .map_err(|_| anyhow::anyhow!("Archive decoder panicked"))?;
            // Both must succeed before the caller can register a snapshot or move refs.
            consumed?;
            decoded
        })
    }
    fn decode(self, send: SyncSender<EntryStream>, scratch_parent: &Path) -> Result<()> {
        match self.decoder {
            Decoder::SevenZip(mut archive) => {
                archive.for_each_entries(|entry, reader| {
                    let Some(entry) = sevenzip_entry(entry)
                        .map_err(|e| sevenz_rust2::Error::from(io::Error::other(e.to_string())))?
                    else {
                        return Ok(true);
                    };
                    let mut writer = open_entry(&send, entry).map_err(sevenz_rust2::Error::from)?;
                    io::copy(reader, &mut writer).map_err(sevenz_rust2::Error::from)?;
                    Ok(true)
                })?;
            }
            Decoder::Rar {
                archives,
                password,
                mut by_name,
            } => {
                let scratch = super::archive_scratch::Scratch::new(scratch_parent)?;
                // Filesystems without a free-space query (including the existing Windows
                // store implementation) use a logical budget derived from declared output.
                let available =
                    super::store::available_disk_space(scratch_parent).unwrap_or_else(|| {
                        self.bytes
                            .saturating_mul(2)
                            .saturating_add(DECODER_MEMORY_BYTES)
                    });
                let policy = rars::Rar50Scratch::new(scratch.path(), available);
                let options = rar_options(password.as_deref()).with_rar50_scratch(&policy);
                rars::extract_volumes_to_with_options(&archives, options, |meta| {
                    if !regular_rar(meta.is_directory, false, meta.file_attr, meta.attr_source) {
                        return Ok(Box::new(io::sink()));
                    }
                    let entry = by_name
                        .remove(&meta.name)
                        .ok_or(rars::Error::InvalidHeader("Unexpected archive member"))?;
                    Ok(
                        Box::new(open_entry(&send, entry).map_err(rars::Error::from)?)
                            as Box<dyn Write>,
                    )
                })?;
                ensure!(
                    by_name.is_empty(),
                    "RAR extraction did not visit every regular file"
                );
            }
            Decoder::Tar { paths, compression } => {
                let mut archive = tar::Archive::new(tar_reader(&paths, compression)?);
                for item in archive.entries()? {
                    let mut item = item?;
                    if !tar_regular(&item) {
                        continue;
                    }
                    let entry = tar_entry(&item)?;
                    let mut writer = open_entry(&send, entry)?;
                    io::copy(&mut item, &mut writer)?;
                }
                io::copy(&mut archive.into_inner(), &mut io::sink())?;
            }
        }
        Ok(())
    }
}
fn open_entry(send: &SyncSender<EntryStream>, entry: Entry) -> io::Result<PipeWriter> {
    let (reader, writer) = io::pipe()?;
    send.send(EntryStream { entry, reader })
        .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "Archive consumer stopped"))?;
    Ok(writer)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn archive_modes_preserve_executables_without_importing_links() {
        for (mode, executable, regular) in [
            (0o100755, true, true),
            (0o100644, false, true),
            (0o120777, false, false),
            (0o010644, false, false),
        ] {
            let entry = sevenz_rust2::ArchiveEntry {
                name: "file".into(),
                has_windows_attributes: true,
                windows_attributes: 0x8000 | (mode << 16),
                ..Default::default()
            };
            let parsed = sevenzip_entry(&entry).unwrap();
            assert_eq!(parsed.is_some(), regular);
            if let Some(parsed) = parsed {
                assert_eq!(parsed.executable, executable);
            }
            assert_eq!(
                regular_rar(false, false, mode as u64, rars::AttrSource::Unix),
                regular
            );
        }
        let entry = sevenz_rust2::ArchiveEntry {
            name: "windows.exe".into(),
            has_windows_attributes: true,
            windows_attributes: 0x20,
            ..Default::default()
        };
        assert!(!sevenzip_entry(&entry).unwrap().unwrap().executable);
    }

    #[test]
    fn tar_ingestion_retains_executable_bits_and_excludes_symlinks() {
        use crate::cas::{ingest_snapshot, IngestConfig, LocalCasStore};
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("game.tar");
        let mut archive = tar::Builder::new(std::fs::File::create(&path).unwrap());
        for (name, mode) in [("launch.sh", 0o755), ("data.bin", 0o644)] {
            let mut header = tar::Header::new_gnu();
            header.set_mode(mode);
            header.set_size(7);
            header.set_cksum();
            archive
                .append_data(&mut header, name, b"fixture".as_slice())
                .unwrap();
        }
        let mut link = tar::Header::new_gnu();
        link.set_entry_type(tar::EntryType::Symlink);
        link.set_size(0);
        link.set_mode(0o777);
        archive
            .append_link(&mut link, "symlink", "launch.sh")
            .unwrap();
        archive.finish().unwrap();
        drop(archive);
        let store = LocalCasStore::open(temp.path().join("store")).unwrap();
        let (tree, _) = ingest_snapshot(
            &store,
            &path,
            &IngestConfig::default(),
            None,
            &[],
            |_, _, _| {},
        )
        .unwrap();
        assert_eq!(tree.files.len(), 2);
        assert!(
            tree.files
                .iter()
                .find(|f| f.path == "launch.sh")
                .unwrap()
                .executable
        );
        assert!(
            !tree
                .files
                .iter()
                .find(|f| f.path == "data.bin")
                .unwrap()
                .executable
        );
    }

    #[test]
    fn zip_ingestion_excludes_symlinks_and_preserves_executable_files() {
        use crate::cas::{ingest_snapshot, IngestConfig, LocalCasStore};
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("game.zip");
        let mut archive = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let options = zip::write::SimpleFileOptions::default().unix_permissions(0o755);
        archive.start_file("launch.sh", options).unwrap();
        archive.write_all(b"fixture").unwrap();
        archive
            .add_symlink("symlink", "launch.sh", options)
            .unwrap();
        archive.finish().unwrap();
        let store = LocalCasStore::open(temp.path().join("store")).unwrap();
        let (tree, _) = ingest_snapshot(
            &store,
            &path,
            &IngestConfig::default(),
            None,
            &[],
            |_, _, _| {},
        )
        .unwrap();
        assert_eq!(tree.files.len(), 1);
        assert_eq!(tree.files[0].path, "launch.sh");
        assert!(tree.files[0].executable);
    }

    #[test]
    fn consumer_errors_release_a_blocked_decoder() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("large.tar");
        let mut tar = tar::Builder::new(std::fs::File::create(&path).unwrap());
        let mut header = tar::Header::new_gnu();
        header.set_mode(0o644);
        header.set_size(2 * 1024 * 1024);
        header.set_cksum();
        tar.append_data(
            &mut header,
            "large.bin",
            io::repeat(7).take(2 * 1024 * 1024),
        )
        .unwrap();
        tar.finish().unwrap();
        drop(tar);
        let archive = Prepared::open(&[path], Format::Tar(Compression::None), None).unwrap();
        let (send, recv) = mpsc::channel();
        std::thread::spawn(move || {
            let result = archive.consume(temp.path(), |_, _| {
                anyhow::bail!("consumer fixture failure")
            });
            send.send(result.is_err()).unwrap();
        });
        assert!(recv
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("archive producer remained blocked after cancellation"));
    }
}
