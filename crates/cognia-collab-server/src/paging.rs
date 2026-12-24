//! Keyset cursors: where the page after this one starts.
//!
//! A cursor is the ordering key of the last row it follows, encoded so callers
//! hand it back rather than build one. A listing continues after that key
//! whatever was added, decided or removed in between.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{de::DeserializeOwned, Serialize};

use crate::api::Failure;

/// How many rows one page carries.
pub const PAGE_ROWS: usize = 200;

pub fn encode<K: Serialize>(key: &K) -> String {
    URL_SAFE_NO_PAD.encode(serde_json::to_vec(key).expect("a cursor key serializes"))
}

/// `None` in, `None` out; anything this server did not issue is refused.
pub fn decode<K: DeserializeOwned>(raw: Option<&str>) -> Result<Option<K>, Failure> {
    raw.map(|raw| {
        URL_SAFE_NO_PAD.decode(raw).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .ok_or_else(|| Failure::BadRequest("cursor is not one this server issued".into()))
    }).transpose()
}

/// Cut `rows`, read one deeper than a page, to the page, and name the last row
/// kept when there was one more.
pub fn cut<T, K>(rows: &mut Vec<T>, key: impl Fn(&T) -> K) -> Option<K> {
    let more = rows.len() > PAGE_ROWS;
    rows.truncate(PAGE_ROWS);
    more.then(|| rows.last().map(key)).flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_names_where_the_next_one_starts_only_when_there_is_one() {
        let mut exact: Vec<usize> = (0..PAGE_ROWS).collect();
        assert_eq!(cut(&mut exact, |row| *row), None);
        assert_eq!(exact.len(), PAGE_ROWS);
        let mut over: Vec<usize> = (0..=PAGE_ROWS).collect();
        assert_eq!(cut(&mut over, |row| *row), Some(PAGE_ROWS - 1));
        assert_eq!(over.len(), PAGE_ROWS);
    }

    #[test]
    fn a_cursor_reads_back_as_written_and_nothing_else_does() {
        let key = (7_i64, "usr_ü".to_owned());
        assert!(matches!(decode::<(i64, String)>(Some(&encode(&key))), Ok(Some(read)) if read == key));
        assert!(matches!(decode::<(i64, String)>(None), Ok(None)));
        assert!(decode::<(i64, String)>(Some("7.usr")).is_err());
        assert!(decode::<(i64, String)>(Some(&encode(&"usr"))).is_err());
    }
}
