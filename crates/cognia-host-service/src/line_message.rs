//! One JSON object per line over a stream: the framing the host's local
//! sockets share (`update_agent`, `recovery_socket`). Each protocol adds its
//! own envelope fields; this module only frames and bounds the line.

use tokio::io::{AsyncBufRead, AsyncBufReadExt as _, AsyncWrite, AsyncWriteExt as _};

/// Longest line either side reads.
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024;

/// Write `value` as one line and flush it.
pub(crate) async fn write_line<W>(writer: &mut W, value: &serde_json::Value) -> Result<(), String>
where
    W: AsyncWrite + Unpin,
{
    let mut line = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    line.push(b'\n');
    writer
        .write_all(&line)
        .await
        .map_err(|error| error.to_string())?;
    writer.flush().await.map_err(|error| error.to_string())
}

/// Read one line as a JSON value; `None` at a clean end of stream. A line
/// longer than [`MAX_MESSAGE_BYTES`] or cut before its newline is refused.
pub(crate) async fn read_line<R>(reader: &mut R) -> Result<Option<serde_json::Value>, String>
where
    R: AsyncBufRead + Unpin,
{
    let mut line = Vec::new();
    loop {
        let buffer = reader.fill_buf().await.map_err(|error| error.to_string())?;
        if buffer.is_empty() {
            if line.is_empty() {
                return Ok(None);
            }
            return Err("the message ended before its newline".into());
        }
        let (taken, done) = match buffer.iter().position(|byte| *byte == b'\n') {
            Some(at) => (at + 1, true),
            None => (buffer.len(), false),
        };
        line.extend_from_slice(&buffer[..taken]);
        reader.consume(taken);
        if line.len() > MAX_MESSAGE_BYTES {
            return Err("the message is too long".into());
        }
        if done {
            break;
        }
    }
    serde_json::from_slice(&line)
        .map(Some)
        .map_err(|error| format!("not a message: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn read(bytes: Vec<u8>) -> Result<Option<serde_json::Value>, String> {
        let mut reader = tokio::io::BufReader::new(std::io::Cursor::new(bytes));
        read_line(&mut reader).await
    }

    #[tokio::test]
    async fn a_value_crosses_as_one_line() {
        let (mut client, server) = tokio::io::duplex(4096);
        write_line(&mut client, &serde_json::json!({ "op": "status" }))
            .await
            .unwrap();
        // Dropping the whole client end is what closes the stream; a split
        // write half alone would leave it open and the second read waiting.
        drop(client);
        let mut reader = tokio::io::BufReader::new(server);
        assert_eq!(
            read_line(&mut reader).await.unwrap(),
            Some(serde_json::json!({ "op": "status" }))
        );
        assert_eq!(read_line(&mut reader).await.unwrap(), None);
    }

    #[tokio::test]
    async fn a_long_a_cut_or_a_broken_line_is_refused() {
        let mut long = b"{\"pad\":\"".to_vec();
        long.extend(std::iter::repeat_n(b'x', MAX_MESSAGE_BYTES));
        long.extend_from_slice(b"\"}\n");
        assert!(read(long).await.unwrap_err().contains("too long"));
        assert!(read(b"{\"op\":\"status\"}".to_vec())
            .await
            .unwrap_err()
            .contains("newline"));
        assert!(read(b"nope\n".to_vec())
            .await
            .unwrap_err()
            .contains("not a message"));
        assert_eq!(read(Vec::new()).await.unwrap(), None);
    }
}
