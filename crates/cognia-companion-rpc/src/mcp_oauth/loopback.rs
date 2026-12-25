//! The callback address of a sign-in on the device the person sits at
//! (ADR-0279).
//!
//! A desktop can drive another Host. The browser opens here and returns to
//! `127.0.0.1` here, so this device has to listen. It only takes the query of
//! the one expected request and hands it to the page, which sends it to the
//! Host. The code alone is worth nothing without the verifier on the Host.

use std::collections::HashMap;
use std::time::Duration;

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

const MAX_REQUEST_BYTES: usize = 16 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
/// As long as an attempt is open on the Host.
const LISTEN_TIME: Duration = Duration::from_secs(600);
const MAX_LISTENERS: usize = 4;

/// What the browser page says afterwards, in the user's language.
#[derive(Debug, Clone, Deserialize)]
pub struct CallbackPage {
    pub done: String,
    pub failed: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct CallbackAnswer {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub iss: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallbackListener {
    pub listener_id: String,
    pub url: String,
}

struct Waiting {
    answer: Option<oneshot::Receiver<CallbackAnswer>>,
    task: tokio::task::JoinHandle<()>,
}

static LISTENERS: Lazy<Mutex<HashMap<String, Waiting>>> = Lazy::new(Default::default);

/// Listen on a free port until the browser came back, or until the time is up.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn mcp_sign_in_listen(page: CallbackPage) -> Result<CallbackListener, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|error| format!("cannot listen for the sign-in: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    let (send, answer) = oneshot::channel();
    let task = tokio::spawn(async move {
        let _ = tokio::time::timeout(LISTEN_TIME, async {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                if let Some(received) = serve(stream, &page).await {
                    let _ = send.send(received);
                    return;
                }
            }
        })
        .await;
    });
    let id = uuid::Uuid::new_v4().to_string();
    let mut listeners = LISTENERS.lock();
    listeners.retain(|_, waiting| !waiting.task.is_finished() || waiting.answer.is_some());
    if listeners.len() >= MAX_LISTENERS {
        // The oldest cannot be told apart, and one person signs in to one
        // service at a time, so all that are left over go.
        for (_, waiting) in listeners.drain() {
            waiting.task.abort();
        }
    }
    listeners.insert(
        id.clone(),
        Waiting {
            answer: Some(answer),
            task,
        },
    );
    Ok(CallbackListener {
        listener_id: id,
        url: format!("http://127.0.0.1:{port}/callback"),
    })
}

/// What the browser brought back. `null` when it never came.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn mcp_sign_in_wait(listener_id: String) -> Result<Option<CallbackAnswer>, String> {
    let answer = LISTENERS
        .lock()
        .get_mut(&listener_id)
        .and_then(|waiting| waiting.answer.take());
    let Some(answer) = answer else {
        return Ok(None);
    };
    let received = answer.await.ok();
    LISTENERS.lock().remove(&listener_id);
    Ok(received)
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn mcp_sign_in_unlisten(listener_id: String) -> Result<(), String> {
    if let Some(waiting) = LISTENERS.lock().remove(&listener_id) {
        waiting.task.abort();
    }
    Ok(())
}

/// Answer one request. `None` for anything that is not the callback, such as
/// the browser asking for an icon.
async fn serve(mut stream: TcpStream, page: &CallbackPage) -> Option<CallbackAnswer> {
    let head = tokio::time::timeout(REQUEST_TIMEOUT, read_head(&mut stream))
        .await
        .ok()??;
    let answer = parse(&head);
    let (status, text) = match &answer {
        Some(answer) if answer.code.is_some() => ("200 OK", page.done.as_str()),
        Some(_) => ("400 Bad Request", page.failed.as_str()),
        None => ("404 Not Found", ""),
    };
    let escaped = text
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let body = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>Cognia</title>\
         <body style=\"font:14px system-ui;padding:2rem\"><p>{escaped}</p></body>"
    );
    // `Referrer-Policy`: the address of this page contains the code.
    let response = format!(
        "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\n\
         content-length: {}\r\nreferrer-policy: no-referrer\r\ncache-control: no-store\r\n\
         connection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
    answer
}

async fn read_head(stream: &mut TcpStream) -> Option<String> {
    let mut bytes = Vec::new();
    let mut chunk = [0_u8; 1024];
    while !bytes.windows(4).any(|window| window == b"\r\n\r\n") {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 || bytes.len() + read > MAX_REQUEST_BYTES {
            return None;
        }
        bytes.extend_from_slice(&chunk[..read]);
    }
    String::from_utf8(bytes).ok()
}

fn parse(head: &str) -> Option<CallbackAnswer> {
    let mut line = head.lines().next()?.split(' ');
    if line.next() != Some("GET") {
        return None;
    }
    let url = url::Url::parse(&format!("http://127.0.0.1{}", line.next()?)).ok()?;
    if url.path() != "/callback" {
        return None;
    }
    let mut answer = CallbackAnswer::default();
    for (name, value) in url.query_pairs() {
        let slot = match name.as_ref() {
            "code" => &mut answer.code,
            "state" => &mut answer.state,
            "iss" => &mut answer.iss,
            "error" => &mut answer.error,
            _ => continue,
        };
        *slot = Some(value.into_owned());
    }
    // A page that scans ports must not end the wait with an empty request.
    (answer.state.is_some() && (answer.code.is_some() || answer.error.is_some())).then_some(answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page() -> CallbackPage {
        CallbackPage {
            done: "Done <ok>".into(),
            failed: "Failed".into(),
        }
    }

    async fn get(url: &str) -> (String, String) {
        let url = url::Url::parse(url).unwrap();
        let mut stream = TcpStream::connect(("127.0.0.1", url.port().unwrap()))
            .await
            .unwrap();
        let target = match url.query() {
            Some(query) => format!("{}?{query}", url.path()),
            None => url.path().to_string(),
        };
        stream
            .write_all(format!("GET {target} HTTP/1.1\r\nhost: x\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut text = String::new();
        stream.read_to_string(&mut text).await.unwrap();
        let (head, body) = text.split_once("\r\n\r\n").unwrap();
        (head.to_string(), body.to_string())
    }

    #[tokio::test]
    async fn the_callback_is_handed_over_and_other_requests_are_not() {
        let listener = mcp_sign_in_listen(page()).await.unwrap();
        let base = listener.url.trim_end_matches("/callback");
        assert!(get(&format!("{base}/favicon.ico")).await.0.contains("404"));
        assert!(get(&listener.url).await.0.contains("404"));

        let id = listener.listener_id.clone();
        let waiting = tokio::spawn(async move { mcp_sign_in_wait(id).await.unwrap() });
        let (head, body) = get(&format!(
            "{}?code=a%2Bb&state=s&iss=http%3A%2F%2Fserver&other=1",
            listener.url
        ))
        .await;
        assert!(head.contains("200 OK") && head.contains("no-referrer"));
        assert!(body.contains("Done &lt;ok&gt;"));
        assert_eq!(
            waiting.await.unwrap(),
            Some(CallbackAnswer {
                code: Some("a+b".into()),
                state: Some("s".into()),
                iss: Some("http://server".into()),
                error: None,
            })
        );
        // Taken once.
        assert_eq!(mcp_sign_in_wait(listener.listener_id).await.unwrap(), None);
    }

    #[tokio::test]
    async fn a_refusal_is_an_answer_and_closing_ends_the_wait() {
        let refused = mcp_sign_in_listen(page()).await.unwrap();
        let (head, body) = get(&format!("{}?error=access_denied&state=s", refused.url)).await;
        assert!(head.contains("400") && body.contains("Failed"));
        let answer = mcp_sign_in_wait(refused.listener_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(answer.error.as_deref(), Some("access_denied"));

        let closed = mcp_sign_in_listen(page()).await.unwrap();
        let id = closed.listener_id.clone();
        let waiting = tokio::spawn(async move { mcp_sign_in_wait(id).await.unwrap() });
        tokio::task::yield_now().await;
        mcp_sign_in_unlisten(closed.listener_id).await.unwrap();
        assert_eq!(waiting.await.unwrap(), None);
    }
}
