//! Seekable view of byte-split archives, without concatenating them on disk.
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::PathBuf;

pub(crate) struct ArchiveVolumes {
    files: Vec<(File, u64, u64)>,
    length: u64,
    position: u64,
}
impl ArchiveVolumes {
    pub(crate) fn open(paths: &[PathBuf]) -> io::Result<Self> {
        let mut files = Vec::new();
        let mut length: u64 = 0;
        for path in paths {
            let file = File::open(path)?;
            let size = file.metadata()?.len();
            files.push((file, length, size));
            length = length
                .checked_add(size)
                .ok_or_else(|| io::Error::other("Archive size overflow"))?;
        }
        if files.is_empty() {
            return Err(io::Error::other("Archive volumes are required"));
        }
        Ok(Self {
            files,
            length,
            position: 0,
        })
    }
}
impl Read for ArchiveVolumes {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() || self.position >= self.length {
            return Ok(0);
        }
        let index = self
            .files
            .partition_point(|(_, start, size)| start + size <= self.position);
        let (file, start, size) = &mut self.files[index];
        let offset = self.position - *start;
        file.seek(SeekFrom::Start(offset))?;
        let count = buffer
            .len()
            .min((*size - offset).min(usize::MAX as u64) as usize);
        let read = file.read(&mut buffer[..count])?;
        if read == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "Archive part ended unexpectedly",
            ));
        }
        self.position += read as u64;
        Ok(read)
    }
}
impl Seek for ArchiveVolumes {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        let position = match from {
            SeekFrom::Start(value) => i128::from(value),
            SeekFrom::Current(value) => i128::from(self.position) + i128::from(value),
            SeekFrom::End(value) => i128::from(self.length) + i128::from(value),
        };
        self.position = u64::try_from(position)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Invalid archive seek"))?;
        Ok(self.position)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_and_seeks_across_part_boundaries() {
        let directory = tempfile::tempdir().unwrap();
        let paths: Vec<_> = [b"abc".as_slice(), b"".as_slice(), b"defg".as_slice()]
            .iter()
            .enumerate()
            .map(|(i, data)| {
                let path = directory.path().join(i.to_string());
                std::fs::write(&path, data).unwrap();
                path
            })
            .collect();
        let mut reader = ArchiveVolumes::open(&paths).unwrap();
        reader.seek(SeekFrom::Start(2)).unwrap();
        let mut data = [0; 4];
        reader.read_exact(&mut data).unwrap();
        assert_eq!(&data, b"cdef");
        reader.seek(SeekFrom::End(-2)).unwrap();
        let mut tail = Vec::new();
        reader.read_to_end(&mut tail).unwrap();
        assert_eq!(tail, b"fg");
        assert!(reader.seek(SeekFrom::Current(-99)).is_err());
    }
}
