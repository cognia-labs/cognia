//! Keyboard and mouse input through `SendInput`, one event at a time. What may
//! be sent, and when, is decided in `shared::pointer` and `shared::keyboard`.

use std::time::Duration;

use windows::Win32::Foundation::POINT;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, MOUSE_EVENT_FLAGS,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN,
};

use crate::automation::backend::NativeDelivery;
use crate::automation::input_monitor::OWN_INPUT;
use crate::automation::platform::shared::keyboard;
use crate::automation::platform::shared::pointer::{windows_wheel_delta, PointerDevice};
use crate::automation::types::*;

/// Applications drop synthetic characters that arrive faster than they read them.
const CHARACTER_INTERVAL: Duration = Duration::from_millis(5);

/// Read the current cursor position via `GetCursorPos`. Read-only — no
/// gating side effects.
pub fn cursor_position() -> Result<Point> {
    let mut p = POINT { x: 0, y: 0 };
    unsafe {
        GetCursorPos(&mut p).map_err(|e| AutomationError::BackendError {
            message: format!("GetCursorPos failed: {e}"),
        })?;
    }
    Ok(Point { x: p.x, y: p.y })
}

/// Characters are sent as Unicode, not as keys, so neither the keyboard layout
/// nor an input method editor can turn them into something else.
pub fn type_text(text: &str, guard: impl FnMut() -> Result<()>) -> NativeDelivery {
    keyboard::type_text(
        &text.replace("\r\n", "\n"),
        CHARACTER_INTERVAL,
        guard,
        send_character,
        std::thread::sleep,
    )
}

fn send_character(character: char) -> Result<()> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{VK_RETURN, VK_TAB};
    let mut units = [0; 2];
    let keys: Vec<_> = match character {
        '\n' | '\r' => vec![GuardedKey::Virtual(VK_RETURN)],
        '\t' => vec![GuardedKey::Virtual(VK_TAB)],
        _ => character
            .encode_utf16(&mut units)
            .iter()
            .copied()
            .map(GuardedKey::Unicode)
            .collect(),
    };
    let events: Vec<_> = keys
        .into_iter()
        .flat_map(|key| [key_event(key, true), key_event(key, false)])
        .collect();
    send_inputs(&events)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum GuardedKey {
    Virtual(windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY),
    Unicode(u16),
}

pub fn press_chord(chord: &KeyChord, guard: impl FnMut() -> Result<()>) -> NativeDelivery {
    use crate::automation::platform::shared::keymap::{parse_chord, KeyToken, Modifier, NamedKey};
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    let tokens = parse_chord(&chord.0).map_err(|error| AutomationError::BackendError {
        message: error.to_string(),
    })?;
    let mut keys = Vec::new();
    for token in &tokens {
        let virtual_key = match token {
            KeyToken::Modifier(modifier) => Some(match modifier {
                Modifier::Shift => VK_SHIFT,
                Modifier::Control => VK_CONTROL,
                Modifier::Alt => VK_MENU,
                Modifier::Meta => VK_LWIN,
            }),
            KeyToken::Named(named) => Some(match named {
                NamedKey::Enter => VK_RETURN,
                NamedKey::Tab => VK_TAB,
                NamedKey::Escape => VK_ESCAPE,
                NamedKey::Backspace => VK_BACK,
                NamedKey::Delete => VK_DELETE,
                NamedKey::Space => VK_SPACE,
                NamedKey::Home => VK_HOME,
                NamedKey::End => VK_END,
                NamedKey::PageUp => VK_PRIOR,
                NamedKey::PageDown => VK_NEXT,
                NamedKey::ArrowUp => VK_UP,
                NamedKey::ArrowDown => VK_DOWN,
                NamedKey::ArrowLeft => VK_LEFT,
                NamedKey::ArrowRight => VK_RIGHT,
                NamedKey::F(number) => VIRTUAL_KEY(VK_F1.0 + u16::from(*number) - 1),
            }),
            KeyToken::Char(character) => {
                if tokens
                    .iter()
                    .any(|token| matches!(token, KeyToken::Modifier(_)))
                {
                    let unit = u16::try_from(u32::from(*character)).map_err(|error| {
                        AutomationError::BackendError {
                            message: error.to_string(),
                        }
                    })?;
                    let mapped = unsafe { VkKeyScanW(unit) };
                    if mapped == -1 {
                        return Err(AutomationError::UnsupportedPlatform.into());
                    }
                    for (flag, modifier) in [(1, VK_SHIFT), (2, VK_CONTROL), (4, VK_MENU)] {
                        let key = GuardedKey::Virtual(modifier);
                        if (mapped as u16 >> 8) & flag != 0 && !keys.contains(&key) {
                            keys.push(key);
                        }
                    }
                    Some(VIRTUAL_KEY(mapped as u16 & 0xff))
                } else {
                    let mut buffer = [0; 2];
                    keys.extend(
                        character
                            .encode_utf16(&mut buffer)
                            .iter()
                            .copied()
                            .map(GuardedKey::Unicode),
                    );
                    None
                }
            }
        };
        if let Some(key) = virtual_key {
            keys.push(GuardedKey::Virtual(key));
        }
    }
    keyboard::press_chord(
        &mut (),
        &keys,
        guard,
        |_, key| send_inputs(&[key_event(*key, true)]),
        |_, key| send_inputs(&[key_event(*key, false)]),
    )
}

fn key_event(key: GuardedKey, down: bool) -> INPUT {
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    let (virtual_key, scan, mut flags) = match key {
        GuardedKey::Virtual(key) => (key, 0, KEYBD_EVENT_FLAGS(0)),
        GuardedKey::Unicode(unit) => (VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE),
    };
    if !down {
        flags |= KEYEVENTF_KEYUP;
    }
    if matches!(key, GuardedKey::Virtual(key) if [VK_HOME, VK_END, VK_PRIOR, VK_NEXT, VK_LEFT, VK_RIGHT, VK_UP, VK_DOWN, VK_DELETE, VK_LWIN].contains(&key))
    {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: virtual_key,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: OWN_INPUT,
            },
        },
    }
}

pub struct SystemPointer;

impl PointerDevice for SystemPointer {
    fn position(&mut self) -> Result<Point> {
        cursor_position()
    }
    fn move_to(&mut self, point: Point) -> Result<()> {
        move_to(point.x, point.y)
    }
    fn button(&mut self, selected: MouseButton, transition: ButtonTransition) -> Result<()> {
        button(selected, transition)
    }
    fn wheel(&mut self, delta: i32, horizontal: bool) -> Result<()> {
        send_wheel(windows_wheel_delta(delta, horizontal), horizontal)
    }
}

fn move_to(x: i32, y: i32) -> Result<()> {
    let (mx, my) = to_absolute_coords(x, y);
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: mx,
                dy: my,
                mouseData: 0,
                dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                time: 0,
                dwExtraInfo: OWN_INPUT,
            },
        },
    };
    send_inputs(&[input])
}

fn button(button: MouseButton, transition: ButtonTransition) -> Result<()> {
    let flag = match (button, transition) {
        (MouseButton::Left, ButtonTransition::Down) => MOUSEEVENTF_LEFTDOWN,
        (MouseButton::Left, ButtonTransition::Up) => MOUSEEVENTF_LEFTUP,
        (MouseButton::Right, ButtonTransition::Down) => MOUSEEVENTF_RIGHTDOWN,
        (MouseButton::Right, ButtonTransition::Up) => MOUSEEVENTF_RIGHTUP,
        (MouseButton::Middle, ButtonTransition::Down) => MOUSEEVENTF_MIDDLEDOWN,
        (MouseButton::Middle, ButtonTransition::Up) => MOUSEEVENTF_MIDDLEUP,
    };
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: flag,
                time: 0,
                dwExtraInfo: OWN_INPUT,
            },
        },
    };
    send_inputs(&[input])
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers.
// ─────────────────────────────────────────────────────────────────────────────

fn send_wheel(delta: i32, horizontal: bool) -> Result<()> {
    let flag: MOUSE_EVENT_FLAGS = if horizontal {
        MOUSEEVENTF_HWHEEL
    } else {
        MOUSEEVENTF_WHEEL
    };
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                // Wheel mouseData is in WHEEL_DELTA units (120 per notch),
                // cast through u32 to preserve the sign bit pattern.
                mouseData: delta as u32,
                dwFlags: flag,
                time: 0,
                dwExtraInfo: OWN_INPUT,
            },
        },
    };
    send_inputs(&[input])
}

fn send_inputs(inputs: &[INPUT]) -> Result<()> {
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        let err = unsafe { windows::Win32::Foundation::GetLastError() };
        return Err(AutomationError::BackendError {
            message: format!("SendInput failed: {err:?}"),
        });
    }
    Ok(())
}

/// Convert pixel (x, y) into the 0..65535 normalized coordinates that
/// `MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK` expects.
fn to_absolute_coords(x: i32, y: i32) -> (i32, i32) {
    let origin_x = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let origin_y = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let width = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) };
    let height = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) };
    to_absolute_coords_in_rect(x, y, origin_x, origin_y, width, height)
}

fn to_absolute_coords_in_rect(
    x: i32,
    y: i32,
    origin_x: i32,
    origin_y: i32,
    width: i32,
    height: i32,
) -> (i32, i32) {
    let max_x = i64::from(width.saturating_sub(1).max(0));
    let max_y = i64::from(height.saturating_sub(1).max(0));
    let denom_x = max_x.max(1);
    let denom_y = max_y.max(1);
    let rel_x = i64::from(x)
        .saturating_sub(i64::from(origin_x))
        .clamp(0, max_x);
    let rel_y = i64::from(y)
        .saturating_sub(i64::from(origin_y))
        .clamp(0, max_y);
    let nx = rel_x * 65535 / denom_x;
    let ny = rel_y * 65535 / denom_y;
    (nx as i32, ny as i32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn to_absolute_coords_in_rect_origin_is_zero() {
        let (nx, ny) = to_absolute_coords_in_rect(0, 0, 0, 0, 1920, 1080);
        assert_eq!(nx, 0);
        assert_eq!(ny, 0);
    }

    #[test]
    fn to_absolute_coords_in_rect_handles_negative_virtual_origin() {
        let (nx, ny) = to_absolute_coords_in_rect(-1920, 0, -1920, 0, 3840, 1080);
        assert_eq!(nx, 0);
        assert_eq!(ny, 0);

        let (right, bottom) = to_absolute_coords_in_rect(1919, 1079, -1920, 0, 3840, 1080);
        assert_eq!(right, 65535);
        assert_eq!(bottom, 65535);
    }

    #[test]
    fn to_absolute_coords_in_rect_clamps_outside_desktop() {
        let (nx, ny) = to_absolute_coords_in_rect(-20, 1200, 0, 0, 1920, 1080);
        assert_eq!(nx, 0);
        assert_eq!(ny, 65535);
    }
}
