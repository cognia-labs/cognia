//! One plain HTTP request to a port on this machine.
//!
//! For health checks of local processes: no proxy, no TLS, no redirects, and
//! only `127.0.0.1`, which is the one address that embedded previews may load.

use std::net::Ipv4Addr;
use std::time::Duration;

use http_body_util::{BodyExt, Empty};
use hyper::body::Bytes;
use hyper::{header, Request};
use hyper_util::rt::TokioIo;
use tokio::net::{TcpSocket, TcpStream};
use tokio::time::error::Elapsed;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoopbackResponse {
    pub status: u16,
    /// At most the requested number of bytes.
    pub body: Vec<u8>,
}

/// Whether something accepts connections on `127.0.0.1:port`.
pub async fn accepts(port: u16, timeout: Duration) -> bool {
    tokio::time::timeout(timeout, connect(port))
        .await
        .is_ok_and(|connected| connected.is_ok())
}

/// Whether nothing listens on `127.0.0.1:port`. No answer in time is not a
/// refusal: a busy machine is slow to answer, and the port may well be taken.
pub async fn refuses(port: u16, timeout: Duration) -> bool {
    refused(tokio::time::timeout(timeout, connect(port)).await)
}

async fn connect(port: u16) -> std::io::Result<TcpStream> {
    let socket = TcpSocket::new_v4()?;
    #[cfg(windows)]
    report_refusal_at_once(&socket);
    socket.connect((Ipv4Addr::LOCALHOST, port).into()).await
}

/// Windows asks a port that refuses again and again for two seconds before it
/// says so, and a shorter timeout then reads every free port as a silent one.
/// On this machine the first answer counts. If the option is not supported, the
/// answer is only slower.
#[cfg(windows)]
fn report_refusal_at_once(socket: &TcpSocket) {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{
        WSAIoctl, SIO_TCP_INITIAL_RTO, TCP_INITIAL_RTO_NO_SYN_RETRANSMISSIONS,
        TCP_INITIAL_RTO_PARAMETERS,
    };
    let parameters = TCP_INITIAL_RTO_PARAMETERS {
        // TCP_INITIAL_RTO_UNSPECIFIED_RTT
        Rtt: u16::MAX,
        MaxSynRetransmissions: TCP_INITIAL_RTO_NO_SYN_RETRANSMISSIONS as u8,
    };
    let mut returned = 0;
    // SAFETY: the socket is open for as long as `socket` is borrowed, and the
    // parameters outlive this synchronous call.
    unsafe {
        WSAIoctl(
            socket.as_raw_socket() as _,
            SIO_TCP_INITIAL_RTO,
            std::ptr::from_ref(&parameters).cast(),
            std::mem::size_of::<TCP_INITIAL_RTO_PARAMETERS>() as u32,
            std::ptr::null_mut(),
            0,
            &mut returned,
            std::ptr::null_mut(),
            None,
        );
    }
}

fn refused<T>(outcome: Result<std::io::Result<T>, Elapsed>) -> bool {
    matches!(outcome, Ok(Err(error)) if error.kind() == std::io::ErrorKind::ConnectionRefused)
}

/// `GET http://127.0.0.1:<port><path>`. `path` starts with `/` and may carry a
/// query. `timeout` covers the whole exchange.
pub async fn get(
    port: u16,
    path: &str,
    max_body: usize,
    timeout: Duration,
) -> Result<LoopbackResponse, String> {
    tokio::time::timeout(timeout, exchange(port, path, max_body))
        .await
        .map_err(|_| "no complete answer in time".to_string())?
}

async fn exchange(port: u16, path: &str, max_body: usize) -> Result<LoopbackResponse, String> {
    let stream = connect(port)
        .await
        .map_err(|error| format!("connect: {error}"))?;
    let request = Request::get(path)
        .header(header::HOST, format!("127.0.0.1:{port}"))
        .header(header::USER_AGENT, "Cognia")
        .header(header::ACCEPT, "*/*")
        .body(Empty::<Bytes>::new())
        .map_err(|error| format!("request: {error}"))?;
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|error| format!("handshake: {error}"))?;
    let respond = async {
        let response = sender
            .send_request(request)
            .await
            .map_err(|error| format!("response: {error}"))?;
        let status = response.status().as_u16();
        let mut incoming = response.into_body();
        let mut body = Vec::new();
        while body.len() < max_body {
            match incoming.frame().await {
                Some(Ok(frame)) => {
                    if let Some(data) = frame.data_ref() {
                        let room = max_body - body.len();
                        body.extend_from_slice(&data[..data.len().min(room)]);
                    }
                }
                // What arrived before the end still answers the check.
                Some(Err(_)) | None => break,
            }
        }
        Ok(LoopbackResponse { status, body })
    };
    tokio::pin!(connection);
    tokio::pin!(respond);
    tokio::select! {
        result = &mut respond => result,
        // The connection drives the exchange. Once it ends, the answer is
        // either buffered or will not come; `respond` tells which.
        _ = &mut connection => respond.await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const TIMEOUT: Duration = Duration::from_secs(2);

    /// Answers one connection with `response` and reports the request.
    async fn serve(response: &'static [u8]) -> (u16, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let served = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 4096];
            let read = socket.read(&mut request).await.unwrap();
            socket.write_all(response).await.unwrap();
            String::from_utf8_lossy(&request[..read]).into_owned()
        });
        (port, served)
    }

    #[tokio::test]
    async fn status_and_a_chunked_body_are_read() {
        let (port, served) =
            serve(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nrea\r\n2\r\ndy\r\n0\r\n\r\n")
                .await;
        let response = get(port, "/status?full=1", 1024, TIMEOUT).await.unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.body, b"ready");
        let request = served.await.unwrap();
        assert!(
            request.starts_with("GET /status?full=1 HTTP/1.1\r\n"),
            "{request}"
        );
        assert!(
            request.contains(&format!("host: 127.0.0.1:{port}")),
            "{request}"
        );
    }

    #[tokio::test]
    async fn a_redirect_is_reported_and_a_long_body_is_cut() {
        let (port, _) =
            serve(b"HTTP/1.1 302 Found\r\nLocation: http://example.com/\r\nContent-Length: 6\r\n\r\nabcdef")
                .await;
        let response = get(port, "/", 4, TIMEOUT).await.unwrap();
        assert_eq!(
            (response.status, response.body.as_slice()),
            (302, &b"abcd"[..])
        );
    }

    /// The port probe of plugin processes gives a port 300 ms.
    #[tokio::test]
    async fn a_free_port_refuses_at_once() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        assert!(refuses(port, Duration::from_millis(300)).await);
    }

    #[tokio::test]
    async fn no_answer_in_time_is_no_refusal() {
        let silence = std::future::pending::<std::io::Result<()>>();
        assert!(!refused(
            tokio::time::timeout(Duration::from_millis(1), silence).await
        ));
    }

    #[tokio::test]
    async fn a_silent_or_missing_server_is_an_error() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(accepts(port, TIMEOUT).await);
        assert!(!refuses(port, TIMEOUT).await);
        assert!(get(port, "/", 16, Duration::from_millis(100))
            .await
            .is_err());
        drop(listener);
        assert!(!accepts(port, TIMEOUT).await);
        assert!(refuses(port, TIMEOUT).await);
        assert!(get(port, "/", 16, TIMEOUT).await.is_err());
    }
}
