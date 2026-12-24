use std::path::Path;

use sherpa_onnx::{OfflineRecognizer, OfflineRecognizerConfig};

/// The words of the commands (src/voice/spoken.ts), which are rare in the model's audiobooks.
const COMMANDS: &[&str] = &[
    "next chunk",
    "previous chunk",
    "chunk",
    "skip",
    "open",
    "go back",
    "next step",
    "next file",
    "previous file",
    "pause",
    "resume autopilot",
    "autopilot",
    "approve",
    "request changes",
    "publish",
    "confirm",
    "cancel",
    "save",
    "scroll down",
    "scroll up",
];

pub struct Recogniser(OfflineRecognizer);

impl Recogniser {
    pub fn open(folder: &Path) -> Option<Self> {
        let path = |name: &str| Some(folder.join(name).to_str()?.to_owned());
        let mut config = OfflineRecognizerConfig::default();
        config.model_config.transducer.encoder = path("encoder-epoch-99-avg-1.int8.onnx");
        config.model_config.transducer.decoder = path("decoder-epoch-99-avg-1.int8.onnx");
        config.model_config.transducer.joiner = path("joiner-epoch-99-avg-1.int8.onnx");
        config.model_config.tokens = path("tokens.txt");
        config.model_config.modeling_unit = Some("bpe".into());
        config.model_config.bpe_vocab = path(crate::model::VOCABULARY);
        config.model_config.num_threads =
            std::thread::available_parallelism().map_or(1, |n| (n.get() / 2).clamp(1, 4)) as i32;
        // The only one that listens out for words.
        config.decoding_method = Some("modified_beam_search".into());
        // Measured with five voices: weaker hints change little, stronger ones make it stutter.
        config.max_active_paths = 8;
        config.hotwords_score = 4.0;
        OfflineRecognizer::create(&config).map(Self)
    }

    pub fn text(&self, rate: u32, audio: &[f32], hotwords: &str) -> String {
        let stream = self.0.create_stream_with_hotwords(hotwords);
        stream.accept_waveform(rate as i32, audio);
        self.0.decode(&stream);
        stream.get_result().map(|r| tidy(&r.text)).unwrap_or_default()
    }
}

/// The model knows capital letters only.
pub fn hints(names: &[String]) -> String {
    let spelled = |s: &str| s.chars().all(|c| c.is_ascii_alphabetic() || c == ' ');
    let names = names
        .iter()
        .map(String::as_str)
        .filter(|n| spelled(n) && !n.trim().is_empty());
    COMMANDS
        .iter()
        .copied()
        .chain(names)
        .map(str::to_ascii_uppercase)
        .collect::<Vec<_>>()
        .join("/")
}

/// "I THINK SO" to "I think so".
fn tidy(text: &str) -> String {
    let lower = text.trim().to_lowercase();
    let words = lower.split_whitespace().map(|w| {
        if w == "i" || w.starts_with("i'") {
            w.replacen('i', "I", 1)
        } else {
            w.into()
        }
    });
    let mut out = words.collect::<Vec<_>>().join(" ");
    if let Some(first) = out.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hints_leave_out_what_the_model_cannot_spell() {
        let hints = hints(&["auth guard".into(), "utf8".into(), "café".into(), " ".into()]);
        assert!(
            hints.starts_with("NEXT CHUNK/") && hints.ends_with("/SCROLL UP/AUTH GUARD"),
            "{hints}"
        );
    }

    #[test]
    fn capitals_become_a_sentence() {
        assert_eq!(tidy(" WHY DID I'LL  AND I SKIP "), "Why did I'll and I skip");
        assert_eq!(tidy("É"), "é");
        assert_eq!(tidy(""), "");
    }
}
