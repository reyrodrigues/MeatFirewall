//! Runs the speech helper (`listen/main.swift`, or `listen-portable` on Windows and Linux) while the window wants to hear something.
//! What was said goes only to the webview: never to the log, the core or a file.
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};

use mf_supervisor::AppError;
use serde_json::{json, Value};

pub const EVENT: &str = "voice://event";

#[derive(Default)]
struct Running {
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
    pub fn start(&self, ask: bool, device: Option<&str>, words: &[String], emit: impl Fn(Value) + Send + 'static) -> Result<(), AppError> {
        let program = program().ok_or_else(|| AppError::new("internal", "No speech helper"))?;
        let mut command = Command::new(program);
        if let Some(device) = device {
            command.args(["--device", device]);
        }
        self.start_program(command, ask, words, emit)
    }

    fn start_program(&self, mut command: Command, ask: bool, words: &[String], emit: impl Fn(Value) + Send + 'static) -> Result<(), AppError> {
        let mut running = self.lock();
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
            let _ = writeln!(stdin, "{}", json!({ "words": words }));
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
        let out = Command::new(program().ok_or_else(failed)?)
            .arg("--list")
            .stdin(Stdio::null())
            .output()
            .map_err(|_| failed())?;
        let mut found: Value = serde_json::from_slice(&out.stdout).map_err(|_| failed())?;
        Ok(found["devices"].take())
    }

    pub fn stop(&self) {
        end(&mut self.lock());
    }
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
    use std::time::Duration;

    fn start(voice: &Voice, script: &str) -> Receiver<Value> {
        let (tx, rx) = channel();
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script, "sh"]);
        voice
            .start_program(command, true, &["AuthGuard".into()], move |e| drop(tx.send(e)))
            .unwrap();
        rx
    }
    const SOON: Duration = Duration::from_secs(5);

    #[test]
    fn passes_events_on_and_says_when_it_ended() {
        let voice = Voice::default();
        let rx = start(&voice, r#"read l; echo not json; echo "{\"type\":\"utterance\",\"text\":\"$1\",\"got\":$l}""#);
        let said = rx.recv_timeout(SOON).unwrap();
        assert_eq!(said["text"], "--ask");
        assert_eq!(said["got"]["words"][0], "AuthGuard");
        assert_eq!(rx.recv_timeout(SOON).unwrap()["type"], "ended");
        assert!(voice.lock().child.is_none());
    }

    #[test]
    fn stopping_kills_it_and_nothing_more_arrives() {
        let voice = Voice::default();
        let rx = start(&voice, r#"echo '{"type":"state"}'; exec sleep 30"#);
        rx.recv_timeout(SOON).unwrap();
        voice.stop();
        // The sender is dropped with the reader: no "ended" for a stop the window asked for.
        assert!(rx.recv_timeout(SOON).is_err());
        let next = start(&voice, r#"echo '{"type":"state"}'; exec sleep 30"#);
        assert_eq!(next.recv_timeout(SOON).unwrap()["type"], "state");
        voice.stop();
    }
}
