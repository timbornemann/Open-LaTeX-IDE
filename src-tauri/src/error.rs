use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: String,
    pub localization_key: String,
    pub detail: Option<String>,
    pub retryable: bool,
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    pub fn new(code: &str, detail: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            localization_key: format!("errors.{}", code.to_ascii_lowercase()),
            detail: Some(detail.into()),
            retryable: matches!(
                code,
                "EXTERNAL_CHANGE"
                    | "BUILD_FAILED"
                    | "ZOTERO_UNAVAILABLE"
                    | "ZOTERO_API_DISABLED"
                    | "LSP_DOCUMENT_NOT_SYNCHRONIZED"
                    | "UPDATE_RESOURCES_BUSY"
                    | "COMPLETION_BUSY"
                    | "COMPLETION_STALE"
                    | "OUTLINE_STALE"
            ),
        }
    }
}

impl From<std::io::Error> for AppError {
    fn from(value: std::io::Error) -> Self {
        Self::new("IO_ERROR", value.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::AppError;

    #[test]
    fn unsynchronized_language_document_is_retryable() {
        assert!(AppError::new("LSP_DOCUMENT_NOT_SYNCHRONIZED", "pending document").retryable);
    }
}
