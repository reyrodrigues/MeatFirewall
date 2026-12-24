use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{json, Value};
use tokio::sync::{oneshot, watch};

use crate::{redact, AppError, Frame, LineFramer};

const MAX_LINE: usize = 64 * 1024 * 1024;
const MAX_LOG_LINE: usize = 4 * 1024;
/// Longer than any publish; it only stops a caller waiting for ever.
const UNTIMED: Duration = Duration::from_secs(24 * 3600);

fn is_publishing(method: &str) -> bool {
    method.starts_with("submit.")
}

/// Publishing has effects on GitHub and a chunk brief is a model call: neither has failed
/// just because it is slow.
fn untimed(method: &str) -> bool {
    is_publishing(method) || method == "briefs.chunk"
}

fn raw_null() -> Box<RawValue> {
    RawValue::from_string("null".to_string()).expect("valid JSON null")
}

#[derive(Serialize)]
struct RpcRequest<'a, P: Serialize> {
    jsonrpc: &'static str,
    id: u64,
    method: &'a str,
    params: P,
}

#[derive(Deserialize)]
struct RpcIncoming {
    id: Option<Value>,
    method: Option<String>,
    params: Option<Box<RawValue>>,
    result: Option<Box<RawValue>>,
    error: Option<Value>,
}

#[derive(Clone)]
pub struct Config {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub call_timeout: Duration,
    pub hello_timeout: Duration,
    /// First restart delay; doubles for each further crash inside `restart_window`.
    pub backoff: Duration,
    pub max_restarts: u32,
    pub restart_window: Duration,
    pub shutdown_grace: Duration,
    /// How long quitting waits while something is being published.
    pub publish_grace: Duration,
}

impl Config {
    pub fn new(program: PathBuf) -> Self {
        Config {
            program,
            args: Vec::new(),
            call_timeout: Duration::from_secs(120),
            hello_timeout: Duration::from_secs(20),
            backoff: Duration::from_millis(500),
            max_restarts: 3,
            restart_window: Duration::from_secs(60),
            shutdown_grace: Duration::from_secs(3),
            publish_grace: Duration::from_secs(90),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Starting,
    Running,
    Restarting,
    Failed,
    Stopped,
}

#[derive(Debug, Clone, Serialize)]
pub struct Status {
    pub state: State,
    pub version: Option<String>,
    pub home: Option<String>,
    /// Automatic restarts inside the current window.
    pub restarts: u32,
    pub error: Option<AppError>,
}

/// What the supervisor needs from the application around it.
pub trait Host: Send + Sync + 'static {
    fn notification(&self, method: &str, params: Box<RawValue>);
    fn status(&self, _status: &Status) {}
    /// Already redacted.
    fn log(&self, line: &str);
    /// Saved connection keys as (connectionId, secret), re-sent on every core start.
    fn secrets(&self) -> Result<Vec<(String, String)>, AppError>;
    /// Optional normalized URL bound to a saved secret inside the OS vault.
    fn secret_url(&self, _connection_id: &str) -> Option<String> {
        None
    }
    /// Persists the normalized URL bound to a saved secret inside the OS vault.
    fn bind_secret_url(&self, _connection_id: &str, _url: &str) -> Result<(), AppError> {
        Ok(())
    }
    /// Deletes a saved key the core refused: its connection is gone or has moved.
    fn forget_secret(&self, _connection_id: &str) -> Result<(), AppError> {
        Ok(())
    }
}

enum Reply {
    Async(oneshot::Sender<Result<Box<RawValue>, AppError>>),
    Sync(Sender<Result<Box<RawValue>, AppError>>),
}

impl Reply {
    fn send(self, value: Result<Box<RawValue>, AppError>) {
        match self {
            Reply::Async(tx) => {
                let _ = tx.send(value);
            }
            Reply::Sync(tx) => {
                let _ = tx.send(value);
            }
        }
    }
}

/// Broadcasts the single blocking `waitpid` result from the watch thread to `exited()` and `shutdown()`.
struct ChildExit {
    status: Mutex<Option<Option<ExitStatus>>>,
    done: Condvar,
}

impl ChildExit {
    fn new() -> Self {
        ChildExit {
            status: Mutex::new(None),
            done: Condvar::new(),
        }
    }

    fn set(&self, status: Option<ExitStatus>) {
        *lock(&self.status) = Some(status);
        self.done.notify_all();
    }

    fn wait(&self) -> Option<ExitStatus> {
        let mut status = lock(&self.status);
        while status.is_none() {
            status = self.done.wait(status).unwrap_or_else(|p| p.into_inner());
        }
        status.unwrap()
    }

    fn wait_timeout(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut status = lock(&self.status);
        while status.is_none() {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            status = self
                .done
                .wait_timeout(status, left)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
        true
    }
}

struct Running {
    /// Dropped to close the child's stdin.
    tx: Option<Sender<Vec<u8>>>,
    exit: Arc<ChildExit>,
    pid: u32,
}

struct Inner {
    status: Status,
    generation: u64,
    running: Option<Running>,
    pending: HashMap<u64, Pending>,
    crashes: Vec<Instant>,
    /// Starts in a row that never reached `Running`.
    failed_starts: u32,
}

struct Pending {
    generation: u64,
    reply: Reply,
    publishing: bool,
}

struct PendingGuard<'a> {
    shared: &'a Shared,
    id: u64,
    armed: bool,
}

impl<'a> PendingGuard<'a> {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            lock(&self.shared.inner).pending.remove(&self.id);
        }
    }
}

struct Shared {
    config: Config,
    host: Box<dyn Host>,
    inner: Mutex<Inner>,
    changed: Condvar,
    state_tx: watch::Sender<State>,
    next_id: AtomicU64,
    /// Held while keys are saved and sent, so a restart can't miss or revive one.
    secrets_lock: Mutex<()>,
    known_secrets: Mutex<HashSet<String>>,
    /// Connections whose key was saved but has not reached a core, so is not a replay.
    unsent: Mutex<HashSet<String>>,
}

#[derive(Clone)]
pub struct Supervisor(Arc<Shared>);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn not_running(status: &Status) -> AppError {
    status
        .error
        .clone()
        .unwrap_or_else(|| AppError::new("internal", "The core is not running"))
}

fn check_method(method: &str) -> Result<(), AppError> {
    if method.is_empty() || method.trim_start().to_ascii_lowercase().starts_with("host.") {
        return Err(AppError::new("invalid_input", "That method is not available"));
    }
    Ok(())
}

impl Supervisor {
    pub fn new(config: Config, host: impl Host) -> Self {
        let (state_tx, _) = watch::channel(State::Stopped);
        Supervisor(Arc::new(Shared {
            config,
            host: Box::new(host),
            inner: Mutex::new(Inner {
                status: Status {
                    state: State::Stopped,
                    version: None,
                    home: None,
                    restarts: 0,
                    error: None,
                },
                generation: 0,
                running: None,
                pending: HashMap::new(),
                crashes: Vec::new(),
                failed_starts: 0,
            }),
            changed: Condvar::new(),
            state_tx,
            next_id: AtomicU64::new(1),
            secrets_lock: Mutex::new(()),
            known_secrets: Mutex::new(HashSet::new()),
            unsent: Mutex::new(HashSet::new()),
        }))
    }

    /// Returns at once. Also used to restart after the crash limit was reached.
    pub fn start(&self) {
        let generation = {
            let mut inner = lock(&self.0.inner);
            if matches!(inner.status.state, State::Starting | State::Running | State::Restarting) {
                return;
            }
            inner.crashes.clear();
            inner.failed_starts = 0;
            inner.status = Status {
                state: State::Starting,
                version: None,
                home: None,
                restarts: 0,
                error: None,
            };
            self.0.state_tx.send_replace(State::Starting);
            inner.generation += 1;
            inner.generation
        };
        self.publish();
        let this = self.clone();
        thread::spawn(move || this.launch(generation));
    }

    pub fn status(&self) -> Status {
        lock(&self.0.inner).status.clone()
    }

    pub fn child_pid(&self) -> Option<u32> {
        lock(&self.0.inner).running.as_ref().map(|r| r.pid)
    }

    /// A synchronous call on behalf of the webview or tests. Host methods are refused.
    pub fn call(&self, method: &str, params: Value) -> Result<Box<RawValue>, AppError> {
        check_method(method)?;
        let deadline = Instant::now() + self.0.config.call_timeout;
        let mut inner = lock(&self.0.inner);
        // Wait out a start or restart, so calls made during launch don't fail.
        while matches!(inner.status.state, State::Starting | State::Restarting) {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(AppError::new("timeout", "The core took too long to start"));
            }
            inner = self
                .0
                .changed
                .wait_timeout(inner, left)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
        if inner.status.state != State::Running {
            return Err(not_running(&inner.status));
        }
        let generation = inner.generation;
        drop(inner);
        let timeout = if untimed(method) {
            UNTIMED
        } else {
            deadline.saturating_duration_since(Instant::now())
        };
        self.request(generation, method, params, timeout)
    }

    /// An async call on behalf of the webview without occupying a blocking thread.
    pub async fn call_async(&self, method: &str, params: Value) -> Result<Box<RawValue>, AppError> {
        check_method(method)?;
        let deadline = Instant::now() + self.0.config.call_timeout;
        let mut state_rx = self.0.state_tx.subscribe();
        let generation = loop {
            {
                let inner = lock(&self.0.inner);
                // Mark current watch version as seen while holding `inner` so any subsequent
                // state change (also under `inner`) is guaranteed to wake `changed()`.
                let _ = state_rx.borrow_and_update();
                match inner.status.state {
                    State::Running => break inner.generation,
                    State::Starting | State::Restarting => {}
                    State::Failed | State::Stopped => return Err(not_running(&inner.status)),
                }
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(AppError::new("timeout", "The core took too long to start"));
            }
            match tokio::time::timeout(left, state_rx.changed()).await {
                Ok(Ok(())) => {}
                Ok(Err(_)) => return Err(AppError::new("internal", "The core stopped")),
                Err(_) => return Err(AppError::new("timeout", "The core took too long to start")),
            }
        };
        let timeout = if untimed(method) {
            UNTIMED
        } else {
            deadline.saturating_duration_since(Instant::now())
        };
        self.request_async(generation, method, params, timeout).await
    }

    /// Runs `save` (the Keychain write) and tells a running core. A core that is not
    /// running gets the saved keys when it next starts. What `save` returns undoes it,
    /// and is run when the core refuses the key.
    pub fn set_secret<U: FnOnce() -> Result<(), AppError>>(
        &self,
        connection_id: &str,
        secret: Option<&str>,
        save: impl FnOnce() -> Result<U, AppError>,
    ) -> Result<(), AppError> {
        let _guard = lock(&self.0.secrets_lock);
        if let Some(s) = secret {
            lock(&self.0.known_secrets).insert(s.to_string());
        }
        let undo = save()?;
        match secret {
            Some(_) => lock(&self.0.unsent).insert(connection_id.to_string()),
            None => lock(&self.0.unsent).remove(connection_id),
        };
        let generation = {
            let inner = lock(&self.0.inner);
            if inner.status.state != State::Running {
                return Ok(());
            }
            inner.generation
        };
        match self.send_secret(generation, connection_id, secret, false, None) {
            // It crashed meanwhile; the restart will resend from the Keychain.
            Err(_) if lock(&self.0.inner).generation != generation => Ok(()),
            result => {
                lock(&self.0.unsent).remove(connection_id);
                if let Ok((_, Some(bound_url))) = &result {
                    if secret.is_some() {
                        if let Err(e) = self.0.host.bind_secret_url(connection_id, bound_url) {
                            self.0
                                .host
                                .log(&format!("could not bind a saved key to its address: {e}"));
                        }
                    }
                }
                if let Err(e) = &result {
                    // No answer says nothing about the key; an error from the core refuses it.
                    if e.code != "timeout" {
                        if let Err(e) = undo() {
                            self.0.host.log(&format!("could not take back a refused key: {e}"));
                        }
                    }
                }
                result.map(drop)
            }
        }
    }

    /// Asks the core to exit, then kills it if it will not. Blocks until it is gone.
    pub fn shutdown(&self) {
        let (generation, was_running, publishing) = {
            let mut inner = lock(&self.0.inner);
            let publishing = inner.pending.values().any(|p| p.publishing);
            let was_running = inner.status.state == State::Running;
            let generation = inner.generation;
            inner.status.state = State::Stopped;
            self.0.state_tx.send_replace(State::Stopped);
            // Stops pending restarts and makes this child's exit expected.
            inner.generation += 1;
            (generation, was_running, publishing)
        };
        self.publish();
        if was_running {
            // The reply may never come if the core exits first; the exit is what counts.
            let _ = self.request(generation, "host.shutdown", json!({}), self.0.config.shutdown_grace);
        }
        let running = lock(&self.0.inner).running.take();
        if let Some(mut running) = running {
            running.tx = None; // EOF on stdin
            let grace = if publishing {
                self.0.config.publish_grace
            } else {
                self.0.config.shutdown_grace
            };
            if !running.exit.wait_timeout(grace) {
                // The core leads its own process group, so this also takes gh and friends.
                kill_group(running.pid);
                running.exit.wait();
            }
        }
        self.fail_pending(|_| true, "The app is quitting");
    }

    /// Returns `(refused, bound_url)` from the core's `host.setSecret` response.
    fn send_secret(
        &self,
        generation: u64,
        connection_id: &str,
        secret: Option<&str>,
        replay: bool,
        bound_url: Option<&str>,
    ) -> Result<(bool, Option<String>), AppError> {
        let mut params = json!({ "connectionId": connection_id, "secret": secret });
        if replay {
            params["replay"] = json!(true);
        }
        if let Some(url) = bound_url {
            params["boundUrl"] = json!(url);
        }
        self.request(generation, "host.setSecret", params, self.0.config.hello_timeout)
            .map(|raw| {
                let v = serde_json::from_str::<Value>(raw.get()).ok();
                let refused = v.as_ref().is_some_and(|v| v["refused"] == true);
                let bound = v.as_ref().and_then(|v| v["boundUrl"].as_str()).map(str::to_string);
                (refused, bound)
            })
            // The core's own message could echo the key.
            .map_err(|e| AppError::new(&e.code, "The core could not accept the key"))
    }

    fn send_request(&self, generation: u64, method: &str, params: Value, reply: Reply) -> Result<u64, AppError> {
        let id = self.0.next_id.fetch_add(1, Ordering::Relaxed);
        let mut line = serde_json::to_vec(&RpcRequest {
            jsonrpc: "2.0",
            id,
            method,
            params,
        })
        .map_err(|e| AppError::new("internal", e.to_string()))?;
        line.push(b'\n');
        let mut inner = lock(&self.0.inner);
        // The child keeps its generation while shutdown() is asking it to exit.
        let current = inner.generation == generation || method == "host.shutdown";
        let tx = inner.running.as_ref().filter(|_| current).and_then(|r| r.tx.clone());
        let Some(tx) = tx else {
            return Err(not_running(&inner.status));
        };
        inner.pending.insert(
            id,
            Pending {
                generation,
                reply,
                publishing: is_publishing(method),
            },
        );
        let _ = tx.send(line);
        Ok(id)
    }

    fn request(
        &self,
        generation: u64,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Box<RawValue>, AppError> {
        let (tx, rx) = mpsc::channel();
        let id = self.send_request(generation, method, params, Reply::Sync(tx))?;
        match rx.recv_timeout(timeout) {
            Ok(result) => result,
            Err(error) => {
                lock(&self.0.inner).pending.remove(&id);
                Err(match error {
                    RecvTimeoutError::Timeout => {
                        AppError::new("timeout", format!("The core did not answer {method} in time"))
                    }
                    RecvTimeoutError::Disconnected => AppError::new("internal", "The core stopped"),
                })
            }
        }
    }

    async fn request_async(
        &self,
        generation: u64,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Box<RawValue>, AppError> {
        let (tx, rx) = oneshot::channel();
        let id = self.send_request(generation, method, params, Reply::Async(tx))?;
        let mut guard = PendingGuard {
            shared: &self.0,
            id,
            armed: true,
        };
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => {
                guard.disarm();
                result
            }
            Ok(Err(_)) => Err(AppError::new("internal", "The core stopped")),
            Err(_) => Err(AppError::new(
                "timeout",
                format!("The core did not answer {method} in time"),
            )),
        }
    }

    fn launch(&self, generation: u64) {
        let config = &self.0.config;
        let spawned = {
            let mut inner = lock(&self.0.inner);
            if inner.generation != generation {
                return;
            }
            own_group(&mut Command::new(&config.program))
                .args(&config.args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map(|mut child| {
                    let stdin = child.stdin.take().expect("piped");
                    let stdout = child.stdout.take().expect("piped");
                    let stderr = child.stderr.take().expect("piped");
                    let (tx, rx) = mpsc::channel();
                    let pid = child.id();
                    let exit = Arc::new(ChildExit::new());
                    inner.running = Some(Running {
                        tx: Some(tx),
                        exit: exit.clone(),
                        pid,
                    });
                    (stdin, stdout, stderr, rx, child, exit, pid)
                })
        };
        let (stdin, stdout, stderr, rx, child, exit, pid) = match spawned {
            Ok(spawned) => spawned,
            Err(e) => return self.crashed(generation, format!("The core could not be started: {e}")),
        };
        thread::spawn(move || write_loop(stdin, rx));
        let watch_exit = exit.clone();
        thread::spawn(move || watch(child, watch_exit, pid));
        let logger = self.clone();
        thread::spawn(move || read_frames(stderr, |frame| logger.log_stderr(frame)));
        let reader = self.clone();
        thread::spawn(move || {
            read_frames(stdout, |frame| reader.receive(generation, frame));
            reader.exited(generation, exit, pid);
        });
        if let Err(e) = self.handshake(generation) {
            self.0.host.log(&format!("core handshake failed: {e}"));
            // The reader sees the exit and schedules the restart.
            let inner = lock(&self.0.inner);
            if inner.generation == generation {
                kill_group(pid);
            }
        }
    }

    fn handshake(&self, generation: u64) -> Result<(), AppError> {
        let hello_raw = self.request(generation, "core.hello", json!({}), self.0.config.hello_timeout)?;
        let hello: Value = serde_json::from_str(hello_raw.get()).unwrap_or(Value::Null);
        let guard = lock(&self.0.secrets_lock);
        match self.0.host.secrets() {
            Ok(secrets) => {
                for (id, secret) in secrets {
                    lock(&self.0.known_secrets).insert(secret.clone());
                    let replay = !lock(&self.0.unsent).contains(&id);
                    let bound_url = self.0.host.secret_url(&id);
                    match self.send_secret(generation, &id, Some(&secret), replay, bound_url.as_deref()) {
                        Ok((refused, returned_url)) => {
                            lock(&self.0.unsent).remove(&id);
                            if refused && replay {
                                if let Err(e) = self.0.host.forget_secret(&id) {
                                    self.0.host.log(&format!("could not delete an outdated key: {e}"));
                                }
                            } else if !refused {
                                if let Some(url) = returned_url {
                                    if bound_url.as_deref() != Some(url.as_str()) {
                                        if let Err(e) = self.0.host.bind_secret_url(&id, &url) {
                                            self.0
                                                .host
                                                .log(&format!("could not bind a saved key to its address: {e}"));
                                        }
                                    }
                                }
                            }
                        }
                        Err(e) => self.0.host.log(&format!("could not send a saved key to the core: {e}")),
                    }
                }
            }
            // The app is still useful without keys, so don't restart over this.
            Err(e) => self.0.host.log(&format!("could not read saved keys: {e}")),
        }
        {
            let mut inner = lock(&self.0.inner);
            if inner.generation != generation || inner.running.is_none() {
                return Err(AppError::new("internal", "The core stopped"));
            }
            inner.status.state = State::Running;
            self.0.state_tx.send_replace(State::Running);
            inner.failed_starts = 0;
            inner.status.error = None;
            inner.status.version = hello["version"].as_str().map(str::to_string);
            inner.status.home = hello["home"].as_str().map(str::to_string);
        }
        drop(guard);
        self.publish();
        Ok(())
    }

    fn receive(&self, generation: u64, frame: Frame) {
        let Frame::Line(line) = frame else {
            return self.0.host.log("dropped an oversized message from the core");
        };
        // Never log the line itself: it may carry code, chat or secrets.
        let Ok(message) = serde_json::from_slice::<RpcIncoming>(&line) else {
            return self.0.host.log(&format!(
                "ignored {} bytes of non-JSON on the core's stdout",
                line.len()
            ));
        };
        if let Some(method) = message.method {
            if message.id.is_none() {
                self.0
                    .host
                    .notification(&method, message.params.unwrap_or_else(raw_null));
            }
            return;
        }
        let Some(id) = message.id.and_then(|v| v.as_u64()) else {
            return;
        };
        let reply = {
            let mut inner = lock(&self.0.inner);
            match inner.pending.get(&id) {
                Some(p) if p.generation == generation => inner.pending.remove(&id).map(|p| p.reply),
                _ => None,
            }
        };
        if let Some(reply) = reply {
            reply.send(match message.error {
                Some(error) => Err(AppError::from_rpc(&error)),
                None => Ok(message.result.unwrap_or_else(raw_null)),
            });
        }
    }

    fn log_stderr(&self, frame: Frame) {
        let Frame::Line(line) = frame else { return };
        let text = String::from_utf8_lossy(&line);
        // Redact before truncating, so a cut can't leave part of a key behind.
        let mut text = redact(&text, &*lock(&self.0.known_secrets));
        if text.len() > MAX_LOG_LINE {
            let mut end = MAX_LOG_LINE;
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            text.truncate(end);
            text.push_str(" [truncated]");
        }
        self.0.host.log(&text);
    }

    /// Called once the child's stdout closes.
    fn exited(&self, generation: u64, exit: Arc<ChildExit>, pid: u32) {
        if lock(&self.0.inner).generation != generation {
            return; // shutdown() owns this child now
        }
        // A core that closed stdout is useless, even if the process lives on.
        kill_group(pid);
        let code = exit.wait().map(|s| s.to_string()).unwrap_or_default();
        self.crashed(generation, format!("The core stopped unexpectedly ({code})"));
    }

    fn crashed(&self, generation: u64, reason: String) {
        self.0.host.log(&reason);
        let next = {
            let mut inner = lock(&self.0.inner);
            if inner.generation != generation {
                return;
            }
            inner.running = None;
            inner.generation += 1;
            // A core that never gets as far as running counts however long each attempt took.
            if inner.status.state != State::Running {
                inner.failed_starts += 1;
            }
            let now = Instant::now();
            let window = self.0.config.restart_window;
            inner.crashes.retain(|t| now.duration_since(*t) < window);
            let previous = inner.crashes.len() as u32;
            inner.status.version = None;
            if previous >= self.0.config.max_restarts || inner.failed_starts > self.0.config.max_restarts {
                inner.status.state = State::Failed;
                self.0.state_tx.send_replace(State::Failed);
                inner.status.error = Some(AppError::new(
                    "internal",
                    "The core keeps crashing. Restart it or check the logs.",
                ));
                None
            } else {
                inner.crashes.push(now);
                inner.status.state = State::Restarting;
                self.0.state_tx.send_replace(State::Restarting);
                inner.status.restarts = previous + 1;
                inner.status.error = Some(AppError::new("internal", reason));
                Some((inner.generation, self.0.config.backoff * 2u32.pow(previous.min(6))))
            }
        };
        self.fail_pending(|g| g == generation, "The core stopped before answering");
        self.publish();
        if let Some((generation, delay)) = next {
            let this = self.clone();
            thread::spawn(move || {
                thread::sleep(delay);
                this.launch(generation);
            });
        }
    }

    fn fail_pending(&self, which: impl Fn(u64) -> bool, message: &str) {
        let failed: Vec<Pending> = {
            let mut inner = lock(&self.0.inner);
            let ids: Vec<u64> = inner
                .pending
                .iter()
                .filter_map(|(&id, p)| which(p.generation).then_some(id))
                .collect();
            ids.into_iter().filter_map(|id| inner.pending.remove(&id)).collect()
        };
        for p in failed {
            p.reply.send(Err(AppError::new("internal", message)));
        }
    }

    fn publish(&self) {
        let status = self.status();
        self.0.changed.notify_all();
        self.0.host.status(&status);
    }
}

/// Blocks on `waitpid` until the core exits, then kills its process group so any helper
/// holding stdout closes it and the reader sees EOF immediately.
fn watch(mut child: Child, exit: Arc<ChildExit>, pid: u32) {
    let status = child.wait().ok();
    kill_group(pid);
    exit.set(status);
}

/// Starts it so that `kill_group` can end it together with everything it started.
#[cfg(unix)]
fn own_group(command: &mut Command) -> &mut Command {
    command.process_group(0)
}

/// Windows follows the tree by itself. Without the flag, a console window opens beside the app.
#[cfg(windows)]
fn own_group(command: &mut Command) -> &mut Command {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW)
}

#[cfg(windows)]
fn kill_group(pid: u32) {
    // The caller still holds the process, so its number cannot belong to another one yet.
    let _ = own_group(&mut Command::new("taskkill"))
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(unix)]
fn kill_group(pid: u32) {
    // SAFETY: signalling a process group has no memory-safety requirements.
    unsafe {
        libc::killpg(pid as libc::pid_t, libc::SIGKILL);
    }
}

/// Writes on its own thread, so a core that stops reading can't block callers.
fn write_loop(mut stdin: ChildStdin, lines: Receiver<Vec<u8>>) {
    for line in lines {
        if stdin.write_all(&line).and_then(|_| stdin.flush()).is_err() {
            break;
        }
    }
}

fn read_frames(mut from: impl Read, mut handle: impl FnMut(Frame)) {
    let mut framer = LineFramer::new(MAX_LINE);
    let mut chunk = vec![0; 64 * 1024];
    loop {
        match from.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => framer.push(&chunk[..n]).into_iter().for_each(&mut handle),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
}
