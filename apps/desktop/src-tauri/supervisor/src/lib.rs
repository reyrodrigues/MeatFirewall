//! Runs the core sidecar and speaks newline-delimited JSON-RPC 2.0 with it.

mod error;
mod framing;
mod redact;
mod supervisor;

pub use error::AppError;
pub use framing::{Frame, LineFramer};
pub use redact::redact;
pub use supervisor::{Config, Host, State, Status, Supervisor};
