//! Cross-platform automation helpers — the parts that don't depend on a
//! platform-specific accessibility API. Currently:
//!
//!   - `screenshot` — xcap-based monitor capture. The same code drives the
//!     Windows UIA backend and the macOS / Linux minimum-viable backends.
//!   - `credential_window` — focus-window credential-prompt detection used
//!     by the W1 screenshot redaction path.
//!   - `keymap` — the key chord parser and the guard that releases held
//!     inputs, used by every backend that sends input.
//!   - `pointer`, `keyboard` — gestures and typing on top of one native device.
//!   - `launch` — starting an application once, however often it is asked for.

pub mod credential_window;
// Desktop units — AX / CGEvent points on macOS, physical pixels elsewhere — and
// the conversions from tao's monitor and window rects, so overlay placement and
// region capture never mix two coordinate spaces.
pub mod desktop_space;
pub mod input_monitoring;
pub mod keyboard;
pub mod keymap;
#[cfg(any(windows, target_os = "macos", test))]
pub(crate) mod launch;
pub mod pointer;
#[cfg(any(windows, target_os = "macos", test))]
pub(crate) mod retained;
pub mod screen_capture;
pub mod screenshot;
// ADR-0020 cross-platform bounded subset — depth/node-capped tree walk, the
// Locator matcher, and rect-center math shared by the macOS (AX) and Linux
// (AT-SPI) backends and by the platform-independent session snapshot path.
// Sessions need these bounds in Windows library builds as well as tests.
pub mod tree_shape;
// Epic 5 — versioned, re-resolvable element locators: an ancestry recipe the
// backend can replay after its native handle is gone. The matching logic is
// generic over `LocatorNode` so the ambiguity and drift cases are unit-tested
// against a fake tree on every host — a real desktop cannot be asked for two
// identically-named siblings or an identifier collision on demand.
pub mod element_locator;
// KEY=value line parser for shell-tool output (`xdotool --shell`). Only
// the Linux backend consumes it in production; compiled with tests
// everywhere so the parser stays covered on the Windows dev host.
#[cfg(any(target_os = "linux", test))]
pub mod linux_session;
#[cfg(any(target_os = "linux", test))]
pub mod shell_vars;
