//! The encrypted archive files: one AES-256-GCM message per file.
//!
//! An archive is as large as the user's data, so it is never held in memory.
//! `aes-gcm` works on a whole buffer only, so this drives the primitives it is
//! made of (AES-CTR and GHASH, NIST SP 800-38D §7) over a stream. The bytes are
//! the same in both directions: the tests open with `aes-gcm` what this seals
//! and open with this what `aes-gcm` seals.

use super::{hmac_sha256, validate_identifier};
use aes_gcm::aes::cipher::{BlockCipherEncrypt, KeyInit as _, KeyIvInit, StreamCipher};
use aes_gcm::aes::Aes256;
use ctr::Ctr32BE;
use ghash::universal_hash::UniversalHash;
use ghash::GHash;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};

pub(super) const HOST_MAGIC: &[u8; 5] = b"CGBK1";
pub(super) const DESKTOP_MAGIC: &[u8; 5] = b"CGDH1";
pub(super) const NONCE_LEN: usize = 12;
pub(super) const TAG_LEN: usize = 16;
const KDF_SALT_LEN: usize = 16;
const DESKTOP_HEADER_LEN: usize = DESKTOP_MAGIC.len() + KDF_SALT_LEN + 4 + NONCE_LEN;
pub(super) const MIN_KDF_ITERATIONS: u32 = 1;
pub(super) const MAX_KDF_ITERATIONS: u32 = 5_000_000;

/// The unit both directions work in. A multiple of the 16-byte AES block, so
/// that only an archive's last chunk is ever padded.
const CHUNK_LEN: usize = 64 * 1024;

/// One AES-256-GCM message, advanced a chunk at a time.
struct Gcm {
    keystream: Ctr32BE<Aes256>,
    hash: GHash,
    /// E(K, J0), which turns the hash into the tag.
    tag_mask: [u8; TAG_LEN],
    associated_len: u64,
    body_len: u64,
}

impl Gcm {
    fn new(key: &[u8; 32], nonce: &[u8; NONCE_LEN], associated_data: &[u8]) -> Self {
        let cipher = Aes256::new(&(*key).into());
        let mut hash_key = ghash::Key::default();
        cipher.encrypt_block(&mut hash_key);
        let mut hash = <GHash as ghash::universal_hash::KeyInit>::new(&hash_key);
        hash.update_padded(associated_data);
        let mut counter = [0_u8; 16];
        counter[..NONCE_LEN].copy_from_slice(nonce);
        counter[15] = 1;
        let mut keystream = Ctr32BE::<Aes256>::new(&(*key).into(), &counter.into());
        // The first counter block masks the tag; the body starts at the second.
        let mut tag_mask = [0_u8; TAG_LEN];
        keystream.apply_keystream(&mut tag_mask);
        Self {
            keystream,
            hash,
            tag_mask,
            associated_len: associated_data.len() as u64,
            body_len: 0,
        }
    }

    fn apply_keystream(&mut self, chunk: &mut [u8]) -> io::Result<()> {
        self.keystream.try_apply_keystream(chunk).map_err(|_| {
            io::Error::new(
                io::ErrorKind::FileTooLarge,
                "the archive is larger than one backup can encrypt (64 GiB)",
            )
        })
    }

    /// Take in one chunk of ciphertext. Only the last chunk may be partial.
    fn authenticate(&mut self, chunk: &[u8]) {
        self.hash.update_padded(chunk);
        self.body_len += chunk.len() as u64;
    }

    /// The hash input that makes `tag` the right one: what GHASH must end at.
    fn finish(mut self) -> (GHash, [u8; TAG_LEN]) {
        let mut lengths = ghash::Block::default();
        lengths[..8].copy_from_slice(&(self.associated_len * 8).to_be_bytes());
        lengths[8..].copy_from_slice(&(self.body_len * 8).to_be_bytes());
        self.hash.update(&[lengths]);
        (self.hash, self.tag_mask)
    }

    fn tag(self) -> [u8; TAG_LEN] {
        let (hash, mask) = self.finish();
        masked(hash.finalize().into(), &mask)
    }

    fn verify(self, tag: &[u8; TAG_LEN]) -> bool {
        let (hash, mask) = self.finish();
        hash.verify(&masked(*tag, &mask).into()).is_ok()
    }
}

fn masked(mut value: [u8; TAG_LEN], mask: &[u8; TAG_LEN]) -> [u8; TAG_LEN] {
    for (byte, mask) in value.iter_mut().zip(mask) {
        *byte ^= mask;
    }
    value
}

/// Encrypts what is written to it. The file is whole only after
/// [`Self::finish`]: until then it ends without a tag and never opens.
pub(super) struct Sealer<W: Write> {
    output: W,
    gcm: Gcm,
    chunk: Vec<u8>,
}

impl<W: Write> Sealer<W> {
    fn new(
        mut output: W,
        header: &[u8],
        associated_data: &[u8],
        nonce: &[u8; NONCE_LEN],
        key: &[u8; 32],
    ) -> io::Result<Self> {
        output.write_all(header)?;
        Ok(Self {
            output,
            gcm: Gcm::new(key, nonce, associated_data),
            chunk: Vec::with_capacity(CHUNK_LEN),
        })
    }

    /// Start a Host backup: `CGBK1 || len_be[2] || key version || nonce[12] ||
    /// aes256gcm(archive)`.
    pub(super) fn host(output: W, key: &[u8; 32], key_version: &str) -> Result<Self, String> {
        let version = key_version.as_bytes();
        let version_len = u16::try_from(version.len()).map_err(|_| "key version is too long")?;
        let nonce = new_nonce();
        let mut header = Vec::with_capacity(HOST_MAGIC.len() + 2 + version.len() + NONCE_LEN);
        header.extend_from_slice(HOST_MAGIC);
        header.extend_from_slice(&version_len.to_be_bytes());
        header.extend_from_slice(version);
        header.extend_from_slice(&nonce);
        Self::new(output, &header, &[], &nonce, key)
            .map_err(|error| format!("write backup header: {error}"))
    }

    /// Start a desktop backup under a passphrase: `CGDH1 || salt[16] ||
    /// iterations_be[4] || nonce[12] || aes256gcm(archive, aad = header)`.
    pub(super) fn desktop(output: W, passphrase: &[u8], iterations: u32) -> Result<Self, String> {
        let mut salt = [0_u8; KDF_SALT_LEN];
        rand::fill(&mut salt);
        let nonce = new_nonce();
        let key = pbkdf2_hmac_sha256(passphrase, &salt, iterations)?;
        let mut header = Vec::with_capacity(DESKTOP_HEADER_LEN);
        header.extend_from_slice(DESKTOP_MAGIC);
        header.extend_from_slice(&salt);
        header.extend_from_slice(&iterations.to_be_bytes());
        header.extend_from_slice(&nonce);
        Self::new(output, &header, &header, &nonce, &key)
            .map_err(|error| format!("write desktop backup header: {error}"))
    }

    fn seal_chunk(&mut self) -> io::Result<()> {
        self.gcm.apply_keystream(&mut self.chunk)?;
        self.gcm.authenticate(&self.chunk);
        self.output.write_all(&self.chunk)?;
        self.chunk.clear();
        Ok(())
    }

    /// Write what is left and the tag.
    pub(super) fn finish(mut self) -> io::Result<W> {
        self.seal_chunk()?;
        let tag = self.gcm.tag();
        self.output.write_all(&tag)?;
        Ok(self.output)
    }
}

impl<W: Write> Write for Sealer<W> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let taken = data.len().min(CHUNK_LEN - self.chunk.len());
        self.chunk.extend_from_slice(&data[..taken]);
        if self.chunk.len() == CHUNK_LEN {
            self.seal_chunk()?;
        }
        Ok(taken)
    }

    /// A partial chunk stays until [`Self::finish`]: it can be padded only once.
    fn flush(&mut self) -> io::Result<()> {
        self.output.flush()
    }
}

/// An archive file whose every byte has been authenticated. The plaintext is
/// decrypted as it is read.
pub(super) struct OpenedArchive<R: Read + Seek> {
    input: R,
    body_start: u64,
    body_len: u64,
    key: [u8; 32],
    nonce: [u8; NONCE_LEN],
    associated_data: Vec<u8>,
    tag: [u8; TAG_LEN],
}

impl<R: Read + Seek> OpenedArchive<R> {
    /// Authenticate the whole file before any of it is decrypted. `None` when
    /// it is cut short, damaged, or sealed with another key.
    fn open(
        mut input: R,
        header: &[u8],
        associated_data: &[u8],
        nonce: &[u8; NONCE_LEN],
        key: &[u8; 32],
    ) -> io::Result<Option<Self>> {
        let body_start = header.len() as u64;
        let length = input.seek(SeekFrom::End(0))?;
        let Some(body_len) = length.checked_sub(body_start + TAG_LEN as u64) else {
            return Ok(None);
        };
        input.seek(SeekFrom::Start(length - TAG_LEN as u64))?;
        let mut tag = [0_u8; TAG_LEN];
        input.read_exact(&mut tag)?;
        input.seek(SeekFrom::Start(body_start))?;
        let mut check = Gcm::new(key, nonce, associated_data);
        let mut chunk = vec![0_u8; CHUNK_LEN];
        let mut left = body_len;
        while left > 0 {
            let chunk = &mut chunk[..chunk_len(left)];
            input.read_exact(chunk)?;
            check.authenticate(chunk);
            left -= chunk.len() as u64;
        }
        Ok(check.verify(&tag).then_some(Self {
            input,
            body_start,
            body_len,
            key: *key,
            nonce: *nonce,
            associated_data: associated_data.to_vec(),
            tag,
        }))
    }

    /// Open a Host backup. `key` is the one named by [`host_key_version`].
    pub(super) fn host(mut input: R, key: &[u8; 32]) -> Result<Self, String> {
        let (_, mut header) = read_host_header(&mut input)?;
        let mut nonce = [0_u8; NONCE_LEN];
        input
            .read_exact(&mut nonce)
            .map_err(|error| read_error(error, "backup envelope nonce is truncated"))?;
        header.extend_from_slice(&nonce);
        Self::open(input, &header, &[], &nonce, key)
            .map_err(|error| format!("read backup: {error}"))?
            .ok_or_else(|| "backup authentication failed".to_string())
    }

    pub(super) fn desktop(mut input: R, passphrase: &[u8]) -> Result<Self, String> {
        let unsupported = "desktop backup envelope has an unsupported or truncated format";
        let mut header = [0_u8; DESKTOP_HEADER_LEN];
        input
            .read_exact(&mut header)
            .map_err(|error| read_error(error, unsupported))?;
        let (magic, rest) = header.split_at(DESKTOP_MAGIC.len());
        let (salt, rest) = rest.split_at(KDF_SALT_LEN);
        let (iterations, nonce) = rest.split_at(4);
        if magic != DESKTOP_MAGIC {
            return Err(unsupported.into());
        }
        let iterations = u32::from_be_bytes(iterations.try_into().map_err(|_| unsupported)?);
        if !(MIN_KDF_ITERATIONS..=MAX_KDF_ITERATIONS).contains(&iterations) {
            return Err("desktop backup KDF iteration count is out of bounds".into());
        }
        let nonce = nonce.try_into().map_err(|_| unsupported)?;
        let key = pbkdf2_hmac_sha256(passphrase, salt, iterations)?;
        Self::open(input, &header, &header, nonce, &key)
            .map_err(|error| format!("read desktop backup: {error}"))?
            .ok_or_else(|| {
                "desktop backup decryption failed (wrong passphrase or corrupted file)".to_string()
            })
    }

    /// Decrypt the archive for `read`. The file is authenticated once more on
    /// the way, because it can change after it was opened: when `read` returns,
    /// what it took counts only if this returns `Ok`.
    pub(super) fn read<T>(
        &mut self,
        read: impl FnOnce(&mut dyn Read) -> Result<T, String>,
    ) -> Result<T, String> {
        self.input
            .seek(SeekFrom::Start(self.body_start))
            .map_err(|error| format!("read backup: {error}"))?;
        let mut plaintext = Plaintext {
            gcm: Gcm::new(&self.key, &self.nonce, &self.associated_data),
            input: &mut self.input,
            left: self.body_len,
            chunk: Vec::with_capacity(CHUNK_LEN),
            read: 0,
        };
        let value = read(&mut plaintext)?;
        io::copy(&mut plaintext, &mut io::sink())
            .map_err(|error| format!("read backup: {error}"))?;
        if !plaintext.gcm.verify(&self.tag) {
            return Err("the backup file changed while it was read".into());
        }
        Ok(value)
    }
}

struct Plaintext<'a, R: Read> {
    input: &'a mut R,
    gcm: Gcm,
    left: u64,
    chunk: Vec<u8>,
    read: usize,
}

impl<R: Read> Read for Plaintext<'_, R> {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if self.read == self.chunk.len() {
            self.chunk.resize(chunk_len(self.left), 0);
            self.read = 0;
            self.input.read_exact(&mut self.chunk)?;
            self.gcm.authenticate(&self.chunk);
            self.gcm.apply_keystream(&mut self.chunk)?;
            self.left -= self.chunk.len() as u64;
        }
        let count = output.len().min(self.chunk.len() - self.read);
        output[..count].copy_from_slice(&self.chunk[self.read..self.read + count]);
        self.read += count;
        Ok(count)
    }
}

fn chunk_len(left: u64) -> usize {
    usize::try_from(left).map_or(CHUNK_LEN, |left| left.min(CHUNK_LEN))
}

fn new_nonce() -> [u8; NONCE_LEN] {
    let mut nonce = [0_u8; NONCE_LEN];
    rand::fill(&mut nonce);
    nonce
}

/// A header that ends early is `truncated`; any other failure is the disk's.
fn read_error(error: io::Error, truncated: &str) -> String {
    if error.kind() == io::ErrorKind::UnexpectedEof {
        truncated.to_owned()
    } else {
        format!("read backup: {error}")
    }
}

/// The key version a Host backup names, which says which key opens it.
pub(super) fn host_key_version(mut file: &File) -> Result<String, String> {
    file.seek(SeekFrom::Start(0))
        .map_err(|error| format!("read backup: {error}"))?;
    let (version, _) = read_host_header(&mut file)?;
    file.seek(SeekFrom::Start(0))
        .map_err(|error| format!("read backup: {error}"))?;
    Ok(version)
}

/// The key version and the header bytes up to the nonce.
fn read_host_header(input: &mut impl Read) -> Result<(String, Vec<u8>), String> {
    let mut header = vec![0_u8; HOST_MAGIC.len() + 2];
    input
        .read_exact(&mut header)
        .map_err(|error| read_error(error, "backup envelope has an unsupported format"))?;
    if !header.starts_with(HOST_MAGIC) {
        return Err("backup envelope has an unsupported format".into());
    }
    let length = u16::from_be_bytes([header[HOST_MAGIC.len()], header[HOST_MAGIC.len() + 1]]);
    let mut version = vec![0_u8; usize::from(length)];
    input
        .read_exact(&mut version)
        .map_err(|error| read_error(error, "backup envelope key version is truncated"))?;
    header.extend_from_slice(&version);
    let version = String::from_utf8(version)
        .map_err(|_| "backup envelope key version is not UTF-8".to_string())?;
    validate_identifier(&version)?;
    Ok((version, header))
}

/// RFC 2898 PBKDF2-HMAC-SHA256 deriving a 32-byte key (single block `i = 1`).
fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> Result<[u8; 32], String> {
    if iterations == 0 {
        return Err("PBKDF2 iteration count must be positive".into());
    }
    let mut salt_block = Vec::with_capacity(salt.len() + 4);
    salt_block.extend_from_slice(salt);
    salt_block.extend_from_slice(&1_u32.to_be_bytes());
    let mut u = hmac_sha256(password, &salt_block)?;
    let mut dk = u;
    for _ in 1..iterations {
        u = hmac_sha256(password, &u)?;
        for (dst, src) in dk.iter_mut().zip(u.iter()) {
            *dst ^= *src;
        }
    }
    Ok(dk)
}

#[cfg(test)]
pub(super) fn sealed_host(archive: &[u8], key: &[u8; 32], key_version: &str) -> Vec<u8> {
    let mut sealer = Sealer::host(Vec::new(), key, key_version).unwrap();
    sealer.write_all(archive).unwrap();
    sealer.finish().unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::aead::{Aead, KeyInit, Payload};
    use aes_gcm::{Aes256Gcm, Nonce};
    use std::cell::Cell;
    use std::io::Cursor;
    use std::rc::Rc;

    /// Lengths around every boundary: empty, one AES block, one chunk, several.
    const LENGTHS: [usize; 10] = [
        0,
        1,
        15,
        16,
        17,
        CHUNK_LEN - 1,
        CHUNK_LEN,
        CHUNK_LEN + 1,
        3 * CHUNK_LEN,
        3 * CHUNK_LEN + 1234,
    ];

    fn archive(length: usize) -> Vec<u8> {
        (0..length).map(|n| (n * 31 % 251) as u8).collect()
    }

    fn sealed_desktop(archive: &[u8]) -> Vec<u8> {
        let mut sealer = Sealer::desktop(Vec::new(), b"passphrase", 1).unwrap();
        sealer.write_all(archive).unwrap();
        sealer.finish().unwrap()
    }

    fn plaintext<R: Read + Seek>(mut opened: OpenedArchive<R>) -> Result<Vec<u8>, String> {
        opened.read(|input| {
            let mut bytes = Vec::new();
            input.read_to_end(&mut bytes).map_err(|error| error.to_string())?;
            Ok(bytes)
        })
    }

    fn open_desktop(file: Vec<u8>, passphrase: &[u8]) -> Result<Vec<u8>, String> {
        plaintext(OpenedArchive::desktop(Cursor::new(file), passphrase)?)
    }

    /// Backups written before the archive was streamed came from `aes-gcm`, and
    /// an older build opens today's with it.
    #[test]
    fn the_format_is_the_one_aes_gcm_reads_and_writes() {
        let key = [7_u8; 32];
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
        for length in LENGTHS {
            let archive = archive(length);
            let sealed = sealed_host(&archive, &key, "key-v1");
            let (header, body) = sealed.split_at(HOST_MAGIC.len() + 2 + "key-v1".len() + NONCE_LEN);
            let nonce: [u8; NONCE_LEN] = header[header.len() - NONCE_LEN..].try_into().unwrap();
            assert_eq!(
                cipher.decrypt(&Nonce::from(nonce), body).unwrap(),
                archive,
                "{length} bytes sealed here"
            );
            let whole = cipher.encrypt(&Nonce::from(nonce), archive.as_slice()).unwrap();
            assert_eq!(whole, body, "{length} bytes sealed by aes-gcm");

            let sealed = sealed_desktop(&archive);
            let (header, body) = sealed.split_at(DESKTOP_HEADER_LEN);
            let salt = &header[DESKTOP_MAGIC.len()..DESKTOP_MAGIC.len() + KDF_SALT_LEN];
            let derived = pbkdf2_hmac_sha256(b"passphrase", salt, 1).unwrap();
            let nonce: [u8; NONCE_LEN] = header[header.len() - NONCE_LEN..].try_into().unwrap();
            let opened = Aes256Gcm::new_from_slice(&derived)
                .unwrap()
                .decrypt(&Nonce::from(nonce), Payload { msg: body, aad: header })
                .unwrap();
            assert_eq!(opened, archive, "{length} bytes under a passphrase");
        }
    }

    #[test]
    fn what_was_sealed_opens_however_it_was_written() {
        let key = [3_u8; 32];
        for length in LENGTHS {
            let archive = archive(length);
            let sealed = sealed_host(&archive, &key, "key-v1");
            let opened = OpenedArchive::host(Cursor::new(&sealed), &key).unwrap();
            assert_eq!(plaintext(opened).unwrap(), archive, "{length} bytes");
            assert_eq!(open_desktop(sealed_desktop(&archive), b"passphrase").unwrap(), archive);
        }
        // tar and gzip write in pieces of their own sizes.
        let archive = archive(2 * CHUNK_LEN + 77);
        let mut sealer = Sealer::host(Vec::new(), &key, "key-v1").unwrap();
        for piece in archive.chunks(1003) {
            sealer.write_all(piece).unwrap();
            sealer.flush().unwrap();
        }
        let sealed = sealer.finish().unwrap();
        let opened = OpenedArchive::host(Cursor::new(&sealed), &key).unwrap();
        assert_eq!(plaintext(opened).unwrap(), archive);
    }

    /// Counts the bytes that passed, in either direction.
    struct Counted<T> {
        inner: T,
        bytes: Rc<Cell<usize>>,
    }

    impl<T: Write> Write for Counted<T> {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            let count = self.inner.write(data)?;
            self.bytes.set(self.bytes.get() + count);
            Ok(count)
        }
        fn flush(&mut self) -> io::Result<()> {
            self.inner.flush()
        }
    }

    impl<T: Read> Read for Counted<T> {
        fn read(&mut self, data: &mut [u8]) -> io::Result<usize> {
            let count = self.inner.read(data)?;
            self.bytes.set(self.bytes.get() + count);
            Ok(count)
        }
    }

    impl<T: Seek> Seek for Counted<T> {
        fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
            self.inner.seek(to)
        }
    }

    /// An archive is as large as the user's data: neither direction may hold
    /// more of it than one chunk.
    #[test]
    fn neither_direction_holds_more_than_one_chunk() {
        let key = [4_u8; 32];
        let passed = Rc::new(Cell::new(0));
        let mut sealer = Sealer::host(
            Counted {
                inner: Vec::new(),
                bytes: Rc::clone(&passed),
            },
            &key,
            "key-v1",
        )
        .unwrap();
        let archive = archive(20 * CHUNK_LEN + 5);
        let mut written = 0;
        for piece in archive.chunks(10_000) {
            sealer.write_all(piece).unwrap();
            written += piece.len();
            assert!(written < passed.get() + CHUNK_LEN);
        }
        let sealed = sealer.finish().unwrap().inner;

        let input = Counted {
            inner: Cursor::new(sealed),
            bytes: Rc::clone(&passed),
        };
        let mut opened = OpenedArchive::host(input, &key).unwrap();
        passed.set(0);
        opened
            .read(|plaintext| {
                let mut piece = [0_u8; 10_000];
                let mut taken = 0;
                loop {
                    let count = plaintext.read(&mut piece).unwrap();
                    taken += count;
                    assert!(passed.get() <= taken + CHUNK_LEN);
                    if count == 0 {
                        break;
                    }
                }
                assert_eq!(taken, archive.len());
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn a_damaged_cut_or_foreign_archive_never_opens() {
        let archive = archive(100_000);
        let sealed = sealed_desktop(&archive);
        for damage in [
            0,
            DESKTOP_MAGIC.len(),
            DESKTOP_HEADER_LEN - 1,
            DESKTOP_HEADER_LEN,
            sealed.len() - TAG_LEN - 1,
            sealed.len() - 1,
        ] {
            let mut damaged = sealed.clone();
            damaged[damage] ^= 1;
            assert!(open_desktop(damaged, b"passphrase").is_err(), "byte {damage}");
        }
        assert!(open_desktop(sealed.clone(), b"another phrase")
            .unwrap_err()
            .contains("wrong passphrase"));
        for length in [0, DESKTOP_HEADER_LEN, DESKTOP_HEADER_LEN + TAG_LEN - 1, sealed.len() - 1] {
            let cut = sealed[..length].to_vec();
            assert!(open_desktop(cut, b"passphrase").is_err(), "{length} bytes");
        }
        // A sealer that stopped half way leaves no archive that opens.
        let mut half = Vec::new();
        let mut sealer = Sealer::host(&mut half, &[1; 32], "key-v1").unwrap();
        sealer.write_all(&archive).unwrap();
        drop(sealer);
        assert!(OpenedArchive::host(Cursor::new(half), &[1; 32]).is_err());
    }

    /// The first pass says the file is whole; the second must not trust that.
    #[test]
    fn a_file_that_changes_after_it_was_opened_is_refused() {
        let key = [5_u8; 32];
        let path = tempfile::NamedTempFile::new().unwrap();
        let mut sealed = sealed_host(&archive(3 * CHUNK_LEN), &key, "key-v1");
        std::fs::write(path.path(), &sealed).unwrap();
        let opened = OpenedArchive::host(File::open(path.path()).unwrap(), &key).unwrap();
        let middle = sealed.len() / 2;
        sealed[middle] ^= 1;
        std::fs::write(path.path(), &sealed).unwrap();
        assert!(plaintext(opened).unwrap_err().contains("changed while it was read"));
    }

    #[test]
    fn a_host_backup_names_a_safe_key_version() {
        let version_of = |bytes: &[u8]| {
            let mut file = tempfile::tempfile().unwrap();
            file.write_all(bytes).unwrap();
            host_key_version(&file)
        };
        assert_eq!(
            version_of(&sealed_host(b"test", &[0; 32], "key-v1")).unwrap(),
            "key-v1"
        );
        for invalid in ["", ".", "..", "bad/name", "bad:name"] {
            assert!(version_of(&sealed_host(b"test", &[0; 32], invalid)).is_err());
        }
        assert!(version_of(b"").unwrap_err().contains("unsupported format"));
        assert!(version_of(b"CGBK1\0\x09key").unwrap_err().contains("truncated"));
    }

    #[test]
    fn pbkdf2_hmac_sha256_matches_standard_test_vectors() {
        // RFC 7914 / standard PBKDF2-HMAC-SHA256 vectors.
        let dk1 = pbkdf2_hmac_sha256(b"password", b"salt", 1).unwrap();
        assert_eq!(
            hex::encode(dk1),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        let dk2 = pbkdf2_hmac_sha256(b"password", b"salt", 2).unwrap();
        assert_eq!(
            hex::encode(dk2),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
    }
}
