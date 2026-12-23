//! Reassembles text lines from network chunks, for the two streaming parsers
//! ([`crate::sse_stream`] and [`crate::ndjson_stream`]).
//!
//! Lines are kept as raw bytes until they are complete. A chunk boundary can
//! fall inside a multi-byte UTF-8 character, so decoding chunk by chunk would
//! corrupt that character; decoding a whole line never does.
//!
//! Every byte is scanned once and the consumed prefix is released once per
//! chunk, so a chunk holding thousands of short lines costs linear time.

/// Which bytes end a line.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LineEnding {
    /// `\n` only (NDJSON).
    Lf,
    /// `\n`, `\r` or `\r\n`, in any mixture (Server-Sent Events).
    Any,
}

#[derive(Debug)]
pub(crate) struct LineFramer {
    ending: LineEnding,
    bytes: Vec<u8>,
    /// First byte of the current line.
    start: usize,
    /// Bytes before this offset hold no line ending of the current line.
    scanned: usize,
    /// The previous line ended with `\r`; a `\n` that follows belongs to it.
    skip_lf: bool,
}

impl LineFramer {
    pub(crate) fn new(ending: LineEnding) -> Self {
        Self {
            ending,
            bytes: Vec::new(),
            start: 0,
            scanned: 0,
            skip_lf: false,
        }
    }

    /// Append one network chunk, releasing the lines already handed out.
    pub(crate) fn push(&mut self, chunk: &[u8]) {
        self.bytes.drain(..self.start);
        self.scanned -= self.start;
        self.start = 0;
        self.bytes.extend_from_slice(chunk);
    }

    /// The next complete line, without its line ending.
    pub(crate) fn next_line(&mut self) -> Option<&[u8]> {
        if self.skip_lf {
            match self.bytes.get(self.start) {
                None => return None,
                Some(b'\n') => {
                    self.start += 1;
                    self.scanned = self.start;
                }
                Some(_) => {}
            }
            self.skip_lf = false;
        }
        let ending = self.ending;
        let found = self.bytes[self.scanned..]
            .iter()
            .position(|byte| *byte == b'\n' || (*byte == b'\r' && ending == LineEnding::Any));
        let Some(offset) = found else {
            self.scanned = self.bytes.len();
            return None;
        };
        let end = self.scanned + offset;
        let line = self.start..end;
        self.skip_lf = self.bytes[end] == b'\r';
        self.start = end + 1;
        self.scanned = self.start;
        Some(&self.bytes[line])
    }

    /// The bytes of the line that has not ended yet.
    pub(crate) fn unfinished(&self) -> &[u8] {
        &self.bytes[self.start..]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(ending: LineEnding, chunks: &[&[u8]]) -> (Vec<Vec<u8>>, Vec<u8>) {
        let mut framer = LineFramer::new(ending);
        let mut seen = Vec::new();
        for chunk in chunks {
            framer.push(chunk);
            while let Some(line) = framer.next_line() {
                seen.push(line.to_vec());
            }
        }
        (seen, framer.unfinished().to_vec())
    }

    #[test]
    fn splits_on_every_sse_line_ending_at_every_chunk_boundary() {
        let input = b"a\nb\r\nc\rd\r\n\r\ne";
        let expected: Vec<Vec<u8>> = [&b"a"[..], b"b", b"c", b"d", b""]
            .iter()
            .map(|line| line.to_vec())
            .collect();
        for split in 0..=input.len() {
            let (seen, rest) = lines(LineEnding::Any, &[&input[..split], &input[split..]]);
            assert_eq!(seen, expected, "split at {split}");
            assert_eq!(rest, b"e", "split at {split}");
        }
    }

    #[test]
    fn keeps_a_carriage_return_inside_an_ndjson_line() {
        let (seen, rest) = lines(LineEnding::Lf, &[b"{\"a\":\r1}\r\n", b"tail"]);
        assert_eq!(seen, vec![b"{\"a\":\r1}\r".to_vec()]);
        assert_eq!(rest, b"tail");
    }

    #[test]
    fn scans_each_byte_of_a_dense_chunk_once() {
        let mut framer = LineFramer::new(LineEnding::Any);
        framer.push(&b"x\n".repeat(4096));
        let mut count = 0;
        while framer.next_line().is_some() {
            count += 1;
            // Handing out a line must not move or copy the lines after it.
            assert_eq!(framer.bytes.len(), 8192);
        }
        assert_eq!(count, 4096);
        framer.push(b"");
        assert!(framer.bytes.is_empty());
    }
}
