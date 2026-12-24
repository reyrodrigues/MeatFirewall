//! The standard menu. On a Mac, without an Edit menu, copy, paste, undo and select all
//! do not reach the webview.
//!
//! The app's own items only name a command; the window carries it out
//! (`apps/desktop/src/app/commands.ts`, which also drops the second of a key press and a menu
//! event for the same accelerator).

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem as Item, Submenu};
use tauri::{AppHandle, Runtime};

/// Event sent to the main window, with the command id as its payload.
pub const EVENT: &str = "menu://command";

/// (id, label, accelerator). The ids are the webview's command names.
const NEW_PR: (&str, &str, &str) = ("new-pr", "Add Pull Request…", "CmdOrCtrl+N");
const FIND: (&str, &str, &str) = ("find", "Find File", "CmdOrCtrl+F");
const SEARCH: (&str, &str, &str) = ("search", "Search…", "CmdOrCtrl+K");
const APPROVE: (&str, &str, &str) = ("approve", "Approve File", "CmdOrCtrl+Shift+A");
const REQUEST_CHANGES: (&str, &str, &str) = ("request-changes", "Request Changes", "CmdOrCtrl+Shift+M");
const SETTINGS: (&str, &str, &str) = ("settings", "Settings…", "CmdOrCtrl+,");

const ZOOM_IN: (&str, &str, &str) = ("zoom-in", "Zoom In", "CmdOrCtrl+=");
const ZOOM_OUT: (&str, &str, &str) = ("zoom-out", "Zoom Out", "CmdOrCtrl+-");
const ZOOM_RESET: (&str, &str, &str) = ("zoom-reset", "Actual Size", "CmdOrCtrl+0");

const COMMANDS: [(&str, &str, &str); 9] = [
    NEW_PR,
    FIND,
    SEARCH,
    APPROVE,
    REQUEST_CHANGES,
    SETTINGS,
    ZOOM_IN,
    ZOOM_OUT,
    ZOOM_RESET,
];

/// The command a menu event stands for; predefined items have ids of their own.
pub fn command(id: &str) -> Option<&'static str> {
    COMMANDS.iter().find(|c| c.0 == id).map(|c| c.0)
}

fn item<R: Runtime>(app: &AppHandle<R>, (id, label, keys): (&str, &str, &str)) -> tauri::Result<MenuItem<R>> {
    MenuItem::with_id(app, id, label, true, Some(keys))
}

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let name = app.package_info().name.clone();
    #[cfg(target_os = "macos")]
    let app_menu = Submenu::with_items(
        app,
        &name,
        true,
        &[
            &Item::about(app, None, None)?,
            &Item::separator(app)?,
            &item(app, SETTINGS)?,
            &Item::separator(app)?,
            &Item::services(app, None)?,
            &Item::separator(app)?,
            &Item::hide(app, None)?,
            &Item::hide_others(app, None)?,
            &Item::show_all(app, None)?,
            &Item::separator(app)?,
            &Item::quit(app, None)?,
        ],
    )?;
    // Windows has none of the items that hide an app or offer services.
    #[cfg(not(target_os = "macos"))]
    let app_menu = Submenu::with_items(
        app,
        &name,
        true,
        &[&item(app, SETTINGS)?, &Item::separator(app)?, &Item::quit(app, None)?],
    )?;
    let file = Submenu::with_items(app, "File", true, &[&item(app, NEW_PR)?])?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &Item::undo(app, None)?,
            &Item::redo(app, None)?,
            &Item::separator(app)?,
            &Item::cut(app, None)?,
            &Item::copy(app, None)?,
            &Item::paste(app, None)?,
            &Item::select_all(app, None)?,
            &Item::separator(app)?,
            &item(app, FIND)?,
            &item(app, SEARCH)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &item(app, ZOOM_RESET)?,
            &item(app, ZOOM_IN)?,
            &item(app, ZOOM_OUT)?,
            #[cfg(target_os = "macos")]
            &Item::separator(app)?,
            #[cfg(target_os = "macos")]
            &Item::fullscreen(app, None)?,
        ],
    )?;
    let review = Submenu::with_items(
        app,
        "Review",
        true,
        &[&item(app, APPROVE)?, &item(app, REQUEST_CHANGES)?],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &Item::minimize(app, None)?,
            &Item::maximize(app, None)?,
            &Item::separator(app)?,
            &Item::close_window(app, None)?,
        ],
    )?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &view, &review, &window])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_apps_own_items_are_commands() {
        for (id, _, _) in COMMANDS {
            assert_eq!(command(id), Some(id));
        }
        assert_eq!(command("quit"), None);
    }
}
