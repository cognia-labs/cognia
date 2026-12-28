//! Whether a key run may be transcribed, and how.
//!
//! The rule is one sentence: **anything we are not certain is a plain field is
//! treated as secure.** `Unknown` and `Secure` are the same decision at every
//! call site, and the classification is a union over the whole run rather than a
//! sample at its start — focus can move mid-run, and the conservative reading is
//! the only safe one.
//!
//! A [`TextCapture::Sensitive`] run carries nothing: not the characters, not the
//! length, not the shape. Length alone is enough to narrow a password, so the
//! placeholder is deliberately information-free.
//!
//! Classification ([`classify_run`]) is pure and exhaustively tested; the
//! platform focus query ([`PlatformSecureProbe`]) is the only impure part.

use super::journal::{SubmitKey, TextCapture};
use crate::automation::input_monitor::InputModifiers;

/// Fail-closed tri-state. `Unknown` is not "probably fine" — it is "we could not
/// ask", and it is handled identically to `Secure`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecureState {
    Plain,
    Secure,
    Unknown,
}

impl SecureState {
    /// The only predicate call sites should use. Named for what it decides
    /// rather than for the variant, so `Unknown` cannot be forgotten.
    pub fn blocks_transcription(self) -> bool {
        !matches!(self, SecureState::Plain)
    }
}

pub trait SecureFieldProbe: Send + Sync {
    fn probe(&self) -> SecureState;
}

/// Test double + the fallback on platforms with no probe.
pub struct FixedSecureProbe(pub SecureState);

impl SecureFieldProbe for FixedSecureProbe {
    fn probe(&self) -> SecureState {
        self.0
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Classification (pure)
// ─────────────────────────────────────────────────────────────────────────────

const VK_BACK: u32 = 0x08;
const VK_TAB: u32 = 0x09;
const VK_RETURN: u32 = 0x0D;
const VK_SHIFT: u32 = 0x10;
const VK_CONTROL: u32 = 0x11;
const VK_MENU: u32 = 0x12;
const VK_ESCAPE: u32 = 0x1B;
const VK_SPACE: u32 = 0x20;
const VK_PRIOR: u32 = 0x21;
const VK_NEXT: u32 = 0x22;
const VK_END: u32 = 0x23;
const VK_HOME: u32 = 0x24;
const VK_LEFT: u32 = 0x25;
const VK_UP: u32 = 0x26;
const VK_RIGHT: u32 = 0x27;
const VK_DOWN: u32 = 0x28;
const VK_DELETE: u32 = 0x2E;
const VK_LWIN: u32 = 0x5B;
const VK_RWIN: u32 = 0x5C;
const VK_LSHIFT: u32 = 0xA0;
const VK_RSHIFT: u32 = 0xA1;
const VK_LCONTROL: u32 = 0xA2;
const VK_RCONTROL: u32 = 0xA3;
const VK_LMENU: u32 = 0xA4;
const VK_RMENU: u32 = 0xA5;

/// Canonical modifier name, or `None` for a non-modifier key.
fn modifier_name(vk: u32) -> Option<&'static str> {
    match vk {
        VK_SHIFT | VK_LSHIFT | VK_RSHIFT => Some("shift"),
        VK_CONTROL | VK_LCONTROL | VK_RCONTROL => Some("ctrl"),
        VK_MENU | VK_LMENU | VK_RMENU => Some("alt"),
        VK_LWIN | VK_RWIN => Some("meta"),
        _ => None,
    }
}

/// macOS types a character with Option (`⌥e`); elsewhere Alt is a command and
/// AltGr, which does type, arrives as Ctrl+Alt.
const ALT_COMPOSES: bool = cfg!(target_os = "macos");

/// Whether the held modifiers make a press a *command* rather than typed text.
///
/// Shift alone never does: it is how a capital letter is produced. Ctrl/Alt/Meta
/// do — `ctrl+c` is a copy, not the letter c — except where the layout uses them
/// to type a character.
fn modifiers_command(held: InputModifiers, printable: bool, alt_composes: bool) -> bool {
    if held.meta {
        return true;
    }
    match (held.ctrl, held.alt) {
        (false, false) => false,
        (true, false) => true,
        (true, true) => alt_composes || !printable,
        (false, true) => !(alt_composes && printable),
    }
}

/// One key press as the recorder sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyPress {
    pub vk: u32,
    /// Layout-decoded character, when the hook could produce one. `None` falls
    /// back to a structural description rather than to a guess.
    pub text: Option<char>,
    /// Held at the moment of the press.
    pub modifiers: InputModifiers,
    /// Focus classification sampled when the press arrived.
    pub secure: SecureState,
}

impl KeyPress {
    /// The key is itself a modifier. Windows reports those as presses of their
    /// own; macOS does not.
    pub fn is_modifier_key(&self) -> bool {
        modifier_name(self.vk).is_some()
    }

    /// The character this press types, if it types one.
    pub fn typed_char(&self) -> Option<char> {
        let c = self.text.filter(|c| !c.is_control())?;
        (!self.is_modifier_key() && !modifiers_command(self.modifiers, true, ALT_COMPOSES))
            .then_some(c)
    }

    /// Plain Backspace. macOS has no virtual key for it, only the character.
    pub fn is_backspace(&self) -> bool {
        (self.vk == VK_BACK || self.text == Some('\u{8}'))
            && !modifiers_command(self.modifiers, false, ALT_COMPOSES)
    }

    /// Plain Enter or Tab: they usually mean "submit" or "next field".
    pub fn submit_key(&self) -> Option<SubmitKey> {
        if self.modifiers != InputModifiers::default() {
            return None;
        }
        match self.vk {
            VK_RETURN => Some(SubmitKey::Enter),
            VK_TAB => Some(SubmitKey::Tab),
            _ => None,
        }
    }

    /// Alt or the Windows key on its own opens a menu. A lone Shift or Ctrl does
    /// nothing worth a step.
    pub fn acts_alone(&self) -> bool {
        matches!(modifier_name(self.vk), Some("alt") | Some("meta"))
    }

    pub fn same_chord(&self, other: &Self) -> bool {
        self.vk == other.vk && self.text == other.text && self.modifiers == other.modifiers
    }

    fn describe(&self) -> String {
        if let Some(name) = modifier_name(self.vk) {
            return name.to_string();
        }
        let held = self.modifiers;
        // Canonical order so the same shortcut always renders the same way.
        let mut parts: Vec<String> = [
            (held.ctrl, "ctrl"),
            (held.alt, "alt"),
            (held.shift, "shift"),
            (held.meta, "meta"),
        ]
        .into_iter()
        .filter(|(on, _)| *on)
        .map(|(_, name)| name.to_string())
        .collect();
        parts.push(describe_key(self.vk, self.text));
        parts.join("+")
    }
}

/// Structural name for a non-printable key. `None` means "no better name than
/// the raw code", which is rendered as `key<0x..>` rather than dropped — a
/// silently missing key would make the chord a lie.
fn key_name(vk: u32) -> Option<&'static str> {
    match vk {
        VK_BACK => Some("backspace"),
        VK_TAB => Some("tab"),
        VK_RETURN => Some("enter"),
        VK_ESCAPE => Some("esc"),
        VK_SPACE => Some("space"),
        VK_PRIOR => Some("pageup"),
        VK_NEXT => Some("pagedown"),
        VK_END => Some("end"),
        VK_HOME => Some("home"),
        VK_LEFT => Some("left"),
        VK_UP => Some("up"),
        VK_RIGHT => Some("right"),
        VK_DOWN => Some("down"),
        VK_DELETE => Some("delete"),
        0x70..=0x87 => Some("function-key"),
        _ => None,
    }
}

fn describe_key(vk: u32, decoded: Option<char>) -> String {
    if let Some(name) = key_name(vk) {
        return name.to_string();
    }
    match decoded {
        // macOS maps neither delete key to a virtual key code.
        Some('\u{8}') => "backspace".into(),
        Some('\u{7f}') => "delete".into(),
        Some(c) if !c.is_control() => c.to_lowercase().to_string(),
        _ => match char::from_u32(vk) {
            // The classic VK range doubles as ASCII for letters and digits.
            Some(c) if c.is_ascii_alphanumeric() => c.to_ascii_lowercase().to_string(),
            _ => format!("key<0x{vk:02X}>"),
        },
    }
}

/// Render a non-transcribable run structurally: one chord per press, with
/// repeats collapsed (`backspace ×3`) so a long hold is not a wall of text.
fn describe_run(presses: &[KeyPress]) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut run: Option<(String, usize)> = None;
    for key in presses.iter().map(KeyPress::describe) {
        match run.take() {
            Some((name, count)) if name == key => run = Some((name, count + 1)),
            Some((name, count)) => {
                out.push(collapse(name, count));
                run = Some((key, 1));
            }
            None => run = Some((key, 1)),
        }
    }
    if let Some((name, count)) = run {
        out.push(collapse(name, count));
    }
    out.join(" ")
}

fn collapse(name: String, count: usize) -> String {
    if count > 1 {
        format!("{name} \u{00d7}{count}")
    } else {
        name
    }
}

/// Classify one coalesced key run.
pub fn classify_run(presses: &[KeyPress]) -> TextCapture {
    // Enter or Tab says nothing about a secret, and leaving a password field is
    // a step the reader needs.
    let only_submits = presses.iter().all(|p| p.submit_key().is_some());
    if !only_submits && presses.iter().any(|p| p.secure.blocks_transcription()) {
        // The characters are dropped here without ever being formatted.
        return TextCapture::Sensitive;
    }
    match typed_text(presses) {
        Some(value) if !value.trim().is_empty() => TextCapture::Text { value },
        _ => TextCapture::Keys {
            chord: describe_run(presses),
        },
    }
}

/// The text a run leaves behind, corrections applied. `None` when any press is
/// not typing: half a transcription would be worse than a description.
fn typed_text(presses: &[KeyPress]) -> Option<String> {
    let mut value = String::new();
    for press in presses {
        if press.is_modifier_key() {
            continue;
        }
        if press.is_backspace() {
            value.pop();
        } else {
            value.push(press.typed_char()?);
        }
    }
    Some(value)
}

// ─────────────────────────────────────────────────────────────────────────────
// Platform probe
// ─────────────────────────────────────────────────────────────────────────────

/// The real focus probe. Every platform arm returns `Unknown` when it cannot
/// answer, which the classifier reads as `Secure`.
pub struct PlatformSecureProbe;

impl SecureFieldProbe for PlatformSecureProbe {
    fn probe(&self) -> SecureState {
        platform::probe()
    }
}

/// One element's reply to "are you a password field?".
///
/// `Unanswered` is the variant that matters: an accessibility API that errors
/// has told us nothing, and reading that as "no" is how a password gets
/// transcribed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PasswordAnswer {
    Yes,
    No,
    Unanswered,
}

/// How a bounded ancestor walk stopped once every element it reached replied.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WalkEnd {
    /// The walk reached the top of the accessibility tree — the chain is
    /// complete, so "no password anywhere in it" is a real answer.
    ReachedRoot,
    /// The walk ran out of its step budget with every element replying. The
    /// remaining ancestors are container chrome, not the field itself.
    BoundExhausted,
    /// The walk stopped before the root because a parent link could not be
    /// followed. The ancestor carrying the password flag may be exactly the one
    /// we failed to reach.
    LinkBroken,
}

/// Fold an ancestor walk into a decision.
///
/// Pure so the fail-closed rule is pinned by tests rather than by a Windows
/// box: the only paths to [`SecureState::Plain`] are a fully-answered chain
/// that reached the root and a fully-answered chain that exhausted its budget.
/// Every other shape is [`SecureState::Unknown`], which
/// [`SecureState::blocks_transcription`] treats exactly like `Secure`.
pub fn resolve_ancestor_walk(answers: &[PasswordAnswer], end: WalkEnd) -> SecureState {
    for answer in answers {
        match answer {
            PasswordAnswer::Yes => return SecureState::Secure,
            PasswordAnswer::Unanswered => return SecureState::Unknown,
            PasswordAnswer::No => {}
        }
    }
    match end {
        WalkEnd::ReachedRoot | WalkEnd::BoundExhausted => SecureState::Plain,
        WalkEnd::LinkBroken => SecureState::Unknown,
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::SecureState;
    use crate::automation::platform::shared::credential_window;

    pub(super) fn probe() -> SecureState {
        if credential_window::is_credential_window_focused() {
            return SecureState::Secure;
        }
        // `focused_window_credential_signals` returns None when the AX focus
        // query itself failed — which is exactly the "we could not ask" case.
        match crate::automation::platform::ax::focused_window_credential_signals() {
            Some((_, _, true)) => SecureState::Secure,
            Some((_, _, false)) => SecureState::Plain,
            None => SecureState::Unknown,
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::{resolve_ancestor_walk, PasswordAnswer, SecureState, WalkEnd};
    use crate::automation::platform::shared::credential_window;

    const MAX_ANCESTORS: usize = 8;

    thread_local! {
        /// One UIA client per calling thread. `UIAutomation::new()` performs the
        /// MTA `CoInitializeEx`, and the tokio worker a probe runs on can change
        /// between calls, so per-thread is both correct and cheap after the
        /// first hit.
        static UIA: Option<uiautomation::UIAutomation> = uiautomation::UIAutomation::new().ok();
    }

    pub(super) fn probe() -> SecureState {
        if credential_window::is_credential_window_focused() {
            return SecureState::Secure;
        }
        UIA.with(|uia| {
            let Some(uia) = uia.as_ref() else {
                return SecureState::Unknown;
            };
            let Ok(focused) = uia.get_focused_element() else {
                return SecureState::Unknown;
            };
            let Ok(walker) = uia.get_control_view_walker() else {
                return SecureState::Unknown;
            };
            // The root is looked up once so a broken parent link can be told
            // apart from the legitimate end of the chain. If UIA cannot even
            // name its root we never claim `ReachedRoot`, so the walk falls
            // through to `LinkBroken` — conservative, which is the point.
            let root = uia.get_root_element().ok();

            // Password state often lives on an ancestor of the focused leaf
            // (a composed text control), so walk up a bounded distance — the
            // same bound `uia::text_selection` already uses.
            let mut answers = Vec::with_capacity(MAX_ANCESTORS + 1);
            let mut end = WalkEnd::BoundExhausted;
            let mut element = focused;
            for _ in 0..=MAX_ANCESTORS {
                answers.push(match element.is_password() {
                    Ok(true) => PasswordAnswer::Yes,
                    Ok(false) => PasswordAnswer::No,
                    Err(_) => PasswordAnswer::Unanswered,
                });
                let at_root = root
                    .as_ref()
                    .and_then(|root| uia.compare_elements(&element, root).ok())
                    .unwrap_or(false);
                if at_root {
                    end = WalkEnd::ReachedRoot;
                    break;
                }
                match walker.get_parent(&element) {
                    Ok(parent) => element = parent,
                    Err(_) => {
                        end = WalkEnd::LinkBroken;
                        break;
                    }
                }
            }
            resolve_ancestor_walk(&answers, end)
        })
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use super::SecureState;

    /// Recording is blocked on these platforms anyway; failing closed here means
    /// a future port cannot silently start transcribing before it has a probe.
    pub(super) fn probe() -> SecureState {
        SecureState::Unknown
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: InputModifiers = InputModifiers {
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
    };
    const CTRL: InputModifiers = InputModifiers { ctrl: true, ..NONE };
    const ALT: InputModifiers = InputModifiers { alt: true, ..NONE };
    const META: InputModifiers = InputModifiers { meta: true, ..NONE };
    const SHIFT: InputModifiers = InputModifiers {
        shift: true,
        ..NONE
    };

    fn press(vk: u32, text: Option<char>, modifiers: InputModifiers) -> KeyPress {
        KeyPress {
            vk,
            text,
            modifiers,
            secure: SecureState::Plain,
        }
    }

    fn typed(text: &str) -> Vec<KeyPress> {
        text.chars()
            .map(|c| press(c.to_ascii_uppercase() as u32, Some(c), NONE))
            .collect()
    }

    fn with_state(mut presses: Vec<KeyPress>, at: usize, secure: SecureState) -> Vec<KeyPress> {
        presses[at].secure = secure;
        presses
    }

    fn text(value: &str) -> TextCapture {
        TextCapture::Text {
            value: value.into(),
        }
    }

    fn keys(chord: &str) -> TextCapture {
        TextCapture::Keys {
            chord: chord.into(),
        }
    }

    #[test]
    fn printable_run_becomes_text() {
        assert_eq!(classify_run(&typed("hi")), text("hi"));
    }

    #[test]
    fn layout_decoded_unicode_survives() {
        // A German layout produces 'ü' from a key whose VK says something else.
        assert_eq!(classify_run(&[press(0xBA, Some('ü'), NONE)]), text("ü"));
    }

    #[test]
    fn shift_is_transparent_inside_a_printable_run() {
        assert_eq!(
            classify_run(&[press(VK_SHIFT, None, NONE), press(0x41, Some('A'), SHIFT)]),
            text("A"),
            "a modifier held to produce a capital must not demote the run"
        );
    }

    #[test]
    fn backspace_corrects_the_text_instead_of_demoting_it() {
        let mut run = typed("invoicd");
        run.push(press(VK_BACK, Some('\u{8}'), NONE));
        run.extend(typed("e"));
        assert_eq!(classify_run(&run), text("invoice"));

        // macOS reports the character with no virtual key.
        let mut run = typed("ab");
        run.push(press(0, Some('\u{8}'), NONE));
        assert_eq!(classify_run(&run), text("a"));
    }

    #[test]
    fn any_secure_sample_poisons_the_whole_run() {
        // Focus moved into a password field partway through.
        let run = with_state(typed("hij"), 1, SecureState::Secure);
        assert_eq!(classify_run(&run), TextCapture::Sensitive);
    }

    #[test]
    fn a_secret_that_was_corrected_away_is_still_secret() {
        let mut run = with_state(typed("x"), 0, SecureState::Secure);
        run.push(press(VK_BACK, None, NONE));
        run.extend(typed("ok"));
        assert_eq!(classify_run(&run), TextCapture::Sensitive);
    }

    #[test]
    fn unknown_state_is_treated_as_secure() {
        let run = with_state(typed("h"), 0, SecureState::Unknown);
        assert_eq!(
            classify_run(&run),
            TextCapture::Sensitive,
            "a focus query we could not answer must fail closed"
        );
    }

    #[test]
    fn sensitive_capture_carries_no_length() {
        let secure = |n: usize| -> Vec<KeyPress> {
            typed(&"a".repeat(n))
                .into_iter()
                .map(|p| KeyPress {
                    secure: SecureState::Secure,
                    ..p
                })
                .collect()
        };
        let short = classify_run(&secure(1));
        let long = classify_run(&secure(40));
        assert_eq!(
            short, long,
            "a 1-key and a 40-key secure run are indistinguishable"
        );
        assert_eq!(short, TextCapture::Sensitive);

        let json = serde_json::to_string(&short).unwrap();
        assert!(!json.contains('a'), "no character may survive: {json}");
    }

    #[test]
    fn non_printable_run_becomes_keys_not_text() {
        let back = press(VK_BACK, None, NONE);
        assert_eq!(
            classify_run(&[back, back, back]),
            keys("backspace \u{00d7}3")
        );
    }

    #[test]
    fn held_modifiers_render_as_a_chord() {
        // macOS sends one press with the modifier attached and no press for the
        // modifier itself.
        assert_eq!(
            classify_run(&[press(0x43, Some('c'), META)]),
            keys("meta+c")
        );
        assert_eq!(
            classify_run(&[press(0x43, Some('c'), CTRL)]),
            keys("ctrl+c")
        );
    }

    #[test]
    fn a_repeated_shortcut_keeps_its_count() {
        let undo = press(0x5A, Some('z'), CTRL);
        assert_eq!(classify_run(&[undo, undo]), keys("ctrl+z \u{00d7}2"));
    }

    #[test]
    fn chord_modifiers_are_canonically_ordered() {
        let held = InputModifiers {
            shift: true,
            ctrl: true,
            alt: true,
            meta: true,
        };
        assert_eq!(
            classify_run(&[press(0x53, None, held)]),
            keys("ctrl+alt+shift+meta+s")
        );
    }

    #[test]
    fn a_modifier_pressed_alone_names_itself() {
        assert_eq!(classify_run(&[press(VK_LWIN, None, META)]), keys("meta"));
    }

    #[test]
    fn alt_types_a_character_only_where_the_platform_composes_with_it() {
        // macOS: Option+e types; Ctrl+Option never does.
        assert!(!modifiers_command(ALT, true, true));
        assert!(modifiers_command(ALT, false, true));
        let alt_gr = InputModifiers {
            ctrl: true,
            alt: true,
            ..NONE
        };
        assert!(modifiers_command(alt_gr, true, true));
        // Windows: Alt+f opens a menu; AltGr arrives as Ctrl+Alt and types.
        assert!(modifiers_command(ALT, true, false));
        assert!(!modifiers_command(alt_gr, true, false));
        assert!(modifiers_command(alt_gr, false, false));
    }

    #[test]
    fn arrow_navigation_reads_as_named_keys() {
        let down = press(VK_DOWN, None, NONE);
        assert_eq!(
            classify_run(&[down, down, press(VK_RIGHT, None, NONE)]),
            keys("down \u{00d7}2 right")
        );
    }

    #[test]
    fn unnamed_key_is_reported_not_dropped() {
        assert_eq!(
            classify_run(&[press(0xF1, None, NONE)]),
            keys("key<0xF1>"),
            "a dropped key would make the chord a lie about what was pressed"
        );
    }

    #[test]
    fn control_characters_never_become_text() {
        assert_eq!(
            classify_run(&[press(VK_RETURN, Some('\r'), SHIFT)]),
            keys("shift+enter")
        );
        assert_eq!(
            classify_run(&[press(0, Some('\u{7f}'), NONE)]),
            keys("delete")
        );
    }

    #[test]
    fn whitespace_only_run_is_not_text() {
        let space = press(VK_SPACE, Some(' '), NONE);
        assert_eq!(
            classify_run(&[space, space]),
            keys("space \u{00d7}2"),
            "two spaces are a gesture, not typed content"
        );
    }

    #[test]
    fn empty_run_is_an_empty_chord() {
        assert_eq!(classify_run(&[]), keys(""));
    }

    #[test]
    fn partially_decoded_run_falls_back_to_keys() {
        // One key decoded, one didn't — transcribing half a run would be worse
        // than describing it.
        let mut run = typed("h");
        run.push(press(0xF2, None, NONE));
        assert!(matches!(classify_run(&run), TextCapture::Keys { .. }));
    }

    #[test]
    fn submit_keys_are_plain_enter_and_tab() {
        assert_eq!(
            press(VK_RETURN, Some('\r'), NONE).submit_key(),
            Some(SubmitKey::Enter)
        );
        assert_eq!(press(VK_TAB, None, NONE).submit_key(), Some(SubmitKey::Tab));
        // Shift+Enter is a line break, Alt+Tab switches applications.
        assert_eq!(press(VK_RETURN, None, SHIFT).submit_key(), None);
        assert_eq!(press(VK_TAB, None, ALT).submit_key(), None);
        assert_eq!(press(0x41, Some('a'), NONE).submit_key(), None);
    }

    #[test]
    fn a_submit_key_on_its_own_is_named_even_in_a_secure_field() {
        let tab = KeyPress {
            secure: SecureState::Secure,
            ..press(VK_TAB, None, NONE)
        };
        assert_eq!(classify_run(&[tab]), keys("tab"));
        assert_eq!(
            classify_run(&[
                KeyPress {
                    secure: SecureState::Secure,
                    ..press(0x41, Some('a'), NONE)
                },
                tab
            ]),
            TextCapture::Sensitive
        );
    }

    #[test]
    fn blocks_transcription_covers_unknown() {
        assert!(!SecureState::Plain.blocks_transcription());
        assert!(SecureState::Secure.blocks_transcription());
        assert!(SecureState::Unknown.blocks_transcription());
    }

    #[test]
    fn fixed_probe_reports_its_state() {
        assert_eq!(
            FixedSecureProbe(SecureState::Secure).probe(),
            SecureState::Secure
        );
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    #[test]
    fn platform_probe_is_callable_and_total() {
        // Host-dependent, so only totality is asserted.
        let _ = PlatformSecureProbe.probe();
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    #[test]
    fn unsupported_platform_probe_fails_closed() {
        assert_eq!(PlatformSecureProbe.probe(), SecureState::Unknown);
    }

    // ── ancestor-walk resolution ────────────────────────────────────────────
    //
    // These pin the fail-closed rule on every host, so the Windows probe's
    // contract is not left to a machine nobody runs CI on.

    use PasswordAnswer::{No, Unanswered, Yes};

    #[test]
    fn password_anywhere_in_the_chain_is_secure() {
        assert_eq!(
            resolve_ancestor_walk(&[No, No, Yes], WalkEnd::ReachedRoot),
            SecureState::Secure
        );
        assert_eq!(
            resolve_ancestor_walk(&[Yes], WalkEnd::LinkBroken),
            SecureState::Secure
        );
    }

    #[test]
    fn an_element_that_cannot_answer_is_unknown_not_plain() {
        // The regression this guards: `is_password()` erroring used to read as
        // "not a password", so a transient UIA or permission failure let a
        // password field be transcribed.
        assert_eq!(
            resolve_ancestor_walk(&[Unanswered], WalkEnd::ReachedRoot),
            SecureState::Unknown
        );
        assert_eq!(
            resolve_ancestor_walk(&[No, Unanswered, No], WalkEnd::BoundExhausted),
            SecureState::Unknown
        );
    }

    #[test]
    fn an_unanswered_element_outranks_a_clean_ending() {
        // Order matters only for `Yes`; an `Unanswered` before any `Yes` still
        // blocks, because we cannot know which it would have been.
        assert!(
            resolve_ancestor_walk(&[Unanswered, Yes], WalkEnd::ReachedRoot).blocks_transcription()
        );
    }

    #[test]
    fn a_broken_parent_link_is_unknown() {
        // The other half of the regression: stopping the walk early used to
        // fall through to `Plain`, even though the ancestor carrying the
        // password flag is precisely the one that was never reached.
        assert_eq!(
            resolve_ancestor_walk(&[No, No], WalkEnd::LinkBroken),
            SecureState::Unknown
        );
    }

    #[test]
    fn a_fully_answered_chain_is_plain() {
        assert_eq!(
            resolve_ancestor_walk(&[No, No, No], WalkEnd::ReachedRoot),
            SecureState::Plain
        );
        assert_eq!(
            resolve_ancestor_walk(&[No], WalkEnd::BoundExhausted),
            SecureState::Plain
        );
    }

    #[test]
    fn an_empty_walk_still_honours_how_it_ended() {
        // No element was ever asked. Only a clean ending may read as `Plain`.
        assert_eq!(
            resolve_ancestor_walk(&[], WalkEnd::LinkBroken),
            SecureState::Unknown
        );
        assert_eq!(
            resolve_ancestor_walk(&[], WalkEnd::BoundExhausted),
            SecureState::Plain
        );
    }
}
