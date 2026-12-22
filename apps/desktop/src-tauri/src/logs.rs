//! Size-capped log file for the core's stderr. Lines arrive already redacted.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BYTES: u64 = 2 * 1024 * 1024;

pub struct Log {
    path: PathBuf,
    file: Mutex<Option<File>>,
}

impl Log {
    pub fn new(dir: &Path) -> Self {
        let mut folder = fs::DirBuilder::new();
        // On Windows, only this person can open what is in their own folder.
        #[cfg(unix)]
        folder.mode(0o700);
        let _ = folder.recursive(true).create(dir);
        Log {
            path: dir.join("core.log"),
            file: Mutex::new(None),
        }
    }

    pub fn dir(&self) -> &Path {
        self.path.parent().expect("log path has a parent")
    }

    pub fn write(&self, line: &str) {
        let mut guard = self.file.lock().unwrap_or_else(|p| p.into_inner());
        if guard
            .as_ref()
            .and_then(|f| f.metadata().ok())
            .is_some_and(|m| m.len() > MAX_BYTES)
        {
            *guard = None;
            let _ = fs::rename(&self.path, self.path.with_extension("log.1"));
        }
        if guard.is_none() {
            let mut options = OpenOptions::new();
            #[cfg(unix)]
            options.mode(0o600);
            *guard = options.create(true).append(true).open(&self.path).ok();
        }
        let seconds = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        if let Some(file) = guard.as_mut() {
            let _ = writeln!(file, "{seconds} {line}");
        }
    }
}
