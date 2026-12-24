//! The speech model: k2-fsa's small English zipformer, Apache-2.0, 28 MB. Pinned to one revision,
//! and SHA-256 verified on download and on every startup check.
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};

const FROM: &str = "https://huggingface.co/csukuangfj/sherpa-onnx-zipformer-small-en-2023-06-26/resolve/e8add5377a6cb7b629b5a0e08d6afe7a73442814";
const FILES: [(&str, u64, &str); 4] = [
    (
        "encoder-epoch-99-avg-1.int8.onnx",
        26_015_366,
        "3a6ac78a31cc2c60ca8c1e2e2f43c878fbbcaf051ada4900e0a42ef8ba53d375",
    ),
    (
        "decoder-epoch-99-avg-1.int8.onnx",
        1_307_236,
        "f462ab9189ba6f9b2658774e6bf3d651913de54a3833655dc5e093e2f5e4c2b6",
    ),
    (
        "joiner-epoch-99-avg-1.int8.onnx",
        259_335,
        "6b183b6ec656e4d3ca6b86d0aeca992dac14df80aae6b416d7c068d0ff2bd4d7",
    ),
    (
        "tokens.txt",
        5_048,
        "49e3c2646595fd907228b3c6787069658f67b17377c60aeb8619c4551b2316fb",
    ),
];
/// Made here from tokens.txt: how to spell a hint in the model's pieces.
pub const VOCABULARY: &str = "bpe.vocab";

pub fn folder() -> Option<PathBuf> {
    let set = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    let data = if cfg!(windows) {
        set("LOCALAPPDATA")
    } else {
        set("XDG_DATA_HOME").or_else(|| Some(set("HOME")?.join(".local/share")))
    };
    Some(data?.join("dev.meatfirewall.app").join("speech-model-1"))
}

fn verified(place: &Path, size: u64, hash: &str) -> bool {
    if !fs::metadata(place).is_ok_and(|m| m.is_file() && m.len() == size) {
        return false;
    }
    let Ok(mut file) = fs::File::open(place) else {
        return false;
    };
    let (mut digest, mut buffer, mut total) = (Sha256::new(), vec![0u8; 64 * 1024], 0u64);
    loop {
        let Ok(n) = file.read(&mut buffer) else {
            return false;
        };
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > size {
            return false;
        }
        digest.update(&buffer[..n]);
    }
    if total != size {
        return false;
    }
    let got: String = digest.finalize().iter().map(|b| format!("{b:02x}")).collect();
    got == hash
}

pub fn installed(folder: &Path) -> bool {
    let whole = |(name, size, hash): &(&str, u64, &str)| verified(&folder.join(name), *size, hash);
    FILES.iter().all(whole) && (folder.join(VOCABULARY).exists() || write_vocabulary(folder).is_ok())
}

pub fn fetch(folder: &Path) -> Result<(), String> {
    fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(20)))
        .timeout_recv_body(Some(Duration::from_secs(600)))
        .build()
        .into();
    for (name, size, hash) in FILES {
        let place = folder.join(name);
        if verified(&place, size, hash) {
            continue;
        }
        let answer = agent.get(format!("{FROM}/{name}")).call().map_err(|e| e.to_string())?;
        save(answer.into_body().into_reader(), &place, size, hash)?;
    }
    write_vocabulary(folder)
}

/// A file only gets its name once it is whole and the right one.
fn save(from: impl Read, place: &Path, size: u64, hash: &str) -> Result<(), String> {
    // Two helpers may be fetching at once, for a moment.
    let part = place.with_extension(format!("{}.part", std::process::id()));
    let result = (|| {
        let (mut file, mut digest, mut total) = (fs::File::create(&part).map_err(|e| e.to_string())?, Sha256::new(), 0);
        let (mut from, mut buffer) = (from.take(size + 1), vec![0; 64 * 1024]);
        loop {
            let n = from.read(&mut buffer).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            total += n as u64;
            digest.update(&buffer[..n]);
            file.write_all(&buffer[..n]).map_err(|e| e.to_string())?;
        }
        let got: String = digest.finalize().iter().map(|b| format!("{b:02x}")).collect();
        if total != size || got != hash {
            return Err("it is not the file that was expected".to_owned());
        }
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        fs::rename(&part, place).map_err(|e| e.to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&part);
    }
    result
}

/// The model comes without the scores of its pieces, but lists them most used first, and that is
/// enough to choose between spellings: a piece's score falls with its place in the list. These numbers
/// spelled all of 127 words the way the model itself does.
fn vocabulary(tokens: &str) -> String {
    let pieces = tokens
        .lines()
        .filter_map(|l| l.rsplit_once(' '))
        .filter(|(piece, _)| !piece.starts_with(['<', '#']));
    pieces
        .enumerate()
        .map(|(i, (piece, _))| format!("{piece}\t{:.4}\n", -((i + 10) as f32).ln() - 2.0))
        .collect()
}

fn write_vocabulary(folder: &Path) -> Result<(), String> {
    let tokens = fs::read_to_string(folder.join("tokens.txt")).map_err(|e| e.to_string())?;
    fs::write(folder.join(VOCABULARY), vocabulary(&tokens)).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wrong_or_cut_off_file_is_not_kept() {
        let dir = std::env::temp_dir().join(format!("mf-listen-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let place = dir.join("a.onnx");
        let hash = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
        assert!(save(&b"hell"[..], &place, 5, hash).is_err());
        assert!(save(&b"jello"[..], &place, 5, hash).is_err());
        assert!(save(&b"hello!"[..], &place, 5, hash).is_err());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        save(&b"hello"[..], &place, 5, hash).unwrap();
        assert_eq!(fs::read(&place).unwrap(), b"hello");
        assert!(verified(&place, 5, hash));
        // Swapping in a same-size file with different bytes fails verification.
        fs::write(&place, b"jello").unwrap();
        assert!(!verified(&place, 5, hash));
        assert!(!installed(&dir));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn pieces_keep_their_order() {
        assert_eq!(
            vocabulary("<blk> 0\nS 3\n▁THE 4\n#0 500\n"),
            "S\t-4.3026\n▁THE\t-4.3979\n"
        );
    }
}
