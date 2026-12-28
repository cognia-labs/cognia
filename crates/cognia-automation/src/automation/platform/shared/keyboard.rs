//! Typing and chords shared by the native backends, on the same terms as
//! [`super::pointer`]: the adapter sends one thing at a time, and nothing is
//! sent before the run and the target were checked again.
use std::time::Duration;

use super::keymap::with_held_inputs;
use crate::automation::backend::{NativeDelivery, NativeDeliveryError};
use crate::automation::execution::checkpoint;
use crate::automation::types::*;

/// Type `text`, waiting `interval` between two characters.
pub fn type_text(
    text: &str,
    interval: Duration,
    mut guard: impl FnMut() -> Result<()>,
    mut send: impl FnMut(char) -> Result<()>,
    mut pause: impl FnMut(Duration),
) -> NativeDelivery {
    let mut sent = false;
    let result = (|| {
        for character in text.chars() {
            if sent && !interval.is_zero() {
                pause(interval);
            }
            checkpoint()?;
            guard()?;
            sent = true;
            send(character)?;
        }
        Ok(())
    })();
    result.map_err(|error| NativeDeliveryError {
        error,
        may_have_delivered: sent,
    })
}

/// Hold `keys` in order, then release every one that was pressed.
pub fn press_chord<A, K: Clone>(
    adapter: &mut A,
    keys: &[K],
    guard: impl FnMut() -> Result<()>,
    mut press: impl FnMut(&mut A, &K) -> Result<()>,
    release: impl FnMut(&mut A, &K) -> Result<()>,
) -> NativeDelivery {
    let mut sent = false;
    with_held_inputs(
        adapter,
        keys,
        guard,
        |adapter, key| {
            sent = true;
            press(adapter, key)
        },
        release,
        |_| Ok(()),
    )
    .map_err(|error| NativeDeliveryError {
        error,
        may_have_delivered: sent,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::execution::ExecutionControl;

    #[test]
    fn every_character_is_checked_and_paced_once() {
        let (mut checks, mut typed, mut waited) = (0, String::new(), Duration::ZERO);
        type_text(
            "中文 ok",
            Duration::from_millis(5),
            || {
                checks += 1;
                Ok(())
            },
            |character| {
                typed.push(character);
                Ok(())
            },
            |interval| waited += interval,
        )
        .unwrap();
        assert_eq!(typed, "中文 ok");
        assert_eq!(checks, 5);
        assert_eq!(waited, Duration::from_millis(4 * 5));
    }

    #[test]
    fn a_stop_after_the_third_character_types_no_fourth() {
        let control = ExecutionControl::default();
        let admission = control.admit(None, None, false).unwrap();
        let mut typed = String::new();
        let stopped = admission
            .deliver(|| {
                type_text(
                    "abcdef",
                    Duration::ZERO,
                    || Ok(()),
                    |character| {
                        typed.push(character);
                        if character == 'c' {
                            control.stop();
                        }
                        Ok(())
                    },
                    |_| {},
                )
            })
            .unwrap_err();
        assert!(stopped.may_have_delivered);
        assert_eq!(typed, "abc");
    }

    #[test]
    fn focus_lost_before_the_first_key_means_nothing_was_sent() {
        let lost = || Err(AutomationError::StaleElement);
        let typed = type_text("a", Duration::ZERO, lost, |_| panic!("typed"), |_| {});
        assert!(!typed.unwrap_err().may_have_delivered);
        let pressed = press_chord(&mut (), &[1], lost, |_, _| panic!("pressed"), |_, _| Ok(()));
        assert!(!pressed.unwrap_err().may_have_delivered);
    }

    #[test]
    fn a_chord_that_fails_half_way_releases_what_it_pressed() {
        let mut events = Vec::new();
        let failed = press_chord(
            &mut events,
            &["ctrl", "shift", "x"],
            || Ok(()),
            |events, key| {
                events.push(format!("down {key}"));
                if *key == "shift" {
                    return Err(AutomationError::StaleElement);
                }
                Ok(())
            },
            |events, key| {
                events.push(format!("up {key}"));
                Ok(())
            },
        );
        assert!(failed.unwrap_err().may_have_delivered);
        assert_eq!(events, ["down ctrl", "down shift", "up shift", "up ctrl"]);
    }
}
