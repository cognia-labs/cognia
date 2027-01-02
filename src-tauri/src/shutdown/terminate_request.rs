//! What macOS asks before it ends the app: the Dock's Quit, a logout, a restart
//! or an update of the system.
//!
//! AppKit asks the application delegate with `applicationShouldTerminate:`.
//! tao's delegate does not answer that, and AppKit then ends the event loop at
//! once. This adds the answer: "later" while the cleanup runs, during which the
//! event loop goes on, and the go-ahead when it is done.

use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{sel, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSApplicationTerminateReply};

/// Call it on the main thread, once tao has set its delegate.
pub(super) fn install() -> Result<(), &'static str> {
    let main = MainThreadMarker::new().ok_or("not on the main thread")?;
    let delegate = NSApplication::sharedApplication(main)
        .delegate()
        .ok_or("the application has no delegate")?;
    let delegate: &AnyObject = (*delegate).as_ref();
    if answer_for(delegate.class()) {
        Ok(())
    } else {
        Err("the delegate already answers this itself")
    }
}

fn answer_for(class: &AnyClass) -> bool {
    // SAFETY: the function has the signature that AppKit calls, (id, SEL,
    // NSApplication*) -> NSUInteger, which is what the encoding says, and it
    // lives as long as the process.
    unsafe {
        let implementation: Imp =
            std::mem::transmute(should_terminate as unsafe extern "C-unwind" fn(_, _, _) -> _);
        objc2::ffi::class_addMethod(
            class as *const _ as *mut _,
            sel!(applicationShouldTerminate:),
            implementation,
            c"Q@:@".as_ptr(),
        )
        .as_bool()
    }
}

unsafe extern "C-unwind" fn should_terminate(
    _delegate: *mut AnyObject,
    _selector: Sel,
    _application: *mut AnyObject,
) -> NSApplicationTerminateReply {
    if super::may_terminate(go_ahead) {
        NSApplicationTerminateReply::TerminateNow
    } else {
        NSApplicationTerminateReply::TerminateLater
    }
}

/// Through the main queue and not through Tauri: a task of Tauri runs inside
/// tao's event handler, which AppKit enters again when it ends the app.
fn go_ahead() {
    dispatch2::DispatchQueue::main().exec_async(|| {
        if let Some(main) = MainThreadMarker::new() {
            NSApplication::sharedApplication(main).replyToApplicationShouldTerminate(true);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::runtime::{ClassBuilder, NSObject};
    use objc2::{msg_send, rc::Retained, ClassType};

    #[test]
    fn a_delegate_without_an_answer_gets_one() {
        let class = ClassBuilder::new(c"CogniaTerminateTestDelegate", NSObject::class())
            .unwrap()
            .register();
        let question = sel!(applicationShouldTerminate:);
        assert!(class.instance_method(question).is_none());

        assert!(answer_for(class));
        assert!(!answer_for(class), "an answer that is there stays");
        assert!(class.instance_method(question).is_some());

        // Nothing has started in a test, so there is nothing to wait for.
        // SAFETY: the class derives from NSObject and answers the message.
        let reply: NSApplicationTerminateReply = unsafe {
            let delegate: Retained<AnyObject> = msg_send![class, new];
            msg_send![&*delegate, applicationShouldTerminate: std::ptr::null::<AnyObject>()]
        };
        assert_eq!(reply, NSApplicationTerminateReply::TerminateNow);
    }
}
