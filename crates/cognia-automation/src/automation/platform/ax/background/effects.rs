//! Private proofs for non-search AX operations. Only opaque control aliases,
//! action names and the final verdict can leave the worker.
use super::{direct_item, raw, AxElement, Control, WindowFacts, FINDER, PREVIEW};
use crate::automation::background::WindowAction;
use sha2::{Digest, Sha256};

type Fingerprint = [u8; 32];
const MAX_DOCUMENT_BYTES: usize = 16 * 1024;

fn digest(bytes: &[u8]) -> Fingerprint {
    Sha256::digest(bytes).into()
}

// AX reports UTF-16 offsets. Reject a split surrogate pair or an out-of-range
// caret. The expected document is never retained, logged or serialized.
fn inserted(text: &str, caret: usize, value: &str) -> Option<Fingerprint> {
    if text.len().checked_add(value.len())? > MAX_DOCUMENT_BYTES {
        return None;
    }
    let mut offset = 0;
    let mut byte = 0;
    for c in text.chars() {
        if offset >= caret {
            break;
        }
        offset += c.len_utf16();
        byte += c.len_utf8();
    }
    if offset != caret {
        return None;
    }
    let (left, right) = text.split_at(byte);
    Some(
        Sha256::new()
            .chain_update(left)
            .chain_update(value)
            .chain_update(right)
            .finalize()
            .into(),
    )
}

#[derive(Clone)]
pub(crate) enum State {
    Editor {
        content: Fingerprint,
        caret: Option<usize>,
    },
    Page {
        page: AxElement,
        width: i32,
        height: i32,
    },
    Rows {
        list: AxElement,
        order: Vec<Fingerprint>,
        sorted: bool,
    },
}

pub(crate) enum Expected {
    Insert(Fingerprint),
    Zoom(AxElement, i32, i32, bool),
    Reorder(AxElement, Vec<Fingerprint>),
}

impl Expected {
    pub(crate) fn matches(&self, control: &Control) -> Option<bool> {
        match (self, control.state.as_ref()?) {
            (Self::Insert(expected), State::Editor { content, .. }) => Some(expected == content),
            (
                Self::Zoom(original, w, h, up),
                State::Page {
                    page,
                    width,
                    height,
                },
            ) if raw::same_element(original, page) => Some(if *up {
                width > w && height > h
            } else {
                width < w && height < h
            }),
            (
                Self::Reorder(original, before),
                State::Rows {
                    list,
                    order,
                    sorted,
                },
            ) if raw::same_element(original, list) => reordered(before, order, *sorted),
            _ => None,
        }
    }
}

fn reordered(before: &[Fingerprint], after: &[Fingerprint], sorted: bool) -> Option<bool> {
    if before.len() < 2 || before.len() != after.len() || !before.iter().all(|f| after.contains(f))
    {
        return None;
    }
    Some(before != after && (sorted || before.iter().rev().eq(after)))
}

pub(crate) fn prepare(
    previous: &Control,
    now: &Control,
    action: &WindowAction,
) -> Option<Expected> {
    match (
        previous.state.as_ref()?,
        now.state.as_ref()?,
        action.kind.as_str(),
    ) {
        (
            State::Editor {
                content: old,
                caret: Some(prior),
            },
            State::Editor {
                content,
                caret: Some(pos),
            },
            "insertText",
        ) if old == content && prior == pos => {
            let text = now.element.bounded_text(MAX_DOCUMENT_BYTES)?;
            if digest(text.as_bytes()) != *content
                || raw::insertion_point(&now.element) != Some(*pos)
            {
                return None;
            }
            Some(Expected::Insert(inserted(
                &text,
                *pos,
                action.value.as_deref()?,
            )?))
        }
        (
            State::Page {
                page: old,
                width: w,
                height: h,
            },
            State::Page {
                page,
                width,
                height,
            },
            "zoomIn" | "zoomOut",
        ) if raw::same_element(old, page) && w == width && h == height => Some(Expected::Zoom(
            page.clone(),
            *width,
            *height,
            action.kind == "zoomIn",
        )),
        (
            State::Rows {
                list: old,
                order: before,
                ..
            },
            State::Rows { list, order, .. },
            "sortByName",
        ) if raw::same_element(old, list) && order == before => {
            Some(Expected::Reorder(list.clone(), order.clone()))
        }
        _ => None,
    }
}

pub(super) fn editor(node: &AxElement, root: &AxElement) -> Option<State> {
    let scroll = raw::parent(node)?;
    if node.identifier().as_deref() != Some("First Text View")
        || scroll.role().as_deref() != Some("AXScrollArea")
        || !raw::parent(&scroll).is_some_and(|w| raw::same_element(&w, root))
        || raw::read_bool(node, "AXEnabled") == Some(false)
        || node.selected_text_writable() != Ok(true)
    {
        return None;
    }
    let text = node.bounded_text(MAX_DOCUMENT_BYTES)?;
    Some(State::Editor {
        content: digest(text.as_bytes()),
        caret: raw::insertion_point(node),
    })
}

fn zoom_label(name: &str) -> Option<&'static str> {
    match name.trim().to_ascii_lowercase().as_str() {
        "zoom in" | "放大" => Some("zoomIn"),
        "zoom out" | "缩小" | "縮小" => Some("zoomOut"),
        _ => None,
    }
}

// A grouped Finder list includes an expanded outline header with no file.
// File-bearing disclosure rows are expanded directories. Reject those below
// instead of mixing descendants into the displayed folder's ordering.
fn file_row(disclosing: Option<bool>) -> bool {
    disclosing != Some(true)
}

// Collect evidence during the same bounded walk used for the control list.
// Missing metadata invalidates the whole list, never just one row.
#[derive(Default)]
pub(super) struct Targets {
    page: Option<AxElement>,
    list: Option<AxElement>,
    rows: usize,
    items: Vec<std::path::PathBuf>,
    invalid: bool,
}

impl Targets {
    pub(super) fn visit(
        &mut self,
        facts: &WindowFacts,
        role: &str,
        node: &AxElement,
        root: &AxElement,
    ) {
        match (facts.bundle_id.as_str(), role) {
            (PREVIEW, "AXPage")
                if self.page.is_none()
                    && raw::parent(node).is_some_and(|p| {
                        p.subrole().as_deref() == Some("AXSharedDocumentContainer")
                    })
                    && raw::belongs_to_window(node, root) =>
            {
                self.page = Some(node.clone())
            }
            (FINDER, "AXOutline") if node.identifier().as_deref() == Some("ListView") => {
                self.invalid |= self.list.is_some() || !raw::belongs_to_window(node, root);
                self.list = Some(node.clone());
            }
            (FINDER, "AXRow")
                if self.list.as_ref().is_some_and(|list| {
                    raw::parent(node).is_some_and(|p| raw::same_element(list, &p))
                }) =>
            {
                if file_row(raw::read_bool(node, "AXDisclosing")) {
                    self.rows += 1;
                }
            }
            (FINDER, "AXTextField") if self.list.is_some() && !self.invalid => {
                let Some(cell) =
                    raw::parent(node).filter(|c| c.role().as_deref() == Some("AXCell"))
                else {
                    return;
                };
                let Some(row) = raw::parent(&cell).filter(|c| c.role().as_deref() == Some("AXRow"))
                else {
                    return;
                };
                if !raw::parent(&row).is_some_and(|p| {
                    self.list
                        .as_ref()
                        .is_some_and(|list| raw::same_element(&p, list))
                }) {
                    return;
                }
                if !file_row(raw::read_bool(&row, "AXDisclosing")) {
                    self.invalid = true;
                    return;
                }
                let path = raw::finder_item_path(node);
                let name = node.string_attribute("AXFilename");
                if let (Some(path), Some(name)) = (path, name) {
                    if direct_item(&name, Some(&path), facts.window_title.as_deref())
                        && self.items.len() < 96
                        && path.as_os_str().len() <= 4096
                        && self
                            .items
                            .first()
                            .is_none_or(|p| p.parent() == path.parent())
                        && !self.items.contains(&path)
                        && raw::belongs_to_window(node, root)
                    {
                        self.items.push(path);
                        return;
                    }
                }
                self.invalid = true;
            }
            _ => {}
        }
    }

    pub(super) fn button(
        &self,
        bundle: &str,
        node: &AxElement,
        root: &AxElement,
    ) -> Option<(&'static str, State)> {
        match (bundle, node.subrole().as_deref()) {
            (PREVIEW, Some("AXSegment")) => {
                let kind = zoom_label(&node.description()?)?;
                let mut parent = node.clone();
                for role in ["AXGroup", "AXGroup", "AXToolbar"] {
                    parent = raw::parent(&parent)?;
                    if parent.role().as_deref() != Some(role) {
                        return None;
                    }
                }
                if !raw::parent(&parent).is_some_and(|p| raw::same_element(&p, root)) {
                    return None;
                }
                let page = self.page.as_ref()?;
                let size = raw::read_rect(page).filter(|r| r.width > 0 && r.height > 0)?;
                Some((
                    kind,
                    State::Page {
                        page: page.clone(),
                        width: size.width,
                        height: size.height,
                    },
                ))
            }
            (FINDER, Some("AXSortButton"))
                if !self.invalid
                    && self.rows >= 2
                    && self.rows == self.items.len()
                    && matches!(node.title().as_deref(), Some("Name" | "名称" | "名稱")) =>
            {
                let list = self.list.as_ref()?;
                let group = raw::parent(node).filter(|p| p.role().as_deref() == Some("AXGroup"))?;
                if !raw::parent(&group).is_some_and(|p| raw::same_element(&p, list)) {
                    return None;
                }
                let order = self
                    .items
                    .iter()
                    .map(|p| digest(p.as_os_str().as_encoded_bytes()))
                    .collect();
                let sorted = self.items.is_sorted() || self.items.iter().rev().is_sorted();
                Some((
                    "sortByName",
                    State::Rows {
                        list: list.clone(),
                        order,
                        sorted,
                    },
                ))
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_window_finder_disclosure_is_never_counted_as_a_file() {
        let grouped = [Some(true), Some(false), Some(false), Some(false)];
        assert_eq!(grouped.into_iter().filter(|v| file_row(*v)).count(), 3);
        // Missing disclosure metadata still requires an actual file.
        assert!(file_row(None));
        assert!(!file_row(Some(true)));
    }
    #[test]
    fn strict_window_never_writes_an_unverifiable_document() {
        assert!(inserted(&"a".repeat(16382), 3, "🍏").is_none());
        assert!(inserted(&"a".repeat(16380), 3, "🍏").is_some());
    }

    #[test]
    fn strict_window_zoom_proves_both_dimensions_on_the_original_page() {
        let page = AxElement::application(std::process::id());
        let action = Expected::Zoom(page.clone(), 300, 450, true);
        let snapshot = |page, width, height| Control {
            element: AxElement::application(999_998),
            role: "AXButton".into(),
            name: None,
            value: None,
            enabled: true,
            action: Some("zoomIn"),
            framed: None,
            unclear: false,
            state: Some(State::Page {
                page,
                width,
                height,
            }),
        };
        assert_eq!(
            action.matches(&snapshot(page.clone(), 450, 675)),
            Some(true)
        );
        assert_eq!(
            action.matches(&snapshot(page.clone(), 450, 450)),
            Some(false)
        );
        assert_eq!(
            action.matches(&snapshot(AxElement::application(999_999), 450, 675)),
            None
        );
        let minus = Expected::Zoom(page.clone(), 300, 450, false);
        assert_eq!(
            minus.matches(&snapshot(page.clone(), 300, 450)),
            Some(false)
        );
        assert_eq!(minus.matches(&snapshot(page, 200, 300)), Some(true));
    }

    #[test]
    fn strict_window_insert_uses_the_exact_utf16_caret_and_surrounding_text() {
        assert_eq!(inserted("🍏水", 2, "新"), Some(digest("🍏新水".as_bytes())));
        assert_eq!(inserted("🍏水", 1, "新"), None);
        assert_eq!(inserted("abc", 4, "x"), None);
        assert_ne!(inserted("abc", 0, "x"), Some(digest(b"x")));
        assert_eq!(inserted("", 0, "hi"), Some(digest(b"hi")));
    }
    #[test]
    fn strict_window_reorder_cannot_use_a_header_echo_or_a_changed_item_set() {
        let [a, b, c, d] = [b"a", b"b", b"c", b"d"].map(|s| digest(s));
        assert_eq!(reordered(&[a, b, c], &[a, b, c], true), Some(false));
        assert_eq!(reordered(&[a, b, c], &[c, b, a], false), Some(true));
        assert_eq!(reordered(&[b, a, c], &[a, b, c], true), Some(true));
        assert_eq!(reordered(&[a, b, c], &[a, c, b], false), Some(false));
        assert_eq!(reordered(&[a, b, c], &[a, b, d], true), None);
        assert_eq!(reordered(&[a], &[a], true), None);
        assert_eq!(zoom_label("zoom in"), Some("zoomIn"));
        assert_eq!(zoom_label("缩小"), Some("zoomOut"));
        assert_eq!(zoom_label("zoom to actual size"), None);
    }
}
