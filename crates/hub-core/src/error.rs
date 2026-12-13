use thiserror::Error;

#[derive(Debug, Error)]
pub enum HubError {
    #[error("{0}")]
    Validation(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Forbidden(String),
    #[error("{0}")]
    Unauthorized(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    RateLimited(String),
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl HubError {
    pub fn status_code(&self) -> u16 {
        match self {
            HubError::Validation(_) => 400,
            HubError::Unauthorized(_) => 401,
            HubError::Forbidden(_) => 403,
            HubError::NotFound(_) => 404,
            HubError::Conflict(_) => 409,
            HubError::RateLimited(_) => 429,
            HubError::Db(_) | HubError::Io(_) => 500,
        }
    }
    pub fn validation(msg: impl Into<String>) -> Self {
        HubError::Validation(msg.into())
    }
    pub fn not_found(msg: impl Into<String>) -> Self {
        HubError::NotFound(msg.into())
    }
    pub fn forbidden(msg: impl Into<String>) -> Self {
        HubError::Forbidden(msg.into())
    }
}

pub type HubResult<T> = Result<T, HubError>;
