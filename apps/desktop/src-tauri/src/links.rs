//! External links: https only, opened in the default browser, never in the app.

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
    let own = url.scheme() == "tauri" && url.host_str() == Some("localhost");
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
    // An argument array, not a shell; a parsed https URL cannot be read as an option.
    if let Ok(mut child) = Command::new("/usr/bin/open").arg(url.as_str()).spawn() {
        std::thread::spawn(move || child.wait());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_https_leaves_the_app_and_only_the_app_stays() {
        let dev = Url::parse("http://127.0.0.1:5199").unwrap();
        let check = |u: &str, d| classify(&Url::parse(u).unwrap(), d);
        assert_eq!(check("tauri://localhost/index.html", None), Navigation::Allow);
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
