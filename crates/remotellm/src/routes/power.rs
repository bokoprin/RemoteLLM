use crate::config::Role;
use crate::error::{json_response, Problem};
use crate::routes::{add_hsts, read_json};
use crate::server::AppState;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::Response;
use serde_json::json;
use std::sync::Arc;

pub async fn api_power_post(
    State(state): State<Arc<AppState>>,
    Path(action): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Response, Problem> {
    let (origin, _) = state.validate_request(&method, &uri, &headers)?;
    let (_, device) = state.require_auth(&headers)?;
    let data = read_json(&headers, body)?;
    let power = state
        .power
        .as_ref()
        .ok_or_else(|| Problem::not_found("GPU 電源設定がありません。"))?;

    if state.config.role == Role::Wake {
        if action != "start" {
            return Err(Problem::not_found("操作が見つかりません。"));
        }
        if !device.scopes.wake {
            return Err(Problem::forbidden("電源操作の権限がありません。"));
        }
        if data.get("confirm").and_then(|v| v.as_bool()) != Some(true) {
            return Err(Problem::bad_request("GPU 起動の確認が必要です。"));
        }
        let req_id = data.get("request").and_then(|v| v.as_str());
        let out = state.store.idempotent_request(
            &device,
            req_id,
            "power.start",
            &json!({ "confirm": true }),
            || power.start(&device, req_id.unwrap_or("")),
        )?;
        let mut res = json_response(StatusCode::ACCEPTED, out);
        add_hsts(&state, &origin, &mut res);
        return Ok(res);
    }

    if !device.scopes.control {
        return Err(Problem::forbidden("実行操作の権限がありません。"));
    }
    if action == "refresh" {
        let mut res = json_response(StatusCode::OK, json!({ "power": power.refresh() }));
        add_hsts(&state, &origin, &mut res);
        return Ok(res);
    }
    if data.get("confirm").and_then(|v| v.as_bool()) != Some(true) {
        return Err(Problem::bad_request("GPU 電源操作の確認が必要です。"));
    }
    let req_id = data.get("request").and_then(|v| v.as_str());
    let out = match action.as_str() {
        "start" => state.store.idempotent_request(
            &device,
            req_id,
            "power.start",
            &json!({ "confirm": true }),
            || power.start(&device, req_id.unwrap_or("")),
        )?,
        "stop" => state.store.idempotent_request(
            &device,
            req_id,
            "power.stop",
            &json!({ "confirm": true }),
            || power.stop(&device, req_id.unwrap_or("")),
        )?,
        _ => return Err(Problem::not_found("操作が見つかりません。")),
    };
    let mut res = json_response(StatusCode::ACCEPTED, out);
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}
