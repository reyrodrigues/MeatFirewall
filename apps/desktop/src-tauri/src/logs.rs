//! Size-capped log file for the core's stderr. Lines arrive already redacted.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BYTES: u64 = 2 * 1024 * 1024;

struct OpenLog {
    file: File,
    bytes: u64,
}

pub struct Log {
    path: PathBuf,
    max_bytes: u64,
    state: Mutex<Option<OpenLog>>,
}

impl Log {
    pub fn new(dir: &Path) -> Self {
        Self::with_limit(dir, MAX_BYTES)
    }

    fn with_limit(dir: &Path, max_bytes: u64) -> Self {
        let mut folder = fs::DirBuilder::new();
        // On Windows, only this person can open what is in their own folder.
        #[cfg(unix)]
        folder.mode(0o700);
        let _ = folder.recursive(true).create(dir);
        Log {
            path: dir.join("core.log"),
            max_bytes,
            state: Mutex::new(None),
        }
    }

    pub fn dir(&self) -> &Path {
        self.path.parent().expect("log path has a parent")
    }

    fn open(&self, read_len: bool) -> Option<OpenLog> {
        let mut options = OpenOptions::new();
        #[cfg(unix)]
        options.mode(0o600);
        let file = options.create(true).append(true).open(&self.path).ok()?;
        let bytes = if read_len {
            file.metadata().map(|m| m.len()).unwrap_or(0)
        } else {
            0
        };
        Some(OpenLog { file, bytes })
    }

    pub fn write(&self, line: &str) {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if guard.is_none() {
            *guard = self.open(true);
        }
        if guard.as_ref().is_some_and(|open| open.bytes > self.max_bytes) {
            *guard = None;
            let _ = fs::rename(&self.path, self.path.with_extension("log.1"));
            *guard = self.open(false);
        }
        let seconds = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        if let Some(open) = guard.as_mut() {
            let entry = format!("{seconds} {line}\n");
            if open.file.write_all(entry.as_bytes()).is_ok() {
                open.bytes += entry.len() as u64;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracks_bytes_in_memory_and_rotates_past_limit() {
        let dir = std::env::temp_dir().join(format!("mf-logs-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let log = Log::with_limit(&dir, 40);
        log.write("first line that fits");
        log.write("second line pushes past forty bytes");
        assert!(!dir.join("core.log.1").exists());
        log.write("third triggers rotation");
        let rotated = fs::read_to_string(dir.join("core.log.1")).unwrap();
        let current = fs::read_to_string(dir.join("core.log")).unwrap();
        assert!(rotated.contains("first line") && rotated.contains("second line"));
        assert!(current.contains("third triggers rotation") && !current.contains("first line"));
        let _ = fs::remove_dir_all(&dir);
    }
}
