//! The three sockets a desktop is made through. [`HostPort`] is what the
//! engine needs of them; [`Sockets`] is the Host's.

use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use async_trait::async_trait;
use bytes::Bytes;
use cognia_host_service::line_message::{read_line, write_line};
use http_body_util::{BodyExt as _, Full, Limited};
use hyper::{header, Request};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite, BufReader};
use tokio::net::UnixStream;

pub const DOCKER_SOCKET_ENV: &str = "COGNIA_DESKTOP_DOCKER_SOCKET";
pub const VOLUMES_SOCKET_ENV: &str = "COGNIA_MEMBER_VOLUMES_SOCKET";
pub const GATEWAY_SOCKET_ENV: &str = "COGNIA_DESKTOP_GATEWAY_SOCKET";

/// Making and opening a volume writes a filesystem.
const VOLUME_TIMEOUT: Duration = Duration::from_secs(120);
const GATEWAY_TIMEOUT: Duration = Duration::from_secs(10);
const DOCKER_TIMEOUT: Duration = Duration::from_secs(60);
const PULL_TIMEOUT: Duration = Duration::from_secs(900);
const MAX_DOCKER_ANSWER: usize = 16 * 1024 * 1024;

pub trait GuestStream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> GuestStream for T {}

/// An `Err` means nobody knows what happened: the request may have been
/// carried out.
#[async_trait]
pub trait HostPort: Send + Sync {
    /// A Docker request; the status and the body (`Null` when it is not JSON).
    async fn docker(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Result<(u16, Value), String>;
    /// One request to the volume service.
    async fn volumes(&self, request: Value) -> Result<Value, String>;
    /// One request to the desktop gateway that is answered with one line.
    async fn gateway(&self, request: Value) -> Result<Value, String>;
    /// A connection to a port of the desktop at `address`.
    async fn connect(&self, address: Ipv4Addr, port: u16) -> Result<Box<dyn GuestStream>, String>;
    /// Whether the server in the desktop answers to `token`.
    async fn healthy(&self, address: Ipv4Addr, token: &str) -> bool;
}

#[derive(Clone, Debug)]
pub struct Sockets {
    docker: PathBuf,
    volumes: PathBuf,
    gateway: PathBuf,
}

async fn within<T>(
    limit: Duration,
    what: &str,
    work: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    tokio::time::timeout(limit, work)
        .await
        .unwrap_or_else(|_| Err("no answer in time".into()))
        .map_err(|error| format!("{what}: {error}"))
}

/// One line out, one line in. The connection stays usable afterwards.
async fn ask(socket: &Path, request: &Value) -> Result<(Value, BufReader<UnixStream>), String> {
    let mut stream = BufReader::new(
        UnixStream::connect(socket)
            .await
            .map_err(|e| e.to_string())?,
    );
    write_line(&mut stream, request).await?;
    let reply = read_line(&mut stream)
        .await?
        .ok_or("closed without an answer")?;
    Ok((reply, stream))
}

/// One HTTP exchange over a connection of its own.
async fn exchange(
    stream: impl GuestStream + 'static,
    request: Request<Full<Bytes>>,
) -> Result<(u16, Bytes), String> {
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|e| e.to_string())?;
    let driver = tokio::spawn(connection);
    let answer = async {
        let response = sender
            .send_request(request)
            .await
            .map_err(|e| e.to_string())?;
        let status = response.status().as_u16();
        let body = Limited::new(response.into_body(), MAX_DOCKER_ANSWER)
            .collect()
            .await
            .map_err(|e| e.to_string())?;
        Ok((status, body.to_bytes()))
    }
    .await;
    driver.abort();
    answer
}

impl Sockets {
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let path = |key: &str| {
            lookup(key)
                .map(|value| PathBuf::from(value.trim()))
                .filter(|path| path.is_absolute())
                .ok_or_else(|| format!("{key} must name a socket"))
        };
        Ok(Self {
            docker: path(DOCKER_SOCKET_ENV)?,
            volumes: path(VOLUMES_SOCKET_ENV)?,
            gateway: path(GATEWAY_SOCKET_ENV)?,
        })
    }
}

#[async_trait]
impl HostPort for Sockets {
    async fn docker(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Result<(u16, Value), String> {
        let limit = if path.starts_with("/images/create") {
            PULL_TIMEOUT
        } else {
            DOCKER_TIMEOUT
        };
        within(limit, "the desktop Docker proxy", async {
            let request = Request::builder()
                .method(method)
                .uri(path)
                .header(header::HOST, "docker")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Full::new(
                    body.map(|b| Bytes::from(b.to_string())).unwrap_or_default(),
                ))
                .map_err(|e| e.to_string())?;
            let stream = UnixStream::connect(&self.docker)
                .await
                .map_err(|e| e.to_string())?;
            let (status, bytes) = exchange(stream, request).await?;
            Ok((
                status,
                serde_json::from_slice(&bytes).unwrap_or(Value::Null),
            ))
        })
        .await
    }

    async fn volumes(&self, request: Value) -> Result<Value, String> {
        within(VOLUME_TIMEOUT, "the volume service", async {
            Ok(ask(&self.volumes, &request).await?.0)
        })
        .await
    }

    async fn gateway(&self, request: Value) -> Result<Value, String> {
        within(GATEWAY_TIMEOUT, "the desktop gateway", async {
            Ok(ask(&self.gateway, &request).await?.0)
        })
        .await
    }

    async fn connect(&self, address: Ipv4Addr, port: u16) -> Result<Box<dyn GuestStream>, String> {
        within(GATEWAY_TIMEOUT, "the desktop gateway", async {
            let request = json!({ "op": "view", "address": address, "port": port });
            let (reply, stream) = ask(&self.gateway, &request).await?;
            if reply["ok"] != true {
                return Err(reply["error"].as_str().unwrap_or("refused").to_string());
            }
            Ok(Box::new(stream) as Box<dyn GuestStream>)
        })
        .await
    }

    async fn healthy(&self, address: Ipv4Addr, token: &str) -> bool {
        let answer = async {
            let request = Request::get("/cognia/health")
                .header(header::HOST, address.to_string())
                .header("X-Cognia-Sandbox-Token", token)
                .body(Full::default())
                .map_err(|e| e.to_string())?;
            let stream = self.connect(address, SERVER_PORT).await?;
            within(GATEWAY_TIMEOUT, "the desktop", exchange(stream, request)).await
        };
        matches!(answer.await, Ok((200, _)))
    }
}

/// The desktop image's computer server.
pub const SERVER_PORT: u16 = 8000;

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::UnixListener;

    fn sockets(dir: &Path) -> Sockets {
        Sockets::from_lookup(|key| {
            let name = match key {
                DOCKER_SOCKET_ENV => "docker",
                VOLUMES_SOCKET_ENV => "volumes",
                _ => "gateway",
            };
            Some(dir.join(name).display().to_string())
        })
        .unwrap()
    }

    /// Answer one connection with `reply`, and return what was asked.
    fn serve(
        path: PathBuf,
        until: &'static str,
        reply: &'static str,
    ) -> tokio::task::JoinHandle<String> {
        let listener = UnixListener::bind(path).unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut seen = Vec::new();
            while !String::from_utf8_lossy(&seen).ends_with(until) {
                let mut byte = [0; 1];
                stream.read_exact(&mut byte).await.unwrap();
                seen.push(byte[0]);
            }
            stream.write_all(reply.as_bytes()).await.unwrap();
            String::from_utf8(seen).unwrap()
        })
    }

    #[test]
    fn every_socket_has_to_be_named() {
        let missing = |absent: &'static str| {
            Sockets::from_lookup(move |key| (key != absent).then(|| "/run/s".to_string()))
        };
        assert!(missing("").is_ok());
        for key in [DOCKER_SOCKET_ENV, VOLUMES_SOCKET_ENV, GATEWAY_SOCKET_ENV] {
            assert!(missing(key).is_err(), "{key}");
        }
        assert!(Sockets::from_lookup(|_| Some("run/s".into())).is_err());
    }

    #[tokio::test]
    async fn a_docker_answer_is_its_status_and_body() {
        let dir = tempfile::tempdir().unwrap();
        let port = sockets(dir.path());
        let asked = serve(
            dir.path().join("docker"),
            "{\"a\":1}",
            "HTTP/1.1 409 Conflict\r\nContent-Length: 15\r\n\r\n{\"message\":\"x\"}",
        );
        assert_eq!(
            port.docker("POST", "/containers/create?name=n", Some(json!({"a": 1})))
                .await,
            Ok((409, json!({ "message": "x" })))
        );
        assert!(asked
            .await
            .unwrap()
            .starts_with("POST /containers/create?name=n HTTP/1.1\r\n"));
        // Nobody listens there any more: not an answer, and not a 404.
        assert!(port.docker("GET", "/info", None).await.is_err());
    }

    #[tokio::test]
    async fn a_desktop_is_reached_only_when_the_gateway_agrees() {
        let dir = tempfile::tempdir().unwrap();
        let port = sockets(dir.path());
        let address = Ipv4Addr::new(10, 213, 0, 3);
        let gateway = dir.path().join("gateway");
        let asked = serve(gateway.clone(), "\n", "{\"ok\":true}\nhello");
        let mut stream = port.connect(address, 8000).await.unwrap();
        let mut said = String::new();
        stream.read_to_string(&mut said).await.unwrap();
        assert_eq!(said, "hello");
        assert_eq!(
            serde_json::from_str::<Value>(&asked.await.unwrap()).unwrap(),
            json!({ "op": "view", "address": "10.213.0.3", "port": 8000 })
        );
        std::fs::remove_file(&gateway).unwrap();
        serve(
            gateway,
            "\n",
            "{\"ok\":false,\"error\":\"desktop_unreachable\"}\n",
        );
        let refused = port.connect(address, 8000).await.err().unwrap();
        assert!(refused.contains("desktop_unreachable"));
        assert!(!port.healthy(address, "t").await);
    }
}
