/// Removes keys from text bound for the log. Known secrets are matched exactly;
/// common key shapes catch ones the core may read from somewhere else.
pub fn redact(line: &str, secrets: &[String]) -> String {
    let mut out = line.to_string();
    for s in secrets.iter().filter(|s| s.len() >= 4) {
        out = out.replace(s.as_str(), "[redacted]");
    }
    const PREFIXES: &[&str] = &[
        "sk-",
        "sk_",
        "gsk_",
        "csk-",
        "fw_",
        "AIza",
        "ghp_",
        "gho_",
        "github_pat_",
        "Bearer ",
    ];
    for prefix in PREFIXES {
        let mut from = 0;
        while let Some(found) = out[from..].find(prefix) {
            let start = from + found + prefix.len();
            let len = out[start..]
                .find(|c: char| !(c.is_ascii_alphanumeric() || "-_.~+/=".contains(c)))
                .unwrap_or(out.len() - start);
            if len >= 12 {
                out.replace_range(start..start + len, "[redacted]");
            }
            from = start;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::redact;

    #[test]
    fn redacts_known_and_shaped_secrets_but_not_ordinary_words() {
        let known = vec!["opaque-value-1234".to_string()];
        assert_eq!(redact("key=opaque-value-1234!", &known), "key=[redacted]!");
        assert_eq!(
            redact("Authorization: Bearer abcdefghijklmnop.q", &[]),
            "Authorization: Bearer [redacted]"
        );
        assert_eq!(redact("sk-ant-api03-AAAAbbbbCCCC end", &[]), "sk-[redacted] end");
        assert_eq!(redact("a task-list of ask_me", &[]), "a task-list of ask_me");
    }
}
