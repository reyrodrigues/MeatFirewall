//! Turns speech into text on Windows and Linux, for the review window (plan §4.10). It takes the
//! same arguments and prints the same lines as the Mac's `listen/main.swift`; see there.
//!
//! sherpa-onnx does the work on this computer: no audio and no text leaves it, and none of it is
//! written anywhere. The only thing it ever fetches is its model, once, after a click (`--ask`).
//!
//!   --model <dir>  where the model is, instead of this person's data folder (tests)
#![cfg_attr(windows, windows_subsystem = "windows")]
mod microphone;
mod model;
mod phrases;
mod recogniser;

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use microphone::Heard;
use phrases::{Phrases, Step};
use recogniser::Recogniser;
use serde_json::{json, Value};

pub struct Failure(pub &'static str, pub String);

fn emit(event: Value) {
    let mut out = std::io::stdout().lock();
    // Nobody is reading any more: the app is gone.
    if writeln!(out, "{event}").and_then(|()| out.flush()).is_err() {
        std::process::exit(0);
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let value = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    if args.iter().any(|a| a == "--list") {
        return emit(json!({ "type": "devices", "devices": microphone::list() }));
    }
    let ask = args.iter().any(|a| a == "--ask");
    let folder = value("--model").map(PathBuf::from);
    if let Err(Failure(code, message)) = listen(ask, folder, value("--file"), value("--device")) {
        emit(json!({ "type": "error", "code": code, "message": message }));
        std::process::exit(1);
    }
}

fn listen(ask: bool, folder: Option<PathBuf>, file: Option<String>, device: Option<String>) -> Result<(), Failure> {
    let hotwords: Arc<Mutex<Arc<str>>> = Arc::new(Mutex::new(recogniser::hints(&[]).into()));
    let (first_words, got_words) = sync_channel(1);
    let from_file = file.is_some();
    // About 20 s of sound: enough for a slow start, and bounded if the model ever hangs.
    let (send, sound) = sync_channel(500);
    let last = send.clone();
    let names = hotwords.clone();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if message["finish"] == true {
                // People let go of the key on the last syllable.
                std::thread::sleep(Duration::from_millis(250));
                let _ = last.send(Heard::Finish);
            }
            let Some(list) = message["words"].as_array() else {
                continue;
            };
            let words: Vec<String> = list.iter().filter_map(|w| w.as_str().map(str::to_owned)).collect();
            *names.lock().unwrap() = recogniser::hints(&words).into();
            let _ = first_words.try_send(());
        }
        // The end of stdin: the app is gone.
        if !from_file {
            std::process::exit(0);
        }
    });

    let folder = folder
        .or_else(model::folder)
        .ok_or_else(|| Failure("model", "There is no folder to keep the speech model in.".into()))?;
    if !model::installed(&folder) {
        if !ask {
            return Err(Failure("model", "The speech model is not on this computer yet.".into()));
        }
        emit(json!({ "type": "state", "state": "preparing" }));
        model::fetch(&folder).map_err(|e| Failure("model", format!("The speech model could not be fetched: {e}")))?;
    }
    let recogniser =
        Recogniser::open(&folder).ok_or_else(|| Failure("model", "The speech model could not be opened.".into()))?;

    if let Some(path) = file {
        let _ = got_words.recv_timeout(Duration::from_secs(2));
        let wave =
            sherpa_onnx::Wave::read(&path).ok_or_else(|| Failure("microphone", "Unreadable recording.".into()))?;
        let rate = wave.sample_rate() as u32;
        let samples = wave.samples().to_vec();
        std::thread::spawn(move || {
            for part in samples.chunks(rate as usize / 25) {
                if send.send(Heard::Sound(part.to_vec())).is_err() {
                    return;
                }
            }
            let _ = send.send(Heard::Finish);
        });
        emit(json!({ "type": "state", "state": "listening" }));
        hear(&recogniser, rate, &sound, &hotwords);
        return Ok(());
    }
    loop {
        // One that is unplugged gives way to the system's choice, and is used again once it is back.
        let (stream, rate) = microphone::open(device.as_deref(), send.clone())?;
        emit(json!({ "type": "state", "state": "listening" }));
        let finished = hear(&recogniser, rate, &sound, &hotwords);
        drop(stream);
        if finished {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(500));
        while sound.try_recv().is_ok() {}
    }
}

/// Returns when the sound ends or the microphone goes away: true when the app asked for the end.
fn hear(recogniser: &Recogniser, rate: u32, sound: &Receiver<Heard>, hotwords: &Mutex<Arc<str>>) -> bool {
    let mut phrases = Phrases::new(rate);
    let mut shown = String::new();
    let mut take = |step: Step| match step {
        Step::Said(audio) => {
            shown.clear();
            let hints = Arc::clone(&hotwords.lock().unwrap());
            let text = recogniser.text(rate, audio, &hints);
            if !text.is_empty() {
                emit(json!({ "type": "utterance", "text": text }));
            }
        }
        Step::SoFar(audio) => {
            let hints = Arc::clone(&hotwords.lock().unwrap());
            let text = recogniser.text(rate, audio, &hints);
            if !text.is_empty() && text != shown {
                emit(json!({ "type": "partial", "text": text }));
                shown = text;
            }
        }
    };
    let finished = loop {
        match sound.recv_timeout(Duration::from_secs(5)) {
            Ok(Heard::Sound(samples)) => phrases.push(&samples, &mut take),
            // A quiet microphone still sends silence; none at all is one that stopped.
            Ok(Heard::Lost) | Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break false,
            Ok(Heard::Finish) => break true,
        }
    };
    phrases.end(&mut take);
    finished
}
