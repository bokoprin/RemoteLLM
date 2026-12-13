use crate::auth::{is_valid_token, random_token, COOKIE_NAME};
use crate::error::{json_response, Problem};
use crate::routes::{add_hsts, read_json};
use crate::server::AppState;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::Response;
use serde_json::json;
use std::sync::Arc;

pub async fn api_pair(
    State(state): State<Arc<AppState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Response, Problem> {
    let (origin, local) = state.validate_request(&method, &uri, &headers)?;
    if !state.pair_limiter.allow() {
        return Err(Problem::too_many_requests(
            "しばらくしてから登録し直してください。",
        ));
    }
    let data = read_json(&headers, body)?;
    let code = data.get("code").and_then(|v| v.as_str()).unwrap_or("");
    if !is_valid_token(code) {
        return Err(Problem::unauthorized("登録コードが無効です。"));
    }
    let key = random_token();
    state.store.redeem(code, &key, local)?;
    let secure = if origin.starts_with("https:") { "; Secure" } else { "" };
    let cookie = format!("{COOKIE_NAME}={key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000{secure}");
    let mut res = json_response(StatusCode::OK, json!({ "paired": true }));
    res.headers_mut()
        .insert(header::SET_COOKIE, HeaderValue::from_str(&cookie).unwrap());
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}

pub async fn api_signout(
    State(state): State<Arc<AppState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let (origin, _local) = state.validate_request(&method, &uri, &headers)?;
    let (_key, device) = state.require_auth(&headers)?;
    state.store.revoke_device(&device.id);
    state
        .store
        .audit(&device.id, "device.revoke", Some(&device.id), None, "signed_out");
    let secure = if origin.starts_with("https:") { "; Secure" } else { "" };
    let cookie = format!("{COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0{secure}");
    let mut res = json_response(StatusCode::OK, json!({ "signedOut": true }));
    res.headers_mut()
        .insert(header::SET_COOKIE, HeaderValue::from_str(&cookie).unwrap());
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}

pub async fn api_request_get(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let (origin, _) = state.validate_request(&method, &uri, &headers)?;
    let (_, device) = state.require_auth(&headers)?;
    let val = state
        .store
        .get_request_result(&id, &device.id)
        .ok_or_else(|| Problem::not_found("この端末の要求記録はありません。"))?;
    let mut res = json_response(StatusCode::OK, val);
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}

pub async fn api_push_post(
    State(state): State<Arc<AppState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Response, Problem> {
    let (origin, _) = state.validate_request(&method, &uri, &headers)?;
    let (_, device) = state.require_auth(&headers)?;
    let data = read_json(&headers, body)?;
    let push = state
        .push
        .as_ref()
        .ok_or_else(|| Problem::not_found("操作が見つかりません。"))?;
    let out = push.subscribe(&device, data.get("subscription"))?;
    let mut res = json_response(StatusCode::OK, out);
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}
