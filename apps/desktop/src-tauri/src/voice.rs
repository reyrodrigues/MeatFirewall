//! Runs the speech helper (`listen/main.swift`, or `listen-portable` on Windows and Linux) while the window wants to hear something.
//! What was said goes only to the webview: never to the log, the core or a file.
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use mf_supervisor::AppError;
use serde_json::{json, Value};

pub const EVENT: &str = "voice://event";

struct WordsSlot {
    pending: Option<Vec<u8>>,
    pending_finish: bool,
    finished: bool,
    closed: bool,
}

/// Coalesces vocabulary updates onto a dedicated writer thread so `voice_words` never blocks
/// the main thread or voice mutex if the helper is not reading stdin yet (e.g. while preparing).
struct WordsWriter {
    slot: Mutex<WordsSlot>,
    ready: Condvar,
}

impl WordsWriter {
    fn start(mut stdin: ChildStdin, initial: &[String]) -> Arc<Self> {
        let writer = Arc::new(Self {
            slot: Mutex::new(WordsSlot {
                pending: Some(encode_words(initial)),
                pending_finish: false,
                finished: false,
                closed: false,
            }),
            ready: Condvar::new(),
        });
        let thread_writer = writer.clone();
        std::thread::spawn(move || loop {
            let next = {
                let mut slot = thread_writer.slot.lock().unwrap_or_else(|e| e.into_inner());
                while slot.pending.is_none() && !slot.pending_finish && !slot.closed {
                    slot = thread_writer.ready.wait(slot).unwrap_or_else(|e| e.into_inner());
                }
                if slot.closed {
                    break;
                }
                if let Some(line) = slot.pending.take() {
                    line
                } else {
                    slot.pending_finish = false;
                    b"{\"finish\":true}\n".to_vec()
                }
            };
            if stdin.write_all(&next).and_then(|()| stdin.flush()).is_err() {
                break;
            }
        });
        writer
    }

    fn send(&self, words: &[String]) {
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if !slot.closed && !slot.finished {
            slot.pending = Some(encode_words(words));
            self.ready.notify_one();
        }
    }

    fn finish(&self) {
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if !slot.closed && !slot.finished {
            slot.finished = true;
            slot.pending_finish = true;
            self.ready.notify_one();
        }
    }

    fn close(&self) {
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        slot.pending = None;
        slot.pending_finish = false;
        slot.closed = true;
        self.ready.notify_one();
    }
}

const MAX_WORDS: usize = 500;
const MAX_WORD_LEN: usize = 120;

fn bound_words(words: &[String]) -> Vec<String> {
    words
        .iter()
        .take(MAX_WORDS)
        .map(|w| w.chars().take(MAX_WORD_LEN).collect())
        .collect()
}

fn encode_words(words: &[String]) -> Vec<u8> {
    let bounded = bound_words(words);
    let mut line = serde_json::to_vec(&json!({ "words": bounded })).unwrap_or_default();
    line.push(b'\n');
    line
}

#[derive(Default)]
struct Running {
    /// The newest start or stop the window sent. Commands run on several threads, so an older one can arrive after it.
    turn: u64,
    /// Lines from an earlier helper are dropped.
    generation: u64,
    /// Bumped on page reload / app exit so queued `voice_start` closures cannot reopen the mic.
    close_epoch: u64,
    child: Option<Child>,
    words: Option<Arc<WordsWriter>>,
}

#[derive(Clone, Default)]
pub struct Voice(Arc<Mutex<Running>>);

fn program() -> Option<PathBuf> {
    Some(
        std::env::current_exe()
            .ok()?
            .parent()?
            .join(format!("meatfirewall-listen{}", std::env::consts::EXE_SUFFIX)),
    )
}

impl Voice {
    fn lock(&self) -> MutexGuard<'_, Running> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn close_epoch(&self) -> u64 {
        self.lock().close_epoch
    }

    /// `ask` may show the microphone prompt, so it is only for something the person clicked.
    pub fn start(
        &self,
        turn: u64,
        epoch: u64,
        ask: bool,
        device: Option<&str>,
        words: &[String],
        emit: impl Fn(Value) + Send + 'static,
    ) -> Result<(), AppError> {
        let program = program().ok_or_else(|| AppError::new("internal", "No speech helper"))?;
        let mut command = Command::new(program);
        // An id is never an option for the helper: "--ask" would show the prompt.
        if let Some(device) = device.filter(|d| !d.starts_with('-')) {
            command.args(["--device", device]);
        }
        self.start_program(turn, epoch, command, ask, words, emit)
    }

    fn start_program(
        &self,
        turn: u64,
        epoch: u64,
        mut command: Command,
        ask: bool,
        words: &[String],
        emit: impl Fn(Value) + Send + 'static,
    ) -> Result<(), AppError> {
        let mut running = self.lock();
        if running.close_epoch != epoch || turn <= running.turn {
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
        // The writer thread owns stdin until end(); closing it lets the helper see EOF if the app exits.
        let writer = child.stdin.take().map(|stdin| WordsWriter::start(stdin, words));
        let stdout = child.stdout.take();
        let generation = running.generation;
        running.child = Some(child);
        running.words = writer;
        drop(running);

        let voice = self.clone();
        std::thread::spawn(move || {
            for line in stdout
                .into_iter()
                .flat_map(|s| BufReader::new(s).lines())
                .map_while(Result::ok)
            {
                let Ok(event) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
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
        let mut found: Value = child
            .stdout
            .take()
            .and_then(|out| serde_json::from_reader(out).ok())
            .ok_or_else(failed)?;
        Ok(found["devices"].take())
    }

    /// Updates vocabulary hints on the running helper without respawning or blocking on stdin.
    pub fn words(&self, words: &[String]) {
        let running = self.lock();
        if let Some(writer) = running.words.as_ref() {
            writer.send(words);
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

    /// Closes the microphone but lets it say the last words. It then ends by itself.
    pub fn finish(&self, turn: u64) {
        let mut running = self.lock();
        if turn > running.turn {
            running.turn = turn;
            if let Some(writer) = running.words.as_ref() {
                writer.finish();
            }
        }
    }

    /// The window is gone or loading again, or the app is quitting.
    pub fn close(&self) {
        let mut running = self.lock();
        running.close_epoch += 1;
        end(&mut running);
    }
}

fn end(running: &mut Running) {
    running.generation += 1;
    if let Some(writer) = running.words.take() {
        writer.close();
    }
    if let Some(mut child) = running.child.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::mpsc::{channel, Receiver};

    fn start(voice: &Voice, turn: u64, script: &str) -> Receiver<Value> {
        let (tx, rx) = channel();
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script, "sh"]);
        let epoch = voice.close_epoch();
        voice
            .start_program(turn, epoch, command, true, &["AuthGuard".into()], move |e| {
                drop(tx.send(e))
            })
            .unwrap();
        rx
    }
    const SOON: Duration = Duration::from_secs(5);

    #[test]
    fn passes_events_on_and_says_when_it_ended() {
        let voice = Voice::default();
        let rx = start(
            &voice,
            1,
            r#"read l; echo not json; echo "{\"type\":\"utterance\",\"text\":\"$1\",\"got\":$l}""#,
        );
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
    fn finishing_waits_for_the_last_words() {
        let voice = Voice::default();
        let rx = start(
            &voice,
            1,
            r#"read l; echo '{"type":"state"}'; read l; echo "{\"type\":\"utterance\",\"got\":$l}""#,
        );
        rx.recv_timeout(SOON).unwrap();
        voice.finish(2);
        assert_eq!(rx.recv_timeout(SOON).unwrap()["got"]["finish"], true);
        assert_eq!(rx.recv_timeout(SOON).unwrap()["type"], "ended");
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

        let rx = start(
            &voice,
            1,
            r#"while read l; do echo "{\"type\":\"words\",\"got\":$l}"; done"#,
        );
        let first = rx.recv_timeout(SOON).unwrap();
        assert_eq!(first["got"]["words"], json!(["AuthGuard"]));

        voice.words(&["FileList".into(), "DiffPane".into()]);
        let second = rx.recv_timeout(SOON).unwrap();
        assert_eq!(second["got"]["words"], json!(["FileList", "DiffPane"]));
        voice.stop(2);
    }

    #[test]
    fn words_never_blocks_when_helper_is_not_reading_stdin() {
        let voice = Voice::default();
        let _rx = start(&voice, 1, "exec sleep 30");
        let big: Vec<String> = (0..250).map(|i| format!("LongSymbolNameNumber{i:04}")).collect();
        let started = Instant::now();
        // Exceeds the 64 KB pipe buffer many times over if written synchronously.
        for _ in 0..30 {
            voice.words(&big);
        }
        assert!(started.elapsed() < Duration::from_secs(1), "words() blocked");
        voice.stop(2);
        assert!(started.elapsed() < Duration::from_secs(2), "stop() blocked");
    }

    #[test]
    fn queued_start_from_before_close_never_opens_microphone() {
        let voice = Voice::default();
        let stale_epoch = voice.close_epoch();
        voice.close();
        let (tx, rx) = channel();
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "exec sleep 30", "sh"]);
        voice
            .start_program(99, stale_epoch, command, false, &[], move |e| drop(tx.send(e)))
            .unwrap();
        assert!(voice.lock().child.is_none());
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
    }
}
