//! Spike S2 only (feature `s2-probe`). Delivers key events straight to this app's own
//! window, so they travel AppKit's responder chain into the webview without
//! Accessibility permission and without being able to reach any other app.
//! It does not exercise the physical keyboard, input methods or full screen.

use std::thread::sleep;
use std::time::Duration;

use objc2::rc::Retained;
use objc2::runtime::Sel;
use objc2::{sel, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSEvent, NSEventModifierFlags, NSEventType, NSWindow};
use objc2_foundation::{NSObjectNSDelayedPerforming, NSPoint, NSString};
use tauri::{AppHandle, Manager};

fn key_event(window: &NSWindow, kind: NSEventType, chars: &str, code: u16, command: bool) -> Retained<NSEvent> {
    let text = NSString::from_str(chars);
    let flags = if command {
        NSEventModifierFlags::Command
    } else {
        NSEventModifierFlags::empty()
    };
    NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
        kind, NSPoint::new(0.0, 0.0), flags, 0.0, window.windowNumber(), None, &text, &text, false, code,
    )
    .expect("key event")
}

fn on_window(app: &AppHandle, f: impl FnOnce(&NSApplication, &NSWindow) + Send + 'static) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let mtm = MainThreadMarker::new().expect("main thread");
        let Some(window) = handle.get_webview_window("main").and_then(|w| w.ns_window().ok()) else {
            return;
        };
        // SAFETY: Tauri returns this window's live NSWindow, used only on the main thread.
        let window = unsafe { &*window.cast::<NSWindow>() };
        f(&NSApplication::sharedApplication(mtm), window);
    });
    sleep(Duration::from_millis(500));
}

fn type_key(app: &AppHandle, chars: &'static str, code: u16) {
    on_window(app, move |_, window| {
        window.sendEvent(&key_event(window, NSEventType::KeyDown, chars, code, false));
        window.sendEvent(&key_event(window, NSEventType::KeyUp, chars, code, false));
    });
}

/// An Edit menu command. Asks the menu whether the shortcut is bound, then, because
/// the app may not be frontmost, sends the action to the window's responder chain itself.
fn edit(app: &AppHandle, chars: &'static str, code: u16, action: Sel) {
    on_window(app, move |ns_app, window| {
        let bound = ns_app
            .mainMenu()
            .is_some_and(|m| m.performKeyEquivalent(&key_event(window, NSEventType::KeyDown, chars, code, true)));
        // SAFETY: standard NSResponder action with a nil sender.
        let performed = window
            .firstResponder()
            .is_some_and(|r| unsafe { r.tryToPerform_with(action, None) });
        eprintln!(
            "S2 cmd+{chars} bound={bound} performed={performed} appActive={}",
            ns_app.isActive()
        );
    });
}

pub fn run(app: AppHandle) {
    std::thread::spawn(move || {
        sleep(Duration::from_secs(4));
        type_key(&app, "h", 4);
        type_key(&app, "i", 34);
        edit(&app, "a", 0, sel!(selectAll:));
        type_key(&app, "o", 31); // replaces the selection if select all worked
        edit(&app, "z", 6, sel!(undo:));
        sleep(Duration::from_secs(2));
        // What the Quit menu item does, to exercise the shutdown path. Scheduled on the
        // run loop because a real menu click does not arrive inside an event callback.
        on_window(&app, |ns_app, _| {
            eprintln!("S2 quitting");
            // SAFETY: terminate: takes an optional sender.
            unsafe { ns_app.performSelector_withObject_afterDelay(sel!(terminate:), None, 0.2) };
        });
    });
}
