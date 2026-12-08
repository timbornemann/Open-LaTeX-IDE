//! Local TeX and research services. The host validates window ownership and persists trust.
pub mod build;
pub mod dependency_scan;
mod grammar_latex;
pub mod lsp;
pub mod project_completion;
pub mod project_outline;
pub mod research;
pub mod tools;

pub use build::*;
pub use dependency_scan::*;
pub use lsp::*;
pub use project_completion::*;
pub use project_outline::*;
pub use research::*;
pub use tools::*;

use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ServiceError {
    pub code: String,
    pub detail: String,
}
impl ServiceError {
    pub fn new(code: &str, detail: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            detail: detail.into(),
        }
    }
}
impl fmt::Display for ServiceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.detail)
    }
}
impl std::error::Error for ServiceError {}
impl From<std::io::Error> for ServiceError {
    fn from(value: std::io::Error) -> Self {
        Self::new("IO_ERROR", value.to_string())
    }
}
