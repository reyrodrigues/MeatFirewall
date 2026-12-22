use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};

use crate::{redact, AppError, Frame, LineFramer};

const MAX_LINE: usize = 64 * 1024 * 1024;
const MAX_LOG_LINE: usize = 4 * 1024;
/// Longer than any publish; it only stops a caller waiting for ever.
const UNTIMED: Duration = Duration::from_secs(24 * 3600);

/// Publishing has effects on GitHub and a chunk brief is a model call: neither has failed
/// just because it is slow.
fn untimed(method: &str) -> bool {
    method.starts_with("submit.") || method == "briefs.chunk"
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
    fn notification(&self, method: &str, params: Value);
    fn status(&self, _status: &Status) {}
    /// Already redacted.
    fn log(&self, line: &str);
    /// Saved connection keys as (connectionId, secret), re-sent on every core start.
    fn secrets(&self) -> Result<Vec<(String, String)>, AppError>;
    /// Deletes a saved key the core refused: its connection is gone or has moved.
    fn forget_secret(&self, _connection_id: &str) -> Result<(), AppError> {
        Ok(())
    }
}

type Reply = Sender<Result<Value, AppError>>;

struct Running {
    /// Dropped to close the child's stdin.
    tx: Option<Sender<Vec<u8>>>,
    child: Arc<Mutex<Child>>,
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

struct Shared {
    config: Config,
    host: Box<dyn Host>,
    inner: Mutex<Inner>,
    changed: Condvar,
    next_id: AtomicU64,
    /// Held while keys are saved and sent, so a restart can't miss or revive one.
    secrets_lock: Mutex<()>,
    known_secrets: Mutex<Vec<String>>,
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

impl Supervisor {
    pub fn new(config: Config, host: impl Host) -> Self {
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
            next_id: AtomicU64::new(1),
            secrets_lock: Mutex::new(()),
            known_secrets: Mutex::new(Vec::new()),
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

    /// A call on behalf of the webview. Host methods are refused.
    pub fn call(&self, method: &str, params: Value) -> Result<Value, AppError> {
        if method.is_empty() || method.trim_start().to_ascii_lowercase().starts_with("host.") {
            return Err(AppError::new("invalid_input", "That method is not available"));
        }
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
            lock(&self.0.known_secrets).push(s.to_string());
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
        match self.send_secret(generation, connection_id, secret, false) {
            // It crashed meanwhile; the restart will resend from the Keychain.
            Err(_) if lock(&self.0.inner).generation != generation => Ok(()),
            result => {
                lock(&self.0.unsent).remove(connection_id);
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
            let deadline = Instant::now() + grace;
            let exited = loop {
                match lock(&running.child).try_wait() {
                    Ok(Some(_)) | Err(_) => break true,
                    Ok(None) if Instant::now() >= deadline => break false,
                    Ok(None) => {}
                }
                thread::sleep(Duration::from_millis(10));
            };
            // The core leads its own process group, so this also takes gh and friends.
            kill_group(running.pid);
            if !exited {
                let _ = lock(&running.child).wait();
            }
        }
        self.fail_pending(|_| true, "The app is quitting");
    }

    /// Returns true when the core refused a replayed key.
    fn send_secret(
        &self,
        generation: u64,
        connection_id: &str,
        secret: Option<&str>,
        replay: bool,
    ) -> Result<bool, AppError> {
        let mut params = json!({ "connectionId": connection_id, "secret": secret });
        if replay {
            params["replay"] = json!(true);
        }
        self.request(generation, "host.setSecret", params, self.0.config.hello_timeout)
            .map(|reply| reply["refused"] == true)
            // The core's own message could echo the key.
            .map_err(|e| AppError::new(&e.code, "The core could not accept the key"))
    }

    fn request(&self, generation: u64, method: &str, params: Value, timeout: Duration) -> Result<Value, AppError> {
        let id = self.0.next_id.fetch_add(1, Ordering::Relaxed);
        let mut line = serde_json::to_vec(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .map_err(|e| AppError::new("internal", e.to_string()))?;
        line.push(b'\n');
        let (reply, result) = mpsc::channel();
        {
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
                    publishing: method.starts_with("submit."),
                },
            );
            let _ = tx.send(line);
        }
        match result.recv_timeout(timeout) {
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
                    let child = Arc::new(Mutex::new(child));
                    inner.running = Some(Running {
                        tx: Some(tx),
                        child: child.clone(),
                        pid,
                    });
                    (stdin, stdout, stderr, rx, child, pid)
                })
        };
        let (stdin, stdout, stderr, rx, child, pid) = match spawned {
            Ok(spawned) => spawned,
            Err(e) => return self.crashed(generation, format!("The core could not be started: {e}")),
        };
        thread::spawn(move || write_loop(stdin, rx));
        let (monitor, watched) = (self.clone(), child.clone());
        thread::spawn(move || monitor.watch(generation, watched, pid));
        let logger = self.clone();
        thread::spawn(move || read_frames(stderr, |frame| logger.log_stderr(frame)));
        let reader = self.clone();
        thread::spawn(move || {
            read_frames(stdout, |frame| reader.receive(generation, frame));
            reader.exited(generation, child, pid);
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
        let hello = self.request(generation, "core.hello", json!({}), self.0.config.hello_timeout)?;
        let guard = lock(&self.0.secrets_lock);
        match self.0.host.secrets() {
            Ok(secrets) => {
                for (id, secret) in secrets {
                    lock(&self.0.known_secrets).push(secret.clone());
                    let replay = !lock(&self.0.unsent).contains(&id);
                    match self.send_secret(generation, &id, Some(&secret), replay) {
                        Ok(refused) => {
                            lock(&self.0.unsent).remove(&id);
                            if refused && replay {
                                if let Err(e) = self.0.host.forget_secret(&id) {
                                    self.0.host.log(&format!("could not delete an outdated key: {e}"));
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
        let Ok(mut message) = serde_json::from_slice::<Value>(&line) else {
            return self.0.host.log(&format!(
                "ignored {} bytes of non-JSON on the core's stdout",
                line.len()
            ));
        };
        if let Some(method) = message["method"].as_str().map(str::to_string) {
            if message.get("id").is_none() {
                self.0.host.notification(&method, message["params"].take());
            }
            return;
        }
        let Some(id) = message["id"].as_u64() else { return };
        let reply = {
            let mut inner = lock(&self.0.inner);
            match inner.pending.get(&id) {
                Some(p) if p.generation == generation => inner.pending.remove(&id).map(|p| p.reply),
                _ => None,
            }
        };
        if let Some(reply) = reply {
            let _ = reply.send(match message.get("error").filter(|e| !e.is_null()) {
                Some(error) => Err(AppError::from_rpc(error)),
                None => Ok(message["result"].take()),
            });
        }
    }

    fn log_stderr(&self, frame: Frame) {
        let Frame::Line(line) = frame else { return };
        let text = String::from_utf8_lossy(&line);
        // Redact before truncating, so a cut can't leave part of a key behind.
        let mut text = redact(&text, &lock(&self.0.known_secrets));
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

    /// A helper process can keep stdout open after the core dies. Killing the group
    /// closes it, so the reader still sees the end.
    fn watch(&self, generation: u64, child: Arc<Mutex<Child>>, pid: u32) {
        while lock(&self.0.inner).generation == generation {
            if !matches!(lock(&child).try_wait(), Ok(None)) {
                return kill_group(pid);
            }
            thread::sleep(Duration::from_millis(100));
        }
    }

    /// Called once the child's stdout closes.
    fn exited(&self, generation: u64, child: Arc<Mutex<Child>>, pid: u32) {
        if lock(&self.0.inner).generation != generation {
            return; // shutdown() owns this child now
        }
        // A core that closed stdout is useless, even if the process lives on.
        kill_group(pid);
        let code = lock(&child).wait().ok().map(|s| s.to_string()).unwrap_or_default();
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
                inner.status.error = Some(AppError::new(
                    "internal",
                    "The core keeps crashing. Restart it or check the logs.",
                ));
                None
            } else {
                inner.crashes.push(now);
                inner.status.state = State::Restarting;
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
        let mut inner = lock(&self.0.inner);
        inner.pending.retain(|_, p| {
            let fail = which(p.generation);
            if fail {
                let _ = p.reply.send(Err(AppError::new("internal", message)));
            }
            !fail
        });
    }

    fn publish(&self) {
        let status = self.status();
        self.0.changed.notify_all();
        self.0.host.status(&status);
    }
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
