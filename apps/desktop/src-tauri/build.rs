fn main() {
    // Listing the commands means the webview can call only those a capability grants.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "core_call",
            "set_connection_key",
            "core_status",
            "core_restart",
            "open_logs",
            "voice_start",
            "voice_stop",
            "voice_words",
            "voice_devices",
            "set_zoom",
            "update_status",
            "update_check",
            "update_install",
        ])),
    )
    .expect("tauri build script failed");
}
