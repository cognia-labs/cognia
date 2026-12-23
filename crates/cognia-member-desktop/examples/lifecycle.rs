//! One desktop from provision to release over a Host's real sockets, for
//! `scripts/smoke/member-desktop-services.mjs`. Prints one JSON line per step
//! and starts the engine anew before each, as a restarted Host would.
#![allow(clippy::print_stdout)]

#[cfg(unix)]
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    use cognia_host_service::member_desktop::DesktopShape;
    use cognia_member_desktop::{
        engine::{Engine, Request, Timing},
        journal::{DiskOwner, Journal},
        port::{Sockets, SERVER_PORT},
    };
    use serde_json::json;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    let env = |key: &str| std::env::var(key).ok();
    let state = std::path::PathBuf::from(env("STATE_DIR").ok_or("STATE_DIR is required")?);
    let engine = || -> Result<Engine, Box<dyn std::error::Error>> {
        Ok(Engine::new(
            DesktopShape::from_lookup(env)?,
            std::sync::Arc::new(Sockets::from_lookup(env)?),
            Journal::open(&state)?,
            Timing::default(),
        ))
    };
    let request = |allocation: &str| Request {
        allocation: allocation.into(),
        owner: DiskOwner {
            org: "smoke".into(),
            member: "member".into(),
            generation: 1,
        },
        keep_disk: allocation == "first",
    };
    if let Some(count) = env("TOGETHER") {
        // Several members' desktops at once: all are up before one is frozen.
        let names: Vec<String> = (0..count.parse::<u32>()?)
            .map(|n| format!("m{n}"))
            .collect();
        let of = |name: &str| Request {
            owner: DiskOwner {
                org: "smoke".into(),
                member: name.into(),
                generation: 1,
            },
            keep_disk: false,
            ..request(name)
        };
        for name in &names {
            let made = engine()?.provision(&of(name)).await?;
            println!(
                "{}",
                json!({ "step": "up", "name": name, "address": made.address })
            );
        }
        engine()?.freeze(&names[0]).await?;
        for name in &names[1..] {
            let (mut stream, token) = engine()?.connect(name, SERVER_PORT).await?;
            let ask = format!("GET /cognia/health HTTP/1.0\r\nHost: desktop\r\nX-Cognia-Sandbox-Token: {token}\r\n\r\n");
            stream.write_all(ask.as_bytes()).await?;
            let mut answer = String::new();
            stream.read_to_string(&mut answer).await?;
            println!(
                "{}",
                json!({ "step": "beside", "answer": answer.lines().next() })
            );
        }
        for name in &names {
            engine()?.freeze(name).await?;
            let released = engine()?.release(&of(name)).await?;
            println!("{}", json!({ "step": "gone", "receipt": released }));
        }
        return Ok(());
    }
    for allocation in ["first", "second"] {
        let made = engine()?.provision(&request(allocation)).await?;
        println!(
            "{}",
            json!({ "step": "provisioned", "address": made.address, "image": made.image_digest })
        );
        let again = engine()?.provision(&request(allocation)).await?;
        println!("{}", json!({ "step": "repeated", "same": again == made }));
        let (mut stream, token) = engine()?.connect(allocation, SERVER_PORT).await?;
        stream
            .write_all(
                format!(
                    "GET /cognia/health HTTP/1.0\r\nHost: desktop\r\nX-Cognia-Sandbox-Token: {token}\r\n\r\n"
                )
                .as_bytes(),
            )
            .await?;
        let mut answer = String::new();
        stream.read_to_string(&mut answer).await?;
        println!(
            "{}",
            json!({ "step": "connected", "answer": answer.lines().next() })
        );
        drop(stream);
        let frozen = engine()?.freeze(allocation).await?;
        println!(
            "{}",
            json!({ "step": "frozen", "seen": format!("{frozen:?}") })
        );
        let resumed = engine()?.resume(allocation).await?;
        let (mut stream, _) = engine()?.connect(allocation, SERVER_PORT).await?;
        stream
            .write_all(b"GET /cognia/health HTTP/1.0\r\nHost: desktop\r\n\r\n")
            .await?;
        let mut answer = String::new();
        stream.read_to_string(&mut answer).await?;
        println!(
            "{}",
            json!({ "step": "resumed", "seen": format!("{resumed:?}"), "answered": !answer.is_empty() })
        );
        drop(stream);
        engine()?.freeze(allocation).await?;
        let released = engine()?.release(&request(allocation)).await?;
        println!("{}", json!({ "step": "released", "receipt": released }));
    }
    Ok(())
}

#[cfg(not(unix))]
fn main() {}
