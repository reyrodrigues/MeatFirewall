//! Runs the speech helper (`listen/main.swift`, or `listen-portable` on Windows and Linux) while the window wants to hear something.
//! What was said goes only to the webview: never to the log, the core or a file.
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use mf_supervisor::AppError;
use serde_json::{json, Value};

pub const EVENT: &str = "voice://event";

#[derive(Default)]
struct Running {
    /// The newest start or stop the window sent. Commands run on several threads, so an older one can arrive after it.
    turn: u64,
    /// Lines from an earlier helper are dropped.
    generation: u64,
    child: Option<Child>,
}

#[derive(Clone, Default)]
pub struct Voice(Arc<Mutex<Running>>);

fn program() -> Option<PathBuf> {
    Some(std::env::current_exe().ok()?.parent()?.join(format!("meatfirewall-listen{}", std::env::consts::EXE_SUFFIX)))
}

impl Voice {
    fn lock(&self) -> MutexGuard<'_, Running> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// `ask` may show the microphone prompt, so it is only for something the person clicked.
    pub fn start(&self, turn: u64, ask: bool, device: Option<&str>, words: &[String], emit: impl Fn(Value) + Send + 'static) -> Result<(), AppError> {
        let program = program().ok_or_else(|| AppError::new("internal", "No speech helper"))?;
        let mut command = Command::new(program);
        // An id is never an option for the helper: "--ask" would show the prompt.
        if let Some(device) = device.filter(|d| !d.starts_with('-')) {
            command.args(["--device", device]);
        }
        self.start_program(turn, command, ask, words, emit)
    }

    fn start_program(&self, turn: u64, mut command: Command, ask: bool, words: &[String], emit: impl Fn(Value) + Send + 'static) -> Result<(), AppError> {
        let mut running = self.lock();
        if turn <= running.turn {
            return Ok(());
        }
        running.turn = turn;
        end(&mut running);
        if ask {
            command.arg("--ask");
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| AppError::new("internal", format!("The speech helper did not start: {e}")))?;
        if let Some(stdin) = child.stdin.as_mut() {
            // It exits when this pipe closes, so it cannot outlive the app.
            write_words(stdin, words);
        }
        let stdout = child.stdout.take();
        let generation = running.generation;
        running.child = Some(child);
        drop(running);

        let voice = self.clone();
        std::thread::spawn(move || {
            for line in stdout.into_iter().flat_map(|s| BufReader::new(s).lines()).map_while(Result::ok) {
                let Ok(event) = serde_json::from_str::<Value>(&line) else { continue };
                if voice.lock().generation != generation {
                    return;
                }
                emit(event);
            }
            let mut running = voice.lock();
            if running.generation == generation {
                end(&mut running);
                drop(running);
                emit(json!({ "type": "ended" }));
            }
        });
        Ok(())
    }

    /// The connected microphones. Opens none of them.
    pub fn devices() -> Result<Value, AppError> {
        let failed = || AppError::new("internal", "The microphones could not be listed");
        let mut child = Command::new(program().ok_or_else(failed)?)
            .arg("--list")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| failed())?;
        // Its one line fits the pipe, so it can finish without being read.
        let patience = Instant::now() + Duration::from_secs(5);
        while child.try_wait().map_err(|_| failed())?.is_none() {
            if Instant::now() > patience {
                let _ = child.kill();
                let _ = child.wait();
                return Err(failed());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let mut found: Value = child.stdout.take().and_then(|out| serde_json::from_reader(out).ok()).ok_or_else(failed)?;
        Ok(found["devices"].take())
    }

    /// Updates vocabulary hints on the running helper's stdin without respawning it.
    pub fn words(&self, words: &[String]) {
        let mut running = self.lock();
        if let Some(stdin) = running.child.as_mut().and_then(|c| c.stdin.as_mut()) {
            write_words(stdin, words);
        }
    }

    /// Also when it arrives before the start it is meant for, which is then too old to run.
    pub fn stop(&self, turn: u64) {
        let mut running = self.lock();
        if turn > running.turn {
            running.turn = turn;
            end(&mut running);
        }
    }

    /// The window is gone or loading again, or the app is quitting.
    pub fn close(&self) {
        end(&mut self.lock());
    }
}

fn write_words(stdin: &mut ChildStdin, words: &[String]) {
    let _ = writeln!(stdin, "{}", json!({ "words": words }));
    let _ = stdin.flush();
}

fn end(running: &mut Running) {
    running.generation += 1;
    if let Some(mut child) = running.child.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{channel, Receiver};

    fn start(voice: &Voice, turn: u64, script: &str) -> Receiver<Value> {
        let (tx, rx) = channel();
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script, "sh"]);
        voice
            .start_program(turn, command, true, &["AuthGuard".into()], move |e| drop(tx.send(e)))
            .unwrap();
        rx
    }
    const SOON: Duration = Duration::from_secs(5);

    #[test]
    fn passes_events_on_and_says_when_it_ended() {
        let voice = Voice::default();
        let rx = start(&voice, 1, r#"read l; echo not json; echo "{\"type\":\"utterance\",\"text\":\"$1\",\"got\":$l}""#);
        let said = rx.recv_timeout(SOON).unwrap();
        assert_eq!(said["text"], "--ask");
        assert_eq!(said["got"]["words"][0], "AuthGuard");
        assert_eq!(rx.recv_timeout(SOON).unwrap()["type"], "ended");
        assert!(voice.lock().child.is_none());
    }

    #[test]
    fn stopping_kills_it_and_nothing_more_arrives() {
        let voice = Voice::default();
        let rx = start(&voice, 1, r#"echo '{"type":"state"}'; exec sleep 30"#);
        rx.recv_timeout(SOON).unwrap();
        voice.stop(2);
        // The sender is dropped with the reader: no "ended" for a stop the window asked for.
        assert!(rx.recv_timeout(SOON).is_err());
        let next = start(&voice, 3, r#"echo '{"type":"state"}'; exec sleep 30"#);
        assert_eq!(next.recv_timeout(SOON).unwrap()["type"], "state");
        voice.stop(4);
    }

    #[test]
    fn a_start_that_arrives_after_its_stop_does_not_open_the_microphone() {
        let voice = Voice::default();
        voice.stop(2);
        let late = start(&voice, 1, "exec sleep 30");
        assert!(voice.lock().child.is_none());
        assert!(late.recv_timeout(SOON).is_err());
        // Nor does a late stop end what was started after it.
        let _rx = start(&voice, 4, "exec sleep 30");
        voice.stop(3);
        assert!(voice.lock().child.is_some());
        voice.close();
        assert!(voice.lock().child.is_none());
    }

    #[test]
    fn updates_words_over_stdin_without_restarting_and_ignores_when_idle() {
        let voice = Voice::default();
        // Calling words() when nothing is running is a harmless no-op.
        voice.words(&["Ignored".into()]);

        let rx = start(&voice, 1, r#"while read l; do echo "{\"type\":\"words\",\"got\":$l}"; done"#);
        let first = rx.recv_timeout(SOON).unwrap();
        assert_eq!(first["got"]["words"], json!(["AuthGuard"]));

        voice.words(&["FileList".into(), "DiffPane".into()]);
        let second = rx.recv_timeout(SOON).unwrap();
        assert_eq!(second["got"]["words"], json!(["FileList", "DiffPane"]));
        voice.stop(2);
    }
}
