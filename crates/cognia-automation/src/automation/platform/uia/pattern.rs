//! Operations a control performs itself, through its UI Automation patterns.
//!
//! A pattern the control does not have is `UnsupportedPlatform` and proves that
//! nothing was sent. A pattern that was called and answered with an error may
//! still have acted.

use uiautomation::patterns::{
    UIExpandCollapsePattern, UIInvokePattern, UIScrollItemPattern, UIScrollPattern,
    UISelectionItemPattern, UITogglePattern, UIValuePattern,
};
use uiautomation::types::{ExpandCollapseState, ScrollAmount, UIProperty};
use uiautomation::UIElement as UiaElement;

use crate::automation::backend::{NativeDelivery, NativeDeliveryError, SemanticAction};
use crate::automation::platform::shared::pointer::native_scroll_covers;
use crate::automation::types::*;

fn required<T>(elt: &UiaElement, property: UIProperty) -> Result<T>
where
    T: uiautomation::patterns::UIPattern
        + TryFrom<windows::core::IUnknown, Error = uiautomation::errors::Error>,
{
    available_pattern(elt, property)?.ok_or(AutomationError::UnsupportedPlatform)
}

fn called(label: &str, result: uiautomation::Result<()>) -> NativeDelivery {
    result.map_err(|error| NativeDeliveryError::after_dispatch(backend(label, error)))
}

/// The control's own click: Invoke, then Toggle, then SelectionItem.
pub fn click(elt: &UiaElement) -> NativeDelivery {
    for action in [
        SemanticAction::Invoke,
        SemanticAction::Toggle,
        SemanticAction::Select,
    ] {
        match perform(elt, &action) {
            Err(NativeDeliveryError {
                error: AutomationError::UnsupportedPlatform,
                may_have_delivered: false,
            }) => {}
            outcome => return outcome,
        }
    }
    Err(AutomationError::UnsupportedPlatform.into())
}

pub fn perform(elt: &UiaElement, action: &SemanticAction<'_>) -> NativeDelivery {
    match action {
        SemanticAction::Invoke => {
            let pattern: UIInvokePattern = required(elt, UIProperty::IsInvokePatternAvailable)?;
            called("InvokePattern.invoke", pattern.invoke())
        }
        SemanticAction::Toggle => {
            let pattern: UITogglePattern = required(elt, UIProperty::IsTogglePatternAvailable)?;
            called("TogglePattern.toggle", pattern.toggle())
        }
        SemanticAction::Select => {
            let pattern: UISelectionItemPattern =
                required(elt, UIProperty::IsSelectionItemPatternAvailable)?;
            called("SelectionItemPattern.select", pattern.select())
        }
        SemanticAction::ExpandCollapse => {
            let pattern: UIExpandCollapsePattern =
                required(elt, UIProperty::IsExpandCollapsePatternAvailable)?;
            let state = pattern
                .get_state()
                .map_err(|error| backend("ExpandCollapsePattern.get_state", error))?;
            match state {
                ExpandCollapseState::Expanded => {
                    called("ExpandCollapsePattern.collapse", pattern.collapse())
                }
                ExpandCollapseState::LeafNode => Err(AutomationError::UnsupportedPlatform.into()),
                _ => called("ExpandCollapsePattern.expand", pattern.expand()),
            }
        }
        SemanticAction::ScrollIntoView => {
            let pattern: UIScrollItemPattern =
                required(elt, UIProperty::IsScrollItemPatternAvailable)?;
            called(
                "ScrollItemPattern.scroll_into_view",
                pattern.scroll_into_view(),
            )
        }
        SemanticAction::SetValue(value) => {
            let pattern: UIValuePattern = required(elt, UIProperty::IsValuePatternAvailable)?;
            called("ValuePattern.set_value", pattern.set_value(value))
        }
        // UIA text ranges have no character offsets to select by.
        SemanticAction::SelectText { .. } => Err(AutomationError::UnsupportedPlatform.into()),
    }
}

/// Scroll by direction and amount. Only `ScrollPattern` can: `ScrollItemPattern`
/// brings the item into view, whatever direction was asked for.
pub fn scroll(elt: &UiaElement, opts: ScrollOpts) -> NativeDelivery {
    let pattern: UIScrollPattern = required(elt, UIProperty::IsScrollPatternAvailable)?;
    let axis = |scrollable: uiautomation::Result<bool>| {
        scrollable.map_err(|error| backend("ScrollPattern scrollable", error))
    };
    if !native_scroll_covers(
        opts,
        axis(pattern.is_horizontally_scrollable())?,
        axis(pattern.is_vertically_scrollable())?,
    ) {
        return Err(AutomationError::UnsupportedPlatform.into());
    }
    let (horizontal, vertical) = scroll_amounts(opts);
    called("ScrollPattern.scroll", pattern.scroll(horizontal, vertical))
}

/// Only an explicit availability=false permits coordinate fallback. Provider
/// failures while reading availability or retrieving a pattern stay errors.
fn available_pattern<T>(elt: &UiaElement, property: UIProperty) -> Result<Option<T>>
where
    T: uiautomation::patterns::UIPattern
        + TryFrom<windows::core::IUnknown, Error = uiautomation::errors::Error>,
{
    let available = elt
        .get_property_value(property)
        .and_then(|value| (&value).try_into())
        .map_err(|error| backend("pattern availability", error));
    crate::automation::backend::optional_native_pattern(available, || {
        elt.get_pattern::<T>()
            .map_err(|error| backend("pattern retrieval", error))
    })
}

/// Map `ScrollOpts` deltas into UIA `ScrollAmount` increments. Each "wheel
/// notch" (120) is one Small{Increment,Decrement}; deltas of ≥240 (= 2
/// notches) map to Large{Increment,Decrement}. Returned tuple is
/// `(horizontal, vertical)`.
fn scroll_amounts(opts: ScrollOpts) -> (ScrollAmount, ScrollAmount) {
    fn classify(delta: i32) -> ScrollAmount {
        if delta == 0 {
            ScrollAmount::NoAmount
        } else if delta >= 240 {
            ScrollAmount::LargeIncrement
        } else if delta > 0 {
            ScrollAmount::SmallIncrement
        } else if delta <= -240 {
            ScrollAmount::LargeDecrement
        } else {
            ScrollAmount::SmallDecrement
        }
    }
    (classify(opts.dx), classify(opts.dy))
}

fn backend(label: &str, err: uiautomation::Error) -> AutomationError {
    AutomationError::BackendError {
        message: format!("{label}: {err}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scroll_amounts_zero_maps_to_no_amount() {
        let (h, v) = scroll_amounts(ScrollOpts { dx: 0, dy: 0 });
        assert_eq!(h, ScrollAmount::NoAmount);
        assert_eq!(v, ScrollAmount::NoAmount);
    }

    #[test]
    fn scroll_amounts_small_positive_is_small_increment() {
        let (_h, v) = scroll_amounts(ScrollOpts { dx: 0, dy: 120 });
        assert_eq!(v, ScrollAmount::SmallIncrement);
    }

    #[test]
    fn scroll_amounts_large_negative_is_large_decrement() {
        let (_h, v) = scroll_amounts(ScrollOpts { dx: 0, dy: -300 });
        assert_eq!(v, ScrollAmount::LargeDecrement);
    }
}
