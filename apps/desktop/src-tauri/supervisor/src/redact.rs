/// Removes keys from text bound for the log. Known secrets are matched exactly;
/// common key shapes catch ones the core may read from somewhere else.
pub fn redact<'a, S: AsRef<str> + 'a>(line: &str, secrets: impl IntoIterator<Item = &'a S>) -> String {
    let mut out = line.to_string();
    // Replace longest secrets first so a shorter substring cannot leave part of a longer secret behind.
    let mut ordered: Vec<&str> = secrets
        .into_iter()
        .map(AsRef::as_ref)
        .filter(|s| s.len() >= 4)
        .collect();
    ordered.sort_unstable_by_key(|a| std::cmp::Reverse(a.len()));
    for s in ordered {
        if out.contains(s) {
            out = out.replace(s, "[redacted]");
        }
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
    use std::collections::HashSet;

    use super::redact;

    #[test]
    fn redacts_known_and_shaped_secrets_but_not_ordinary_words() {
        let known = HashSet::from([
            "opaque-value-1234".to_string(),
            "opaque".to_string(),
        ]);
        let empty: &[&str] = &[];
        assert_eq!(redact("key=opaque-value-1234!", &known), "key=[redacted]!");
        assert_eq!(
            redact("Authorization: Bearer abcdefghijklmnop.q", empty),
            "Authorization: Bearer [redacted]"
        );
        assert_eq!(redact("sk-ant-api03-AAAAbbbbCCCC end", empty), "sk-[redacted] end");
        assert_eq!(redact("a task-list of ask_me", empty), "a task-list of ask_me");
    }
}
