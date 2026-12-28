use std::sync::atomic::AtomicUsize;
use std::time::Duration;

use base64::Engine as _;
use cognia_remote_desktop::frames::{NativePoint, NativeUiAction};
use futures_util::{SinkExt as _, StreamExt as _};
use tokio_tungstenite::tungstenite::Message;

use super::super::remote_client::{test_authorize, TestHandshake, TEST_AUTH_TOKEN};
use super::*;

/// The server in the desktop, reached over in-memory streams.
#[derive(Default)]
struct Guest {
    commands: Mutex<Vec<String>>,
    connections: AtomicUsize,
    /// Answers nobody asked for the secret.
    open: AtomicBool,
    /// Drops the connection when this command arrives.
    breaks_on: Mutex<Option<&'static str>>,
}

#[derive(Clone, Default)]
struct Port(Arc<Guest>);

#[async_trait]
impl GuestPort for Port {
    async fn connect(
        &self,
        desktop: &str,
    ) -> std::result::Result<(Box<dyn GuestStream>, String), String> {
        assert_eq!(desktop, "d");
        let guest = self.0.clone();
        guest.connections.fetch_add(1, Ordering::SeqCst);
        let (near, far) = tokio::io::duplex(1 << 20);
        tokio::spawn(async move {
            let accepted = if guest.open.load(Ordering::SeqCst) {
                tokio_tungstenite::accept_async(far).await
            } else {
                tokio_tungstenite::accept_hdr_async(far, TestHandshake(test_authorize)).await
            };
            let Ok(mut socket) = accepted else { return };
            while let Some(Ok(Message::Text(text))) = socket.next().await {
                let request: serde_json::Value = serde_json::from_str(&text).unwrap();
                let command = request["command"].as_str().unwrap().to_string();
                if command != protocol::SCREENSHOT {
                    guest.commands.lock().push(command.clone());
                }
                if *guest.breaks_on.lock() == Some(command.as_str()) {
                    return;
                }
                let answer = json!({ "success": true, "image_data": picture() });
                let answer = Message::Text(answer.to_string().into());
                socket.send(answer).await.unwrap();
            }
        });
        Ok((Box::new(near), TEST_AUTH_TOKEN.into()))
    }
}

fn picture() -> String {
    let mut png = std::io::Cursor::new(Vec::new());
    image::RgbImage::new(20, 10)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    base64::engine::general_purpose::STANDARD.encode(png.into_inner())
}

fn device(id: &str) -> Principal {
    Principal::device(id, Arc::new(|_| true))
}

fn soon() -> Instant {
    Instant::now() + Duration::from_secs(60)
}

fn shown() -> (MemberScreens, Port) {
    let port = Port::default();
    let screens = MemberScreens::new(Arc::new(port.clone()));
    screens.show("d");
    (screens, port)
}

fn owner(screens: &MemberScreens, mode: SessionMode) -> Principal {
    let principal = device("phone");
    screens.grant("d", principal.id(), mode, soon()).unwrap();
    principal
}

fn click(frame: &CapturedFrame, x: i32) -> NativeInput {
    NativeInput {
        point: Some(NativePoint { x, y: 1 }),
        frame_id: frame.frame_id.clone(),
        action: NativeUiAction::Click {
            button: None,
            count: None,
        },
    }
}

async fn code<T>(result: impl std::future::Future<Output = Result<T>>) -> &'static str {
    result.await.err().unwrap().code
}

#[tokio::test]
async fn only_a_granted_device_sees_a_desktop_and_only_while_it_is_shown() {
    let (screens, port) = shown();
    let stranger = device("other");
    assert_eq!(
        code(screens.resolve("d".into(), stranger)).await,
        "remote_desktop_forbidden"
    );
    assert_eq!(port.0.connections.load(Ordering::SeqCst), 0);
    let principal = owner(&screens, SessionMode::View);
    let source = screens.resolve("d".into(), principal.clone()).await.unwrap();
    let frame = source.capture().await.unwrap();
    assert_eq!(frame.image.dimensions(), (20, 10));
    assert!(!frame.human_controlled);
    // One stream saw that the secret is asked for, one is used.
    source.capture().await.unwrap();
    assert_eq!(port.0.connections.load(Ordering::SeqCst), 2);
    // Watching is not controlling.
    let control = screens.acquire_input("d".into(), principal.clone(), false);
    assert_eq!(code(control).await, "remote_desktop_forbidden");

    let live = screens
        .grant("d", principal.id(), SessionMode::View, soon())
        .unwrap();
    screens.hide("d");
    assert!(!live.load(Ordering::SeqCst));
    assert_eq!(code(source.capture()).await, "remote_desktop_forbidden");
    assert_eq!(code(source.authorize()).await, "remote_desktop_forbidden");
    assert!(screens
        .grant("d", principal.id(), SessionMode::View, soon())
        .is_none());
    // Shown again after a pause, it asks for a new grant.
    screens.show("d");
    assert_eq!(
        code(screens.resolve("d".into(), principal)).await,
        "remote_desktop_forbidden"
    );
}

#[tokio::test]
async fn a_grant_ends_and_a_device_can_lose_its_standing() {
    let (screens, _port) = shown();
    let standing = Arc::new(AtomicBool::new(true));
    let kept = standing.clone();
    let principal = Principal::device("phone", Arc::new(move |_| kept.load(Ordering::SeqCst)));
    screens
        .grant("d", principal.id(), SessionMode::Control, Instant::now())
        .unwrap();
    let late = screens.resolve("d".into(), principal.clone());
    assert_eq!(code(late).await, "remote_desktop_forbidden");
    screens
        .grant("d", principal.id(), SessionMode::Control, soon())
        .unwrap();
    // A second window that only watches does not end control in the first.
    screens
        .grant("d", principal.id(), SessionMode::View, soon())
        .unwrap();
    let hand = screens
        .acquire_input("d".into(), principal, false)
        .await
        .unwrap();
    hand.renew().await.unwrap();
    standing.store(false, Ordering::SeqCst);
    assert_eq!(code(hand.renew()).await, "remote_desktop_forbidden");
}

#[tokio::test]
async fn input_needs_the_lease_and_a_fresh_frame_and_counts_as_use() {
    let (screens, port) = shown();
    let principal = owner(&screens, SessionMode::Control);
    let source = screens.resolve("d".into(), principal.clone()).await.unwrap();
    let before = source.capture().await.unwrap();
    let hand = screens
        .acquire_input("d".into(), principal.clone(), false)
        .await
        .unwrap();
    let second = screens.acquire_input("d".into(), principal.clone(), false);
    assert_eq!(code(second).await, "remote_desktop_control_busy");
    let frame = source.capture().await.unwrap();
    assert!(frame.human_controlled);
    assert_eq!(frame.fence, hand.fence());

    // From before control, and outside the picture: refused, nothing sent.
    for (input, refusal) in [
        (click(&before, 1), "remote_desktop_input_stale_frame"),
        (click(&frame, 20), "remote_desktop_input_invalid"),
    ] {
        let error = hand.input(input).await.unwrap_err();
        assert_eq!((error.error.code, error.fatal), (refusal, false));
    }
    assert!(port.0.commands.lock().is_empty());

    let used = screens.last_used_ms("d").unwrap();
    tokio::time::sleep(Duration::from_millis(5)).await;
    source.capture().await.unwrap();
    assert_eq!(screens.last_used_ms("d"), Some(used), "watching is not use");
    hand.input(click(&frame, 1)).await.unwrap();
    assert!(screens.last_used_ms("d").unwrap() > used);
    assert_eq!(*port.0.commands.lock(), ["left_click"]);
    let again = hand.input(click(&frame, 1)).await.unwrap_err();
    assert_eq!(again.error.code, "remote_desktop_input_stale_frame");

    hand.release().await.unwrap();
    let frame = source.capture().await.unwrap();
    let late = hand.input(click(&frame, 1)).await.unwrap_err();
    assert_eq!(late.error.code, "remote_desktop_control_expired");
    assert!(late.fatal);
    screens
        .acquire_input("d".into(), principal, false)
        .await
        .unwrap();
}

#[tokio::test]
async fn a_click_waits_for_a_new_look_once_the_stream_saw_its_target_change() {
    use super::super::desktop_session::testing::{drawn_guest, screen};
    let (screens, _port) = shown();
    let principal = owner(&screens, SessionMode::Control);
    let source = screens
        .resolve("d".into(), principal.clone())
        .await
        .unwrap();
    let hand = screens
        .acquire_input("d".into(), principal, false)
        .await
        .unwrap();
    // A clock moves in the second picture, a dialog covers the target in the third.
    let (client, guest) = drawn_guest(|shot| {
        let shapes = [((90, 0, 30, 8), [0; 3]), ((0, 0, 60, 60), [0, 0, 90])];
        screen(120, 80, &shapes[..shot])
    });
    screens.find("d").unwrap().state.lock().await.client = Some(client);
    let first = source.capture().await.unwrap();
    source.capture().await.unwrap();
    // Nothing is held during the third screenshot.
    let shutter = guest.shutter.lock().await;
    let last = tokio::spawn(source.capture());
    guest.asked_for(3).await;
    tokio::time::timeout(Duration::from_secs(1), hand.renew())
        .await
        .expect("a renewal queued behind a screenshot")
        .unwrap();
    drop(shutter);
    let last = last.await.unwrap().unwrap();
    let error = hand.input(click(&first, 10)).await.unwrap_err();
    assert_eq!(
        (error.error.code, error.fatal),
        ("remote_desktop_input_stale_frame", false)
    );
    assert!(guest.sent().is_empty());
    hand.input(click(&last, 10)).await.unwrap();
    assert_eq!(guest.sent(), ["left_click"]);
    assert_eq!(guest.shots(), 3, "an input takes no screenshot of its own");
}

#[tokio::test]
async fn what_a_broken_input_left_pressed_is_released_first() {
    let (screens, port) = shown();
    let principal = owner(&screens, SessionMode::Control);
    let source = screens.resolve("d".into(), principal.clone()).await.unwrap();
    let hand = screens
        .acquire_input("d".into(), principal, false)
        .await
        .unwrap();
    *port.0.breaks_on.lock() = Some("left_click");
    let frame = source.capture().await.unwrap();
    assert!(hand.input(click(&frame, 1)).await.unwrap_err().fatal);
    *port.0.breaks_on.lock() = None;
    let frame = source.capture().await.unwrap();
    hand.input(click(&frame, 1)).await.unwrap();
    let commands = port.0.commands.lock();
    assert_eq!(commands[0], "left_click");
    assert_eq!(commands.iter().filter(|c| *c == "mouse_up").count(), 3);
    assert_eq!(commands.iter().filter(|c| *c == "key_up").count(), 4);
    assert_eq!(commands.last().unwrap(), "left_click");
}

#[tokio::test]
async fn a_desktop_that_does_not_ask_for_its_secret_is_not_used() {
    let (screens, port) = shown();
    port.0.open.store(true, Ordering::SeqCst);
    let principal = owner(&screens, SessionMode::View);
    let source = screens.resolve("d".into(), principal).await.unwrap();
    assert_eq!(
        code(source.capture()).await,
        "remote_desktop_native_unavailable"
    );
}
