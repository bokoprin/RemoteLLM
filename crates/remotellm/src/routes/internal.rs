use crate::auth::{constant_time_bearer, is_valid_token, launch_signature, matching_signature};
use crate::config::Role;
use crate::error::{json_response, Problem};
use crate::routes::{add_hsts, read_json};
use crate::server::AppState;
use axum::extract::State;
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::Response;
use serde_json::json;
use std::sync::Arc;

pub async fn internal_launch(
    State(state): State<Arc<AppState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Response, Problem> {
    let (origin, local) = state.validate_request(&method, &uri, &headers)?;
    let Some(ref secret) = state.stop_secret else {
        return Err(Problem::not_found("操作が見つかりません。"));
    };
    if !local || state.config.role == Role::Wake {
        return Err(Problem::not_found("操作が見つかりません。"));
    }
    let data = read_json(&headers, body)?;
    let nonce = data.get("nonce").and_then(|v| v.as_str()).unwrap_or("");
    let expected = launch_signature(secret, &["request", nonce]);
    let actual = headers.get("x-remotellm-launch").and_then(|v| v.to_str().ok());
    if !is_valid_token(nonce) || !matching_signature(actual, &expected) {
        return Err(Problem::not_found("操作が見つかりません。"));
    }
    let code = state.store.issue_launcher();
    let sig = launch_signature(secret, &["response", nonce, &code]);
    let mut res = json_response(StatusCode::OK, json!({ "code": code, "signature": sig }));
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}

pub async fn internal_stop(
    State(state): State<Arc<AppState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let (_origin, local) = state.validate_request(&method, &uri, &headers)?;
    let Some(ref secret) = state.stop_secret else {
        return Err(Problem::not_found("操作が見つかりません。"));
    };
    let auth = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok());
    if !local || !constant_time_bearer(auth, secret) {
        return Err(Problem::not_found("操作が見つかりません。"));
    }
    state.stop_notify.notify_waiters();
    Ok(json_response(StatusCode::ACCEPTED, json!({ "stopping": true })))
}
