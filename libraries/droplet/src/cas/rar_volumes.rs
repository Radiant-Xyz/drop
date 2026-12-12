//! Validate volume framing before libarchive can treat a missing final volume as EOF.
//! RAR5 framing: https://www.rarlab.com/technote.htm
//! RAR4 framing: libarchive's archive_read_support_format_rar.c.
use anyhow::{Context, Result, bail, ensure};
use std::fs::File;
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::path::PathBuf;

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = !0u32;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb88320u32.wrapping_mul(crc & 1));
        }
    }
    !crc
}
fn vint(reader: &mut impl Read) -> Result<(u64, Vec<u8>)> {
    let mut result = 0u64;
    let mut bytes = Vec::new();
    for shift in (0..70).step_by(7) {
        let mut byte = [0];
        reader.read_exact(&mut byte)?;
        bytes.push(byte[0]);
        ensure!(shift < 63 || byte[0] <= 1, "RAR integer overflow");
        result |= u64::from(byte[0] & 127) << shift;
        if byte[0] & 128 == 0 {
            return Ok((result, bytes));
        }
    }
    bail!("Invalid RAR variable integer")
}
fn number(reader: &mut impl Read) -> Result<u64> {
    Ok(vint(reader)?.0)
}
fn skip_data(file: &mut (impl Read + Seek), bytes: u64, length: u64) -> Result<()> {
    let end = file
        .stream_position()?
        .checked_add(bytes)
        .context("RAR data size overflow")?;
    ensure!(end <= length, "RAR volume has truncated data");
    file.seek(SeekFrom::Start(end))?;
    Ok(())
}
fn rar5(file: &mut (impl Read + Seek), length: u64, expected: usize, total: usize) -> Result<()> {
    let mut main_seen = false;
    loop {
        let mut stored_crc = [0; 4];
        file.read_exact(&mut stored_crc)
            .context("RAR volume is missing its end marker")?;
        let (header_size, size_bytes) = vint(file)?;
        // RAR5 explicitly limits the size vint to 3 bytes (at most 2 MiB).
        ensure!(
            size_bytes.len() <= 3 && header_size <= 0x1fffff,
            "Invalid RAR header size"
        );
        let mut header = size_bytes;
        let size_end = header.len();
        header.resize(size_end + header_size as usize, 0);
        file.read_exact(&mut header[size_end..])?;
        ensure!(
            crc32(&header) == u32::from_le_bytes(stored_crc),
            "RAR header checksum mismatch"
        );
        let mut fields = Cursor::new(&header[size_end..]);
        let kind = number(&mut fields)?;
        let flags = number(&mut fields)?;
        if flags & 1 != 0 {
            let _extra = number(&mut fields)?;
        }
        let data_size = if flags & 2 != 0 {
            number(&mut fields)?
        } else {
            0
        };
        match kind {
            1 => {
                ensure!(!main_seen, "Duplicate RAR main header");
                main_seen = true;
                let archive_flags = number(&mut fields)?;
                let volume = if archive_flags & 2 != 0 {
                    number(&mut fields)?
                } else {
                    0
                };
                ensure!(
                    volume == expected as u64,
                    "Missing or out-of-order RAR volume: expected {}, got {}",
                    expected + 1,
                    volume + 1
                );
                ensure!(
                    total == 1 || archive_flags & 1 != 0,
                    "Selected files are not one RAR volume set"
                );
            }
            4 => bail!("Password-protected RAR headers are not supported"),
            5 => {
                ensure!(main_seen, "RAR main header is missing");
                let continues = number(&mut fields)? & 1 != 0;
                ensure!(
                    continues == (expected + 1 < total),
                    "RAR volume set is incomplete or contains extra volumes; select every original part"
                );
                return Ok(());
            }
            _ => {}
        }
        skip_data(file, data_size, length)?;
    }
}
fn rar4(file: &mut (impl Read + Seek), length: u64, expected: usize, total: usize) -> Result<()> {
    let mut main_seen = false;
    let mut is_volume = false;
    loop {
        if file.stream_position()? == length && main_seen && !is_volume && total == 1 {
            return Ok(());
        }
        let mut header = vec![0; 7];
        file.read_exact(&mut header)
            .context("RAR volume is missing its end marker")?;
        let size = u16::from_le_bytes([header[5], header[6]]) as usize;
        ensure!(size >= 7, "Invalid RAR header size");
        header.resize(size, 0);
        file.read_exact(&mut header[7..])?;
        ensure!(
            crc32(&header[2..]) as u16 == u16::from_le_bytes([header[0], header[1]]),
            "RAR header checksum mismatch"
        );
        let kind = header[2];
        let flags = u16::from_le_bytes([header[3], header[4]]);
        let mut data_size = 0u64;
        if flags & 0x8000 != 0 {
            ensure!(size >= 11, "Truncated RAR data header");
            data_size = u32::from_le_bytes(header[7..11].try_into()?) as u64;
        }
        if (kind == 0x74 || kind == 0x7a) && flags & 0x100 != 0 {
            ensure!(size >= 40, "Truncated large RAR file header");
            data_size |= (u32::from_le_bytes(header[32..36].try_into()?) as u64) << 32;
        }
        if kind == 0x73 {
            ensure!(!main_seen, "Duplicate RAR main header");
            main_seen = true;
            is_volume = flags & 1 != 0;
            ensure!(
                flags & 0x80 == 0,
                "Password-protected RAR headers are not supported"
            );
            ensure!(
                total == 1 || is_volume,
                "Selected files are not one RAR volume set"
            );
            ensure!(
                expected == 0 || flags & 0x100 == 0,
                "Unexpected first RAR volume inside a set"
            );
        }
        if kind == 0x7b {
            ensure!(main_seen, "RAR main header is missing");
            ensure!(
                (flags & 1 != 0) == (expected + 1 < total),
                "RAR volume set is incomplete or contains extra volumes; select every original part"
            );
            return Ok(());
        }
        skip_data(file, data_size, length)?;
    }
}
fn validate_reader(
    file: &mut (impl Read + Seek),
    length: u64,
    index: usize,
    total: usize,
) -> Result<bool> {
    let mut prefix = vec![0; length.min(1024 * 1024 + 8) as usize];
    file.read_exact(&mut prefix)?;
    let marker = prefix
        .windows(7)
        .position(|bytes| bytes == b"Rar!\x1a\x07\x00" || bytes == b"Rar!\x1a\x07\x01")
        .context("RAR signature is missing")?;
    let v5 = prefix[marker + 6] == 1;
    file.seek(SeekFrom::Start((marker + if v5 { 8 } else { 7 }) as u64))?;
    if v5 {
        ensure!(prefix.get(marker + 7) == Some(&0), "Invalid RAR5 signature");
        rar5(file, length, index, total)?;
    } else {
        rar4(file, length, index, total)?;
    }
    Ok(v5)
}
pub(super) fn validate_rar_volumes(paths: &[PathBuf]) -> Result<()> {
    if paths[0].is_dir() {
        return Ok(());
    }
    let raw_rar = paths[0]
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.len() >= 3 && ext.bytes().all(|byte| byte.is_ascii_digit()))
        && paths[0]
            .file_stem()
            .and_then(|stem| std::path::Path::new(stem).extension())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("rar"));
    if raw_rar {
        let mut reader = super::volumes::ArchiveVolumes::open(paths)?;
        let length = reader.seek(SeekFrom::End(0))?;
        reader.seek(SeekFrom::Start(0))?;
        validate_reader(&mut reader, length, 0, 1)?;
        return Ok(());
    }
    if !paths[0]
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("rar"))
    {
        return Ok(());
    }
    let mut version = None;
    for (index, path) in paths.iter().enumerate() {
        let mut file = File::open(path)?;
        let length = file.metadata()?.len();
        let v5 = validate_reader(&mut file, length, index, paths.len())?;
        if let Some(previous) = version {
            ensure!(previous == v5, "Mixed RAR formats in a volume set");
        }
        version = Some(v5);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn standard_crc_check() {
        assert_eq!(crc32(b"123456789"), 0xcbf43926);
    }
    #[test]
    fn rejects_overflowing_and_unterminated_integers() {
        assert!(vint(&mut Cursor::new([255u8; 10])).is_err());
        assert!(vint(&mut Cursor::new([128u8; 2])).is_err());
    }
}
