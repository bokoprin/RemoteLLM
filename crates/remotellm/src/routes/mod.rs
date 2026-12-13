pub mod auth;
pub mod internal;
pub mod power;
pub mod projects;
pub mod sessions;

use crate::error::Problem;
use crate::server::AppState;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use serde_json::Value;

pub fn read_json(headers: &HeaderMap, body: axum::body::Bytes) -> Result<Value, Problem> {
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if ct.split(';').next().unwrap_or("").trim() != "application/json" {
        return Err(Problem::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "JSON を送信してください。",
        ));
    }
    let val: Value =
        serde_json::from_slice(&body).map_err(|_| Problem::bad_request("JSON が無効です。"))?;
    if !val.is_object() {
        return Err(Problem::bad_request("JSON が無効です。"));
    }
    Ok(val)
}

pub fn add_hsts(state: &AppState, origin: &str, res: &mut Response) {
    if state.config.public_origin.as_deref() == Some(origin) {
        res.headers_mut().insert(
            header::STRICT_TRANSPORT_SECURITY,
            HeaderValue::from_static("max-age=86400"),
        );
    }
}
