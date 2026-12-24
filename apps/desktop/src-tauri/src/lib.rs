mod keys;
mod links;
mod logs;
mod menu;
mod update;
mod voice;

use std::path::PathBuf;
use std::sync::Arc;

use mf_supervisor::{AppError, Config, Host, Status, Supervisor};
use serde::Serialize;
use serde_json::value::RawValue;
use serde_json::{json, Value};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewWindowBuilder};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};

use keys::KeyStore;
use logs::Log;

/// The webview's only window into the core: `core://event` carries {method, params},
/// `core://status` carries the same object `core_status` returns.
const EVENT: &str = "core://event";
const STATUS_EVENT: &str = "core://status";

struct Core {
    supervisor: Supervisor,
    keys: Arc<KeyStore>,
    log: Arc<Log>,
}

struct Bridge {
    app: AppHandle,
    keys: Arc<KeyStore>,
    log: Arc<Log>,
}

#[derive(Clone, Serialize)]
struct CoreEvent<'a> {
    method: &'a str,
    params: &'a RawValue,
}

impl Host for Bridge {
    fn notification(&self, method: &str, params: Box<RawValue>) {
        let _ = self.app.emit_to(
            "main",
            EVENT,
            CoreEvent {
                method,
                params: params.as_ref(),
            },
        );
    }
    fn status(&self, status: &Status) {
        let _ = self.app.emit_to("main", STATUS_EVENT, status);
    }
    fn log(&self, line: &str) {
        self.log.write(line);
    }
    fn secrets(&self) -> Result<Vec<(String, String)>, AppError> {
        Ok(self.keys.all()?.into_iter().collect())
    }
    fn secret_url(&self, connection_id: &str) -> Option<String> {
        self.keys.url(connection_id)
    }
    fn bind_secret_url(&self, connection_id: &str, url: &str) -> Result<(), AppError> {
        if std::env::var_os("MEATFIREWALL_HOME").is_some_and(|v| PathBuf::from(&v).is_absolute()) {
            return Ok(());
        }
        self.keys.bind_url(connection_id, url)
    }
    fn forget_secret(&self, connection_id: &str) -> Result<(), AppError> {
        // The Keychain item is shared by every data folder. A core with a folder of its own has never
        // heard of the real connections, and must not delete their keys.
        if std::env::var_os("MEATFIREWALL_HOME").is_some_and(|v| PathBuf::from(&v).is_absolute()) {
            return Ok(());
        }
        self.keys.set(connection_id, None)
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, AppError> + Send + 'static) -> Result<T, AppError> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .unwrap_or_else(|_| Err(AppError::new("internal", "The request failed")))
}

#[tauri::command]
async fn core_call(core: State<'_, Core>, method: String, params: Option<Value>) -> Result<Box<RawValue>, AppError> {
    core.supervisor
        .call_async(&method, params.unwrap_or_else(|| json!({})))
        .await
}

#[tauri::command]
async fn set_connection_key(core: State<'_, Core>, connection_id: String, key: Option<String>) -> Result<(), AppError> {
    let key = keys::validate(&connection_id, key)?;
    let (supervisor, store) = (core.supervisor.clone(), core.keys.clone());
    blocking(move || {
        supervisor.set_secret(&connection_id, key.as_deref(), || {
            keys::save(store.as_ref(), &connection_id, key.as_deref())
        })
    })
    .await
}

#[tauri::command]
fn core_status(core: State<'_, Core>) -> Status {
    core.supervisor.status()
}

/// For the "core stopped" screen. Does nothing while the core is starting or running.
#[tauri::command]
fn core_restart(core: State<'_, Core>) {
    core.supervisor.start()
}

#[tauri::command]
fn open_logs(core: State<'_, Core>) -> Result<(), AppError> {
    links::open(core.log.dir().as_os_str()).map_err(|e| AppError::new("internal", e.to_string()))
}

#[tauri::command]
fn set_zoom(window: tauri::WebviewWindow, factor: f64) -> Result<(), AppError> {
    window
        .set_zoom(factor.clamp(0.5, 3.0))
        .map_err(|e| AppError::new("internal", e.to_string()))
}

#[tauri::command]
async fn voice_start(
    app: AppHandle,
    voice: State<'_, voice::Voice>,
    turn: u64,
    ask: bool,
    device: Option<String>,
    words: Vec<String>,
) -> Result<(), AppError> {
    let voice = voice.inner().clone();
    let epoch = voice.close_epoch();
    blocking(move || {
        voice.start(turn, epoch, ask, device.as_deref(), &words, move |event| {
            let _ = app.emit_to("main", voice::EVENT, event);
        })
    })
    .await
}

#[tauri::command]
async fn voice_devices() -> Result<Value, AppError> {
    blocking(voice::Voice::devices).await
}

#[tauri::command]
fn voice_stop(voice: State<'_, voice::Voice>, turn: u64) {
    voice.stop(turn)
}

#[tauri::command]
fn voice_words(voice: State<'_, voice::Voice>, words: Vec<String>) {
    voice.words(&words)
}

#[tauri::command]
fn voice_finish(voice: State<'_, voice::Voice>, turn: u64) {
    voice.finish(turn)
}

/// Same rule as the core (plan D9): `MEATFIREWALL_HOME` must be absolute so it can never be
/// interpreted as an option or a relative path.
fn resolve_data_home(override_home: Option<std::ffi::OsString>, user_home: Option<std::ffi::OsString>) -> PathBuf {
    match override_home.map(PathBuf::from).filter(|p| p.is_absolute()) {
        Some(home) => home,
        None => PathBuf::from(user_home.unwrap_or_default()).join(".local/share/meatfirewall"),
    }
}

fn data_home() -> PathBuf {
    let user_home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    resolve_data_home(std::env::var_os("MEATFIREWALL_HOME"), user_home)
}

/// Tauri puts the `externalBin` sidecar next to the app's executable, in builds and in dev.
fn core_program() -> PathBuf {
    let name = format!("meatfirewall-core{}", std::env::consts::EXE_SUFFIX);
    let beside = std::env::current_exe()
        .ok()
        .and_then(|exe| Some(exe.parent()?.join(&name)));
    beside.unwrap_or_else(|| name.into())
}

/// Closes the microphone and lets the core finish.
fn stop_helpers(app: &AppHandle) {
    app.state::<voice::Voice>().close();
    if let Some(core) = app.try_state::<Core>() {
        core.supervisor.shutdown();
    }
}

fn focus_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn create_main_window(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .ok_or("no main window configured")?;
    let dev_url = if tauri::is_dev() {
        app.config().build.dev_url.clone()
    } else {
        None
    };
    WebviewWindowBuilder::from_config(app.handle(), config)?
        // A page that is replaced cannot close the microphone it opened.
        .on_page_load(|window, load| {
            if load.event() == PageLoadEvent::Started {
                window.state::<voice::Voice>().close();
            }
        })
        .on_navigation(move |url| match links::classify(url, dev_url.as_ref()) {
            links::Navigation::Allow => true,
            links::Navigation::OpenInBrowser => {
                links::open_in_browser(url);
                false
            }
            links::Navigation::Block => false,
        })
        .on_new_window(|url, _| {
            if links::classify(&url, None) == links::Navigation::OpenInBrowser {
                links::open_in_browser(&url);
            }
            NewWindowResponse::Deny
        })
        .build()?;
    Ok(())
}

pub fn run() {
    let app = tauri::Builder::default()
        // First, so a second launch exits before doing anything else.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| focus_main(app)))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .menu(menu::build)
        .on_menu_event(|app, event| {
            if let Some(command) = menu::command(event.id().as_ref()) {
                // The window may be hidden or minimised when the item is picked.
                focus_main(app);
                let _ = app.emit_to("main", menu::EVENT, command);
            }
        })
        .invoke_handler(tauri::generate_handler![
            core_call,
            set_connection_key,
            core_status,
            core_restart,
            open_logs,
            set_zoom,
            voice_start,
            voice_stop,
            voice_words,
            voice_finish,
            voice_devices,
            update::update_status,
            update::update_check,
            update::update_install
        ])
        .manage(voice::Voice::default())
        .setup(|app| {
            let log = Arc::new(Log::new(&data_home().join("logs")));
            let keys = Arc::new(KeyStore::new(app.config().identifier.clone()));
            let bridge = Bridge {
                app: app.handle().clone(),
                keys: keys.clone(),
                log: log.clone(),
            };
            let supervisor = Supervisor::new(Config::new(core_program()), bridge);
            app.manage(Core {
                supervisor: supervisor.clone(),
                keys,
                log,
            });
            update::init(app)?;
            create_main_window(app)?;
            supervisor.start();
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building MeatFirewall");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            stop_helpers(app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::resolve_data_home;
    use std::ffi::OsString;
    use std::path::PathBuf;

    #[test]
    fn data_home_requires_absolute_override() {
        let user = Some(OsString::from("/Users/alice"));
        let fallback = PathBuf::from("/Users/alice/.local/share/meatfirewall");
        assert_eq!(resolve_data_home(None, user.clone()), fallback);
        assert_eq!(resolve_data_home(Some(OsString::from("")), user.clone()), fallback);
        assert_eq!(resolve_data_home(Some(OsString::from("-a")), user.clone()), fallback);
        assert_eq!(
            resolve_data_home(Some(OsString::from("relative/path")), user.clone()),
            fallback
        );
        // "/tmp" is not absolute on Windows, which wants a drive.
        let custom = std::env::temp_dir().join("custom-mf");
        assert_eq!(resolve_data_home(Some(custom.clone().into_os_string()), user), custom);
    }
}
