//! Read the output of a child process line by line, with a limit per line.
//!
//! `AsyncBufReadExt::lines` collects a line until its end, however long it is,
//! and stops for good at the first byte that is not UTF-8. A child that prints
//! a progress bar without a line end or a binary file would then take all
//! memory, or block because nobody empties its pipe any more.
//!
//! A log is read with [`BoundedLines::next_piece`]: a long line arrives in
//! pieces and nothing is lost. A protocol with one message per line is read with
//! [`BoundedLines::next_line`]: half a message is of no use, so a line that is
//! too long is cut and marked.

use std::io;

use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};

/// The limit for a line of a log.
pub const MAX_LOG_LINE_BYTES: usize = 1024 * 1024;

/// A line of a log, or a part of one that is longer than the limit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinePiece {
    pub text: String,
    /// The same line goes on in the next piece.
    pub continues: bool,
}

/// A line of a protocol.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WholeLine {
    pub text: String,
    /// The line was longer than the limit; `text` is only its beginning.
    pub cut: bool,
}

/// What ended the bytes that are in the buffer now.
enum End {
    Line,
    Limit,
    Stream,
}

/// Both read functions are cancel safe: what was read stays here for the next
/// call. Bytes that are not UTF-8 become replacement characters.
pub struct BoundedLines<R> {
    reader: BufReader<R>,
    limit: usize,
    buffer: Vec<u8>,
    /// The rest of a line that was cut is being skipped.
    skipping: bool,
}

impl<R: AsyncRead + Unpin> BoundedLines<R> {
    /// `limit` is the number of bytes one line or piece may have.
    pub fn new(reader: R, limit: usize) -> Self {
        Self {
            reader: BufReader::new(reader),
            // A piece must hold at least one character.
            limit: limit.max(4),
            buffer: Vec::new(),
            skipping: false,
        }
    }

    /// The next line, or the next part of a line longer than the limit. `None`
    /// at the end of the stream.
    pub async fn next_piece(&mut self) -> io::Result<Option<LinePiece>> {
        let continues = match self.fill().await? {
            End::Line => false,
            End::Limit => true,
            End::Stream if self.buffer.is_empty() => return Ok(None),
            End::Stream => false,
        };
        // A character that the limit cut in two belongs to the next piece.
        let rest = match std::str::from_utf8(&self.buffer) {
            Err(error) if continues && error.error_len().is_none() && error.valid_up_to() > 0 => {
                self.buffer.split_off(error.valid_up_to())
            }
            _ => Vec::new(),
        };
        let text = self.take_text();
        self.buffer = rest;
        Ok(Some(LinePiece { text, continues }))
    }

    /// The next whole line. Of a line longer than the limit only the beginning
    /// is returned and the rest is skipped. `None` at the end of the stream.
    pub async fn next_line(&mut self) -> io::Result<Option<WholeLine>> {
        if !self.skipping {
            match self.fill().await? {
                End::Limit => self.skipping = true,
                End::Stream if self.buffer.is_empty() => return Ok(None),
                End::Line | End::Stream => {
                    return Ok(Some(WholeLine {
                        text: self.take_text(),
                        cut: false,
                    }))
                }
            }
        }
        loop {
            let available = self.reader.fill_buf().await?;
            let end = available.iter().position(|byte| *byte == b'\n');
            let last = end.is_some() || available.is_empty();
            let used = end.map_or(available.len(), |end| end + 1);
            self.reader.consume(used);
            if last {
                break;
            }
        }
        self.skipping = false;
        Ok(Some(WholeLine {
            text: self.take_text(),
            cut: true,
        }))
    }

    /// Read until the buffer holds the rest of a line or as much as is allowed.
    async fn fill(&mut self) -> io::Result<End> {
        loop {
            let available = self.reader.fill_buf().await?;
            if available.is_empty() {
                return Ok(End::Stream);
            }
            let room = self.limit - self.buffer.len();
            let end = available.iter().position(|byte| *byte == b'\n');
            if let Some(end) = end.filter(|end| *end <= room) {
                self.buffer.extend_from_slice(&available[..end]);
                self.reader.consume(end + 1);
                return Ok(End::Line);
            }
            if room == 0 {
                return Ok(End::Limit);
            }
            let used = available.len().min(room);
            self.buffer.extend_from_slice(&available[..used]);
            self.reader.consume(used);
        }
    }

    fn take_text(&mut self) -> String {
        let mut bytes = std::mem::take(&mut self.buffer);
        if bytes.last() == Some(&b'\r') {
            bytes.pop();
        }
        String::from_utf8(bytes)
            .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn pieces(input: &[u8], limit: usize) -> Vec<(String, bool)> {
        let mut lines = BoundedLines::new(input, limit);
        let mut all = Vec::new();
        while let Some(piece) = lines.next_piece().await.unwrap() {
            all.push((piece.text, piece.continues));
        }
        all
    }

    async fn whole(input: &[u8], limit: usize) -> Vec<(String, bool)> {
        let mut lines = BoundedLines::new(input, limit);
        let mut all = Vec::new();
        while let Some(line) = lines.next_line().await.unwrap() {
            all.push((line.text, line.cut));
        }
        all
    }

    fn owned(expected: &[(&str, bool)]) -> Vec<(String, bool)> {
        expected
            .iter()
            .map(|(text, more)| (text.to_string(), *more))
            .collect()
    }

    #[tokio::test]
    async fn lines_within_the_limit_arrive_as_they_are() {
        let input = b"one\r\n\ntwo\nlast";
        let expected = owned(&[("one", false), ("", false), ("two", false), ("last", false)]);
        assert_eq!(pieces(input, 8).await, expected);
        assert_eq!(whole(input, 8).await, expected);
    }

    #[tokio::test]
    async fn a_long_line_is_split_for_a_log_and_cut_for_a_protocol() {
        let input = b"abcdefghij\nnext\nabcd\nabcdefgh";
        assert_eq!(
            pieces(input, 4).await,
            owned(&[
                ("abcd", true),
                ("efgh", true),
                ("ij", false),
                ("next", false),
                // Exactly the limit is not too long.
                ("abcd", false),
                ("abcd", true),
                ("efgh", false),
            ])
        );
        assert_eq!(
            whole(input, 4).await,
            owned(&[
                ("abcd", true),
                ("next", false),
                ("abcd", false),
                ("abcd", true)
            ])
        );
    }

    #[tokio::test]
    async fn a_split_keeps_characters_whole() {
        let line = "ä".repeat(5);
        let split = pieces(format!("{line}\n").as_bytes(), 5).await;
        assert_eq!(split, owned(&[("ää", true), ("ää", true), ("ä", false)]));
    }

    #[tokio::test]
    async fn bytes_that_are_not_text_do_not_end_the_stream() {
        let input = b"a\xffb\nnext\n";
        let expected = owned(&[("a\u{fffd}b", false), ("next", false)]);
        assert_eq!(pieces(input, 64).await, expected);
        assert_eq!(whole(input, 64).await, expected);
    }

    #[tokio::test]
    async fn output_without_a_line_end_never_takes_more_than_the_limit() {
        let endless = tokio::io::AsyncReadExt::take(tokio::io::repeat(b'x'), 10_000_000);
        let mut lines = BoundedLines::new(endless, 1_000);
        let mut bytes = 0;
        while let Some(piece) = lines.next_piece().await.unwrap() {
            assert!(piece.text.len() <= 1_000 && lines.buffer.capacity() <= 16_384);
            bytes += piece.text.len();
        }
        assert_eq!(bytes, 10_000_000);
    }

    #[tokio::test]
    async fn a_cancelled_read_loses_nothing() {
        use tokio::io::AsyncWriteExt;
        let (mut writer, reader) = tokio::io::duplex(64);
        let mut lines = BoundedLines::new(reader, 6);
        for (part, length) in [("hel", 3), ("lo wor", 6)] {
            writer.write_all(part.as_bytes()).await.unwrap();
            let pause = std::time::Duration::from_millis(20);
            assert!(tokio::time::timeout(pause, lines.next_line())
                .await
                .is_err());
            assert_eq!(lines.buffer.len(), length);
        }
        writer.write_all(b"ld\nnext\n").await.unwrap();
        let line = lines.next_line().await.unwrap().unwrap();
        assert_eq!((line.text.as_str(), line.cut), ("hello ", true));
        assert_eq!(lines.next_line().await.unwrap().unwrap().text, "next");
    }
}
