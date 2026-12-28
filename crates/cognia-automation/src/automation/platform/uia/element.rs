//! `UIElement` → cross-platform `ElementInfo` conversion.

use uiautomation::UIElement as UiaElement;

use crate::automation::types::*;

/// Describe an element without keeping it. The reference is empty: a reference
/// is a promise to find the element again, which only the retained store makes.
///
/// Failures reading individual properties are downgraded to `None` so a missing
/// name (common for unnamed groups) doesn't fail the whole conversion.
pub fn describe(elt: &UiaElement) -> ElementInfo {
    ElementInfo {
        element_ref: ElementRef(String::new()),
        name: super::locator::name(elt),
        automation_id: super::locator::automation_id(elt),
        control_type: super::locator::control_type_name(elt),
        class_name: super::locator::class_name(elt),
        bounding_rect: super::locator::bounds(elt),
        is_enabled: elt.is_enabled().unwrap_or(false),
        is_focused: elt.has_keyboard_focus().unwrap_or(false),
        process_id: elt.get_process_id().ok(),
        process_name: None,
        window_title: None,
        children: None,
    }
}
