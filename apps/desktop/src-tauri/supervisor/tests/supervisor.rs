//! Drives the real supervisor against fixtures/stub-core.ts. Needs `bun` on PATH.

#![cfg(unix)] // Some of these run small shell scripts.

use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use mf_supervisor::{AppError, Config, Host, State, Status, Supervisor};
use serde_json::value::RawValue;
use serde_json::{json, Value};

fn val(raw: impl AsRef<RawValue>) -> Value {
    serde_json::from_str(raw.as_ref().get()).unwrap()
}

#[derive(Default)]
struct Seen {
    events: Vec<(String, Value)>,
    states: Vec<State>,
    logs: Vec<String>,
    keys: Vec<(String, String)>,
    forgotten: Vec<String>,
}

#[derive(Clone, Default)]
struct TestHost(Arc<Mutex<Seen>>);

impl Host for TestHost {
    fn notification(&self, method: &str, params: Box<RawValue>) {
        self.0.lock().unwrap().events.push((method.into(), val(params)));
    }
    fn status(&self, status: &Status) {
        self.0.lock().unwrap().states.push(status.state);
    }
    fn log(&self, line: &str) {
        self.0.lock().unwrap().logs.push(line.into());
    }
    fn secrets(&self) -> Result<Vec<(String, String)>, AppError> {
        Ok(self.0.lock().unwrap().keys.clone())
    }
    fn forget_secret(&self, connection_id: &str) -> Result<(), AppError> {
        let mut seen = self.0.lock().unwrap();
        seen.keys.retain(|(id, _)| id != connection_id);
        seen.forgotten.push(connection_id.into());
        Ok(())
    }
}

fn config(script: &str) -> Config {
    let mut config = Config::new("bun".into());
    config.args = vec![format!("{}/{script}", env!("CARGO_MANIFEST_DIR"))];
    config.backoff = Duration::from_millis(20);
    config.call_timeout = Duration::from_secs(10);
    config.shutdown_grace = Duration::from_secs(2);
    config
}

/// Stops the child even when an assertion fails.
struct Running(Supervisor, TestHost);
impl Drop for Running {
    fn drop(&mut self) {
        self.0.shutdown();
    }
}

fn start(host: TestHost, config: Config) -> Running {
    let sup = Supervisor::new(config, host.clone());
    sup.start();
    Running(sup, host)
}

fn core() -> Running {
    start(TestHost::default(), config("../fixtures/stub-core.ts"))
}

fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        thread::sleep(Duration::from_millis(5));
    }
}

fn alive(pid: u32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

#[test]
fn says_hello_and_answers_calls_made_while_starting() {
    let c = core();
    assert_eq!(
        val(c.0.call("test.echo", json!({ "a": 1 })).unwrap()),
        json!({ "a": 1 })
    );
    let status = c.0.status();
    assert_eq!(
        (status.state, status.version.as_deref()),
        (State::Running, Some("0.0.0-stub"))
    );
}

#[test]
fn matches_ids_when_many_calls_are_in_flight() {
    let c = core();
    let threads: Vec<_> = (0..40)
        .map(|n| {
            let sup = c.0.clone();
            thread::spawn(move || assert_eq!(val(sup.call("test.echo", json!({ "n": n })).unwrap())["n"], n))
        })
        .collect();
    threads.into_iter().for_each(|t| t.join().unwrap());
}

#[test]
fn reassembles_large_split_replies_and_ignores_junk() {
    let c = core();
    let result = val(c.0.call("test.split", json!({})).unwrap());
    assert_eq!(result["text"].as_str().unwrap(), "héllo ✓".repeat(20000));
    let big = "y".repeat(3_000_000);
    assert_eq!(
        val(c.0.call("test.echo", json!({ "big": big })).unwrap())["big"]
            .as_str()
            .unwrap()
            .len(),
        big.len()
    );
    let logs = c.1 .0.lock().unwrap().logs.join("\n");
    assert!(
        logs.contains("8 bytes of non-JSON") && !logs.contains("not json"),
        "{logs}"
    );
}

#[test]
fn forwards_notifications_and_app_errors() {
    let c = core();
    c.0.call("test.notify", json!({ "title": "hi" })).unwrap();
    assert_eq!(
        c.1 .0.lock().unwrap().events,
        [("toast".to_string(), json!({ "title": "hi" }))]
    );
    let err = c.0.call("test.error", json!({})).unwrap_err();
    assert_eq!(
        (err.code.as_str(), err.message.as_str()),
        ("head_moved", "The head moved")
    );
    assert_eq!(err.details, Some(json!({ "headSha": "abc" })));
    assert_eq!(c.0.call("nope", json!({})).unwrap_err().code, "not_found");
}

#[test]
fn refuses_host_methods_from_the_webview() {
    let c = core();
    c.0.call("test.echo", json!({})).unwrap();
    for method in ["host.setSecret", "host.shutdown", "HOST.shutdown", " host.x", ""] {
        assert_eq!(
            c.0.call(method, json!({})).unwrap_err().code,
            "invalid_input",
            "{method}"
        );
    }
    // Still alive, so shutdown really was not relayed.
    assert_eq!(val(c.0.call("test.secrets", json!({})).unwrap()), json!([]));
}

#[test]
fn times_out_a_call_the_core_never_answers() {
    let mut cfg = config("../fixtures/stub-core.ts");
    cfg.call_timeout = Duration::from_millis(1500);
    let c = start(TestHost::default(), cfg);
    assert_eq!(c.0.call("test.hang", json!({})).unwrap_err().code, "timeout");
}

#[test]
fn restarts_after_a_crash_fails_pending_calls_and_resends_keys() {
    let host = TestHost::default();
    host.0
        .lock()
        .unwrap()
        .keys
        .push(("conn-a".into(), "test-key-aaaa".into()));
    let c = start(host, config("../fixtures/stub-core.ts"));
    assert_eq!(val(c.0.call("test.secrets", json!({})).unwrap()), json!(["conn-a"]));
    let first = c.0.child_pid().unwrap();

    let hanging = {
        let sup = c.0.clone();
        thread::spawn(move || sup.call("test.hang", json!({})))
    };
    thread::sleep(Duration::from_millis(100));
    assert_eq!(c.0.call("test.crash", json!({})).unwrap_err().code, "internal");
    assert_eq!(hanging.join().unwrap().unwrap_err().code, "internal");

    wait_until("restart", || c.0.status().state == State::Running);
    assert_ne!(c.0.child_pid().unwrap(), first);
    assert_eq!(val(c.0.call("test.secrets", json!({})).unwrap()), json!(["conn-a"]));
    assert_eq!(c.0.status().restarts, 1);
    assert!(c.1 .0.lock().unwrap().states.contains(&State::Restarting));
}

#[test]
fn gives_up_after_three_restarts_and_can_be_restarted_by_hand() {
    let c = core();
    for _ in 0..3 {
        c.0.call("test.crash", json!({})).unwrap_err();
        wait_until("restart", || c.0.status().state == State::Running);
    }
    c.0.call("test.crash", json!({})).unwrap_err();
    wait_until("failure", || c.0.status().state == State::Failed);
    assert_eq!(c.0.call("test.echo", json!({})).unwrap_err().code, "internal");
    c.0.start();
    assert_eq!(val(c.0.call("test.echo", json!({ "ok": 1 })).unwrap())["ok"], 1);
}

#[test]
fn reports_a_core_that_cannot_be_started() {
    let mut cfg = config("../fixtures/stub-core.ts");
    cfg.program = "/nonexistent/meatfirewall-core".into();
    let c = start(TestHost::default(), cfg);
    wait_until("failure", || c.0.status().state == State::Failed);
    assert!(c.0.call("test.echo", json!({})).is_err());
}

#[test]
fn sets_and_clears_keys_without_logging_them() {
    let c = core();
    c.0.call("test.echo", json!({})).unwrap();
    let mut saved = false;
    c.0.set_secret("conn-b", Some("very-secret-value-42"), || {
        saved = true;
        Ok(|| Ok(()))
    })
    .unwrap();
    assert!(saved);
    assert_eq!(val(c.0.call("test.secrets", json!({})).unwrap()), json!(["conn-b"]));
    c.0.call("test.log", json!({ "line": "oops very-secret-value-42 leaked" }))
        .unwrap();
    wait_until("log", || {
        c.1 .0
            .lock()
            .unwrap()
            .logs
            .iter()
            .any(|l| l == "oops [redacted] leaked")
    });
    c.0.set_secret("conn-b", None, || Ok(|| Ok(()))).unwrap();
    assert_eq!(val(c.0.call("test.secrets", json!({})).unwrap()), json!([]));
    // A failed Keychain write reaches the caller and nothing is sent.
    let err = c.0.set_secret("conn-c", Some("another-secret-99"), || {
        Err::<fn() -> Result<(), AppError>, _>(AppError::new("internal", "denied"))
    });
    assert_eq!(err.unwrap_err().message, "denied");
    assert_eq!(val(c.0.call("test.secrets", json!({})).unwrap()), json!([]));
    assert!(!c.1 .0.lock().unwrap().logs.join("\n").contains("very-secret"));
}

#[test]
fn shutdown_ends_the_process_and_later_calls_fail() {
    let c = core();
    c.0.call("test.echo", json!({})).unwrap();
    let pid = c.0.child_pid().unwrap();
    c.0.shutdown();
    assert!(!alive(pid));
    assert_eq!(c.0.status().state, State::Stopped);
    assert!(c.0.call("test.echo", json!({})).is_err());
}

#[test]
fn shutdown_kills_a_core_that_ignores_it_and_its_children() {
    let dir = std::env::temp_dir().join(format!("mf-supervisor-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let pid_file = dir.join("grandchild");
    // Answers hello, then ignores everything, holding a grandchild.
    let script = format!(
        "sleep 30 >/dev/null 2>&1 & echo $! > '{}'; read line; echo '{{\"id\":1,\"result\":{{\"version\":\"deaf\"}}}}'; while true; do sleep 1; done",
        pid_file.display()
    );
    let mut cfg = config("unused");
    cfg.program = "/bin/sh".into();
    cfg.args = vec!["-c".into(), script];
    cfg.shutdown_grace = Duration::from_millis(200);
    let c = start(TestHost::default(), cfg);
    wait_until("running", || c.0.status().state == State::Running);
    let pid = c.0.child_pid().unwrap();
    let grandchild: u32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
    assert!(alive(grandchild));
    c.0.shutdown();
    assert!(!alive(pid));
    wait_until("grandchild to die", || !alive(grandchild));
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn shutdown_during_backoff_cancels_the_restart() {
    let mut cfg = config("../fixtures/stub-core.ts");
    cfg.backoff = Duration::from_millis(500);
    let c = start(TestHost::default(), cfg);
    c.0.call("test.crash", json!({})).unwrap_err();
    wait_until("restarting", || c.0.status().state == State::Restarting);
    c.0.shutdown();
    thread::sleep(Duration::from_millis(900));
    assert_eq!((c.0.status().state, c.0.child_pid()), (State::Stopped, None));
}

#[test]
fn notices_a_crash_even_when_a_helper_still_holds_stdout() {
    let mut cfg = config("unused");
    cfg.program = "/bin/sh".into();
    cfg.args = vec![
        "-c".into(),
        "sleep 30 & read line; echo '{\"id\":1,\"result\":{}}'; sleep 0.2; exit 3".into(),
    ];
    cfg.max_restarts = 0;
    let c = start(TestHost::default(), cfg);
    wait_until("failure", || c.0.status().state == State::Failed);
}

#[test]
fn replays_saved_keys_as_such_and_forgets_the_refused_ones() {
    let host = TestHost::default();
    host.0.lock().unwrap().keys = vec![
        ("conn-a".into(), "test-key-aaaa".into()),
        ("gone-b".into(), "test-key-bbbb".into()),
    ];
    let c = start(host, config("../fixtures/stub-core.ts"));
    assert_eq!(val(c.0.call("test.secrets", json!({})).unwrap()), json!(["conn-a"]));
    assert_eq!(c.1 .0.lock().unwrap().forgotten, ["gone-b"]);
    assert_eq!(
        val(c.0.call("test.received", json!({})).unwrap()),
        json!([{ "id": "conn-a", "replay": true }, { "id": "gone-b", "replay": true }])
    );
    // A key entered now is not a replay.
    c.0.set_secret("conn-c", Some("test-key-cccc"), || Ok(|| Ok(())))
        .unwrap();
    assert_eq!(
        val(c.0.call("test.received", json!({})).unwrap())[2],
        json!({ "id": "conn-c", "replay": false })
    );
}

#[test]
fn a_key_entered_while_the_core_was_down_is_not_a_replay() {
    let host = TestHost::default();
    let sup = Supervisor::new(config("../fixtures/stub-core.ts"), host.clone());
    let saved = host.clone();
    sup.set_secret("gone-new", Some("test-key-dddd"), move || {
        saved
            .0
            .lock()
            .unwrap()
            .keys
            .push(("gone-new".into(), "test-key-dddd".into()));
        Ok(|| Ok(()))
    })
    .unwrap();
    sup.start();
    let c = Running(sup, host);
    assert_eq!(val(c.0.call("test.secrets", json!({})).unwrap()), json!(["gone-new"]));
    assert!(c.1 .0.lock().unwrap().forgotten.is_empty());
}

#[test]
fn publishing_and_chunk_briefs_are_not_timed_out() {
    let mut cfg = config("../fixtures/stub-core.ts");
    cfg.call_timeout = Duration::from_millis(1500);
    let c = start(TestHost::default(), cfg);
    for method in ["submit.review", "briefs.chunk"] {
        assert_eq!(
            val(c.0.call(method, json!({ "ms": 2500 })).unwrap()),
            json!({ "ok": true }),
            "{method}"
        );
    }
}

#[test]
fn shutdown_waits_longer_for_a_publish_in_flight() {
    let mut cfg = config("../fixtures/stub-core.ts");
    cfg.shutdown_grace = Duration::from_millis(100);
    let c = start(TestHost::default(), cfg);
    c.0.call("test.echo", json!({})).unwrap();
    let publishing = {
        let sup = c.0.clone();
        thread::spawn(move || sup.call("submit.review", json!({ "ms": 800 })))
    };
    thread::sleep(Duration::from_millis(100));
    // The stub exits on host.shutdown unless it is publishing.
    c.0.shutdown();
    assert_eq!(val(publishing.join().unwrap().unwrap()), json!({ "ok": true }));
}

#[test]
fn a_core_that_never_says_hello_ends_in_failed_however_slowly_it_fails() {
    let mut cfg = config("unused");
    cfg.program = "/bin/sh".into();
    cfg.args = vec!["-c".into(), "sleep 30".into()];
    cfg.hello_timeout = Duration::from_millis(150);
    // Every attempt falls out of the window before the next one fails.
    cfg.restart_window = Duration::from_millis(1);
    let c = start(TestHost::default(), cfg);
    wait_until("failure", || c.0.status().state == State::Failed);
    let restarting =
        c.1 .0
            .lock()
            .unwrap()
            .states
            .iter()
            .filter(|s| **s == State::Restarting)
            .count();
    assert_eq!(restarting, 3);
}

#[test]
fn a_key_the_core_refuses_is_taken_back() {
    let c = core();
    c.0.call("test.echo", json!({})).unwrap();
    let mut undone = false;
    let err = c.0.set_secret("bad-a", Some("test-key-eeee"), || {
        Ok(|| {
            undone = true;
            Ok(())
        })
    });
    assert_eq!(err.unwrap_err().code, "invalid_input");
    assert!(undone);
}

#[test]
fn call_async_waits_for_startup_handles_timeout_and_preserves_raw_json() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    rt.block_on(async {
        let mut cfg = config("../fixtures/stub-core.ts");
        cfg.call_timeout = Duration::from_millis(1500);
        let c = start(TestHost::default(), cfg);
        // Called immediately while starting: waits on watch channel without blocking the tokio thread.
        let raw = c.0.call_async("test.echo", json!({ "a": 1, "b": "ok" })).await.unwrap();
        assert_eq!(val(raw), json!({ "a": 1, "b": "ok" }));
        assert_eq!(
            c.0.call_async("test.hang", json!({})).await.unwrap_err().code,
            "timeout"
        );
        assert_eq!(
            c.0.call_async("host.shutdown", json!({})).await.unwrap_err().code,
            "invalid_input"
        );
    });
}
