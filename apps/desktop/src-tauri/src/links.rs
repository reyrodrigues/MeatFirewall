//! External links: https only, opened in the default browser, never in the app.

use std::ffi::OsStr;
use std::process::Command;

use url::Url;

#[derive(Debug, PartialEq)]
pub enum Navigation {
    /// The app's own page.
    Allow,
    OpenInBrowser,
    Block,
}

pub fn classify(url: &Url, dev_url: Option<&Url>) -> Navigation {
    // WebView2 has no schemes of its own, so Tauri serves the page from this address there.
    let own = if cfg!(windows) {
        url.scheme() == "http" && url.host_str() == Some("tauri.localhost") && url.port().is_none()
    } else {
        url.scheme() == "tauri" && url.host_str() == Some("localhost")
    };
    let dev = dev_url.is_some_and(|d| url.origin() == d.origin());
    if own || dev || url.as_str() == "about:blank" {
        Navigation::Allow
    } else if url.scheme() == "https" && url.host_str().is_some() {
        Navigation::OpenInBrowser
    } else {
        Navigation::Block
    }
}

pub fn open_in_browser(url: &Url) {
    let _ = open(url.as_str().as_ref());
}

/// Opens an address or a folder with the system's own program for it. An argument array, not a shell;
/// neither a parsed https URL nor an absolute path can be read as an option.
pub fn open(target: &OsStr) -> std::io::Result<()> {
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("rundll32.exe");
        command.arg("url.dll,FileProtocolHandler");
        command
    };
    #[cfg(not(windows))]
    let mut command = Command::new("/usr/bin/open");
    let mut child = command.arg(target).spawn()?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_https_leaves_the_app_and_only_the_app_stays() {
        let dev = Url::parse("http://127.0.0.1:5199").unwrap();
        let check = |u: &str, d| classify(&Url::parse(u).unwrap(), d);
        let (own, other) = ("tauri://localhost/index.html", "http://tauri.localhost/index.html");
        let (own, other) = if cfg!(windows) { (other, own) } else { (own, other) };
        assert_eq!(check(own, None), Navigation::Allow);
        assert_eq!(check(other, None), Navigation::Block);
        assert_eq!(check("http://127.0.0.1:5199/x", Some(&dev)), Navigation::Allow);
        assert_eq!(check("http://127.0.0.1:5199/x", None), Navigation::Block);
        assert_eq!(check("https://github.com/a/b", None), Navigation::OpenInBrowser);
        for bad in [
            "http://example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "meatfirewall://x",
            "data:text/html,hi",
        ] {
            assert_eq!(check(bad, None), Navigation::Block, "{bad}");
        }
    }
}
