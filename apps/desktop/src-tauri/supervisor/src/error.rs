use serde::Serialize;
use serde_json::Value;

/// Mirrors `AppError` in packages/shared/src/errors.ts. This is what the webview receives.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AppError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

/// Kept in step with `errorCode` in packages/shared/src/errors.ts.
const CODES: &[&str] = &[
    "not_found",
    "invalid_input",
    "invalid_url",
    "tool_missing",
    "gh_unauthenticated",
    "github",
    "network",
    "offline",
    "head_moved",
    "no_model",
    "llm_auth",
    "llm_rate_limit",
    "llm_model_not_found",
    "llm_context_too_long",
    "llm_refused",
    "llm_truncated",
    "llm_unavailable",
    "aborted",
    "timeout",
    "conflict",
    "internal",
];

impl AppError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        AppError {
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }

    /// Decodes a JSON-RPC `error` member. The expected shape is
    /// `{code: -32000, message, data: {code: "<errorCode>", details?}}`.
    pub fn from_rpc(error: &Value) -> Self {
        let message = error["message"]
            .as_str()
            .unwrap_or("The core reported an error")
            .to_string();
        let named = error["data"]["code"].as_str().or_else(|| error["code"].as_str());
        let code = match named {
            Some(c) if CODES.contains(&c) => c,
            _ => match error["code"].as_i64() {
                Some(-32601) => "not_found",
                Some(-32602) => "invalid_input",
                _ => "internal",
            },
        };
        let details = error["data"].get("details").filter(|d| !d.is_null()).cloned();
        AppError {
            code: code.into(),
            message,
            details,
        }
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for AppError {}
