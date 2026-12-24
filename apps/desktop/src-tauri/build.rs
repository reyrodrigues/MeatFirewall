fn main() {
    // Listing the commands means the webview can call only those a capability grants.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .windows_attributes(windows_manifest())
            .app_manifest(tauri_build::AppManifest::new().commands(&[
                "core_call",
                "set_connection_key",
                "core_status",
                "core_restart",
                "open_logs",
                "voice_start",
                "voice_stop",
                "voice_words",
                "voice_finish",
                "voice_devices",
                "set_zoom",
                "update_status",
                "update_check",
                "update_install",
            ])),
    )
    .expect("tauri build script failed");
}

/// Tauri puts its manifest into the app only, and without one the tests do not even start on Windows.
/// The linker puts this copy of it into both.
fn windows_manifest() -> tauri_build::WindowsAttributes {
    let set = |name: &str| std::env::var(name).unwrap_or_default();
    if set("CARGO_CFG_TARGET_OS") == "windows" && set("CARGO_CFG_TARGET_ENV") == "msvc" {
        let file = std::path::Path::new(&set("CARGO_MANIFEST_DIR")).join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", file.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", file.display());
    }
    tauri_build::WindowsAttributes::new_without_app_manifest()
}
