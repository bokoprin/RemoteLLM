use crate::auth::clean_text;
use crate::config::Role;
use crate::error::{apply_security_headers, json_response, Problem};
use crate::pi::{apply_add_model, apply_remove_model, check_lease, ModelInfo, NewModelSpec};
use crate::projects::review;
use crate::routes::{add_hsts, read_json};
use crate::server::AppState;
use crate::store::{is_active_state, stamp};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::Response;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::fs;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tokio_stream::Stream;
use uuid::Uuid;

const LONG_POLL_TIMEOUT: Duration = Duration::from_secs(12);

fn default_presets() -> Value {
    json!([
        { "id": "default", "name": "標準", "prompt": "" },
        { "id": "concise", "name": "簡潔・箇条書き", "prompt": "結論を先に述べ、要点を箇条書きで簡潔に整理して回答してください。" },
        { "id": "research", "name": "調査・比較", "prompt": "複数の選択肢や根拠を比較し、メリット・デメリットを表形式で整理してください。" },
        { "id": "translate", "name": "文章推敲・翻訳", "prompt": "自然な日本語または英語に推敲・翻訳し、必要に応じてトーンの調整案も提示してください。" },
    ])
}

#[derive(Deserialize)]
pub struct HistoryQuery {
    pub before: Option<String>,
    pub after: Option<String>,
    pub wait: Option<String>,
}

fn parse_cursor(raw: Option<&str>) -> Result<Option<i64>, Problem> {
    let Some(v) = raw else { return Ok(None) };
    if v.is_empty() || v.len() > 16 || !v.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Problem::bad_request("履歴カーソルが無効です。"));
    }
    let n: i64 = v
        .parse()
        .map_err(|_| Problem::bad_request("履歴カーソルが無効です。"))?;
    Ok(Some(n))
}

pub async fn api_home(
    State(state): State<Arc<AppState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let (origin, local) = state.validate_request(&method, &uri, &headers)?;
    let (_key, device) = state.require_auth(&headers)?;

    let power_status = state.power.as_ref().map(|p| p.status());
    let p_phase = power_status.as_ref().map(|p| p.phase.as_str()).unwrap_or("");
    let p_time = power_status.as_ref().map(|p| p.time.as_str()).unwrap_or("");

    if state.config.role == Role::Wake {
        if !device.scopes.wake {
            return Err(Problem::forbidden("電源操作の権限がありません。"));
        }
        let etag = format!("W/\"w-{}-{}-{p_phase}-{p_time}\"", state.store.home_version(), device.id);
        if headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) == Some(etag.as_str()) {
            let mut res = Response::new(Body::empty());
            *res.status_mut() = StatusCode::NOT_MODIFIED;
            apply_security_headers(res.headers_mut());
            res.headers_mut().insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
            return Ok(res);
        }
        let mut res = json_response(
            StatusCode::OK,
            json!({
                "role": state.config.role.as_str(),
                "host": state.host_name,
                "device": device.name,
                "wakeOrigin": state.config.wake_origin,
                "devOrigin": state.config.dev_origin,
                "power": power_status,
            }),
        );
        res.headers_mut().insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
        add_hsts(&state, &origin, &mut res);
        return Ok(res);
    }

    let root = state.creation_root(&device);
    let root_s = root.as_ref().map(|p| p.to_string_lossy().to_string());
    let runtime = state.runtime.as_ref().unwrap();
    let etag = if runtime.active_run_count() == 0 {
        Some(format!(
            "W/\"d-{}-{}-{}-{}-{p_phase}-{p_time}\"",
            state.store.home_version(),
            device.id,
            u8::from(local),
            root_s.as_deref().unwrap_or("")
        ))
    } else {
        None
    };

    if let Some(ref tag) = etag {
        if headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) == Some(tag.as_str()) {
            let mut res = Response::new(Body::empty());
            *res.status_mut() = StatusCode::NOT_MODIFIED;
            apply_security_headers(res.headers_mut());
            res.headers_mut().insert(header::ETAG, HeaderValue::from_str(tag).unwrap());
            return Ok(res);
        }
    }

    let projects = state.store.list_projects(&device);
    let sessions: Vec<Value> = state
        .store
        .list_sessions(&device)
        .iter()
        .map(|s| runtime.summary(s))
        .collect();
    let models: Vec<Value> = state
        .get_models()
        .await
        .iter()
        .map(model_to_json)
        .collect();
    let presets = state.store.setting("presets").unwrap_or_else(default_presets);
    let push_status = state.push.as_ref().map(|p| p.status(&device));

    let mut res = json_response(
        StatusCode::OK,
        json!({
            "role": state.config.role.as_str(),
            "host": state.host_name,
            "device": device.name,
            "wakeOrigin": state.config.wake_origin,
            "devOrigin": state.config.dev_origin,
            "projects": projects,
            "sessions": sessions,
            "models": models,
            "presets": presets,
            "power": power_status,
            "gpuCanShutdown": state.power.as_ref().map(|p| p.can_shutdown()).unwrap_or(false),
            "projectCreationRoot": root_s,
            "control": device.scopes.control,
            "manage": device.scopes.manage && local,
            "push": push_status,
        }),
    );
    if let Some(tag) = etag {
        res.headers_mut().insert(header::ETAG, HeaderValue::from_str(&tag).unwrap());
    }
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}

fn model_to_json(m: &ModelInfo) -> Value {
    json!({
        "provider": m.provider,
        "id": m.id,
        "name": m.name,
        "baseUrl": m.base_url,
        "supportsImage": m.supports_image,
        "contextWindow": m.context_window,
        "maxTokens": m.max_tokens,
        "reasoning": m.reasoning,
    })
}

fn validate_provider_id(raw: Option<&str>) -> Result<String, Problem> {
    let s = raw
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64)
        .ok_or_else(|| Problem::bad_request("プロバイダ名が無効です（1〜64文字）。"))?;
    let mut chars = s.chars();
    let first_ok = chars
        .next()
        .map(|c| c.is_ascii_alphanumeric())
        .unwrap_or(false);
    let rest_ok = chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if !first_ok || !rest_ok {
        return Err(Problem::bad_request(
            "プロバイダ名は英数字で始まり、英数字と . _ - のみ使用できます。",
        ));
    }
    Ok(s.to_string())
}

fn validate_base_url(raw: Option<&str>) -> Result<String, Problem> {
    let s = raw
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 300)
        .ok_or_else(|| Problem::bad_request("Base URL が無効です。"))?;
    let parsed = url::Url::parse(s)
        .map_err(|_| Problem::bad_request("Base URL の形式が正しくありません。"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(Problem::bad_request(
            "Base URL は http:// または https:// で始まる必要があります。",
        ));
    }
    Ok(s.trim_end_matches('/').to_string())
}

pub async fn api_models_get(
    State(state): State<Arc<AppState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let (origin, _) = state.validate_request(&method, &uri, &headers)?;
    let _ = state.require_auth(&headers)?;
    let models: Vec<Value> = state
        .get_models()
        .await
        .iter()
        .map(model_to_json)
        .collect();
    let mut res = json_response(StatusCode::OK, json!({ "models": models }));
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}

pub async fn api_models_post(
    State(state): State<Arc<AppState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Response, Problem> {
    let (origin, _) = state.validate_request(&method, &uri, &headers)?;
    let (_, device) = state.require_auth(&headers)?;
    if !device.scopes.control {
        return Err(Problem::forbidden("実行操作の権限がありません。"));
    }
    let data = read_json(&headers, body)?;
    let action = data.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let updated = match action {
        "add" => {
            let provider = validate_provider_id(data.get("provider").and_then(|v| v.as_str()))?;
            let id = clean_text(data.get("id").and_then(|v| v.as_str()), 200)?;
            let name = clean_text(data.get("name").and_then(|v| v.as_str()), 120)?;
            let base_url = validate_base_url(data.get("baseUrl").and_then(|v| v.as_str()))?;
            let api_key = match data.get("apiKey").and_then(|v| v.as_str()) {
                Some(s) => {
                    let t = s.trim();
                    if t.len() > 500 || t.contains('\0') || t.contains('\n') || t.contains('\r') {
                        return Err(Problem::bad_request("API Key の形式が不正です。"));
                    }
                    t.to_string()
                }
                None => String::new(),
            };
            let context_window = data
                .get("contextWindow")
                .and_then(|v| v.as_u64())
                .unwrap_or(131_072);
            if !(1_024..=2_000_000).contains(&context_window) {
                return Err(Problem::bad_request(
                    "コンテキスト長は 1,024〜2,000,000 の範囲で指定してください。",
                ));
            }
            let max_tokens = data
                .get("maxTokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(16_384);
            if !(256..=262_144).contains(&max_tokens) || max_tokens >= context_window {
                return Err(Problem::bad_request(
                    "最大出力トークン数は 256〜262,144 かつコンテキスト長未満で指定してください。",
                ));
            }
            let supports_image = data
                .get("supportsImage")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let reasoning = data
                .get("reasoning")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let spec = NewModelSpec {
                provider,
                id,
                name,
                base_url,
                api_key,
                context_window,
                max_tokens,
                supports_image,
                reasoning,
            };
            state
                .mutate_models(|doc| apply_add_model(doc, &spec))
                .await?
        }
        "remove" => {
            let provider = validate_provider_id(data.get("provider").and_then(|v| v.as_str()))?;
            let id = clean_text(data.get("id").and_then(|v| v.as_str()), 200)?;
            state
                .mutate_models(|doc| apply_remove_model(doc, &provider, &id))
                .await?
        }
        _ => return Err(Problem::bad_request("無効なモデル操作です。")),
    };
    let models: Vec<Value> = updated.iter().map(model_to_json).collect();
    let mut res = json_response(
        StatusCode::OK,
        json!({ "delivery": "accepted", "models": models }),
    );
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}

pub async fn api_presets_post(
    State(state): State<Arc<AppState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Response, Problem> {
    let (origin, _) = state.validate_request(&method, &uri, &headers)?;
    let (_, device) = state.require_auth(&headers)?;
    if !device.scopes.control {
        return Err(Problem::forbidden("実行操作の権限がありません。"));
    }
    let data = read_json(&headers, body)?;
    let arr = data
        .get("presets")
        .and_then(|v| v.as_array())
        .filter(|a| !a.is_empty() && a.len() <= 20)
        .ok_or_else(|| Problem::bad_request("プリセット一覧が無効です。"))?;
    let mut cleaned = Vec::with_capacity(arr.len());
    for item in arr {
        let id = clean_text(item.get("id").and_then(|v| v.as_str()), 60)?;
        let name = clean_text(item.get("name").and_then(|v| v.as_str()), 60)?;
        let prompt = item
            .get("prompt")
            .and_then(|v| v.as_str())
            .filter(|s| s.len() <= 4000 && !s.contains('\0'))
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        cleaned.push(json!({ "id": id, "name": name, "prompt": prompt }));
    }
    let val = Value::Array(cleaned);
    let out = state.store.idempotent_request(
        &device,
        data.get("request").and_then(|v| v.as_str()),
        "presets.save",
        &json!({ "presets": val }),
        || {
            state.store.save_setting("presets", &val);
            Ok(json!({ "delivery": "accepted" }))
        },
    )?;
    let mut res = json_response(StatusCode::OK, out);
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}

pub async fn api_session_create(
    State(state): State<Arc<AppState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Response, Problem> {
    let (origin, _) = state.validate_request(&method, &uri, &headers)?;
    let (_, device) = state.require_auth(&headers)?;
    if !device.scopes.control {
        return Err(Problem::forbidden("実行操作の権限がありません。"));
    }
    let data = read_json(&headers, body)?;
    let kind = if data.get("kind").and_then(|v| v.as_str()) == Some("chat") {
        "chat"
    } else {
        "coding"
    };
    let project_id = if kind == "coding" {
        let pid = data.get("project").and_then(|v| v.as_str()).unwrap_or("");
        let exists: Option<String> = state.store.with_conn(|conn| {
            conn.prepare_cached("SELECT id FROM projects WHERE id=? AND removed=0")
                .unwrap()
                .query_row(params![pid], |r| r.get(0))
                .optional()
                .unwrap_or(None)
        });
        if exists.is_none() || !device.scopes.visible(pid) {
            return Err(Problem::not_found("プロジェクトが見つかりません。"));
        }
        pid.to_string()
    } else {
        String::new()
    };
    let title = clean_text(data.get("title").and_then(|v| v.as_str()), 120)?;
    let pi_cfg = state
        .config
        .pi
        .as_ref()
        .ok_or_else(|| Problem::not_found("Pi 設定がありません。"))?;
    let models = state.get_models().await;
    let mut chosen_provider = pi_cfg.provider.clone();
    let mut chosen_model = pi_cfg.model.clone();
    if data.get("provider").is_some() || data.get("model").is_some() {
        let p = data.get("provider").and_then(|v| v.as_str());
        let m = data.get("model").and_then(|v| v.as_str());
        let found = models
            .iter()
            .find(|x| Some(x.provider.as_str()) == p && Some(x.id.as_str()) == m)
            .ok_or_else(|| Problem::bad_request("指定されたモデルは利用できません。"))?;
        chosen_provider = found.provider.clone();
        chosen_model = found.id.clone();
    }
    let auto_title = i64::from(data.get("autoTitle").and_then(|v| v.as_bool()) == Some(true));
    let pinned = i64::from(data.get("pinned").and_then(|v| v.as_bool()) == Some(true));
    let web_search = i64::from(data.get("webSearch").and_then(|v| v.as_bool()) != Some(false));
    let auto_review = i64::from(data.get("autoReview").and_then(|v| v.as_bool()) == Some(true));
    let system_prompt = data
        .get("systemPrompt")
        .and_then(|v| v.as_str())
        .filter(|s| s.len() <= 4000 && !s.contains('\0'))
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    let payload = json!({
        "kind": kind, "project": project_id, "title": title,
        "provider": chosen_provider, "model": chosen_model,
        "autoTitle": auto_title, "pinned": pinned,
        "webSearch": web_search, "autoReview": auto_review, "systemPrompt": system_prompt,
    });
    let out = state.store.idempotent_request(
        &device,
        data.get("request").and_then(|v| v.as_str()),
        "session.create",
        &payload,
        || {
            let id = Uuid::new_v4().to_string();
            state.store.with_conn(|conn| {
                let _ = conn
                    .prepare_cached(
                        "INSERT INTO sessions(id,project,title,state,updated,provider,model,auto_title,kind,pinned,web_search,system_prompt,auto_review) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    )
                    .unwrap()
                    .execute(params![
                        &id, &project_id, &title, "idle", stamp(),
                        &chosen_provider, &chosen_model, auto_title,
                        kind, pinned, web_search, &system_prompt, auto_review
                    ]);
            });
            state.store.bump_version();
            Ok(json!({ "target": id, "delivery": "accepted" }))
        },
    )?;
    let mut res = json_response(StatusCode::CREATED, out);
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}

pub async fn api_session_post(
    State(state): State<Arc<AppState>>,
    Path((id, action)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Response, Problem> {
    let (origin, _) = state.validate_request(&method, &uri, &headers)?;
    let (_, device) = state.require_auth(&headers)?;
    if !device.scopes.control {
        return Err(Problem::forbidden("実行操作の権限がありません。"));
    }
    let data = read_json(&headers, body)?;
    let session = state.store.get_session(&device, &id)?;
    let req_id = data.get("request").and_then(|v| v.as_str());
    let runtime = state.runtime.as_ref().unwrap();

    if action == "recover" {
        if data.get("confirm").and_then(|v| v.as_bool()) != Some(true) {
            return Err(Problem::bad_request("ロック解除の確認が必要です。"));
        }
        if is_active_state(&session.state) {
            return Err(Problem::conflict("実行中のセッションはロック解除できません。"));
        }
        if !session.unresolved {
            return Err(Problem::conflict("このセッションはロックされていません。"));
        }
        if let Some(ref pi_cfg) = state.config.pi {
            check_lease(pi_cfg, &state.config.data, &session.id)
                .await
                .map_err(|_| Problem::conflict("WSL 側で Pi または子プロセスがまだ終了していません。"))?;
        }
        let out = state.store.idempotent_request(
            &device,
            req_id,
            "session.recover",
            &json!({ "session": session.id }),
            || {
                state.store.with_conn(|conn| {
                    let _ = conn
                        .prepare_cached("UPDATE sessions SET unresolved=0,updated=? WHERE id=?")
                        .unwrap()
                        .execute(params![stamp(), &session.id]);
                });
                state.store.append_event(
                    &session.id,
                    "notice",
                    &json!({ "text": "残存プロセスがないことを確認し、ロックを解除しました。" }),
                );
                Ok(json!({ "target": session.id, "delivery": "accepted" }))
            },
        )?;
        let mut res = json_response(StatusCode::OK, out);
        add_hsts(&state, &origin, &mut res);
        return Ok(res);
    }

    let models = if action == "metadata" {
        Some(state.get_models().await)
    } else {
        None
    };

    let mut payload = data.clone();
    if let Some(obj) = payload.as_object_mut() {
        obj.remove("request");
        obj.insert("session".into(), json!(session.id));
    }

    let out = state.store.idempotent_request(
        &device,
        req_id,
        &format!("session.{action}"),
        &payload,
        || match action.as_str() {
            "instruction" => {
                let raw_images = data
                    .get("images")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                if raw_images.len() > 4 {
                    return Err(Problem::bad_request("画像は一度に 4 枚まで添付できます。"));
                }
                let mut images = Vec::with_capacity(raw_images.len());
                for img in raw_images {
                    let mt = img.get("mimeType").and_then(|v| v.as_str()).unwrap_or("");
                    let d = img.get("data").and_then(|v| v.as_str()).unwrap_or("");
                    if !matches!(mt, "image/png" | "image/jpeg" | "image/webp" | "image/gif")
                        || d.is_empty()
                        || d.len() > 8_500_000
                        || !d.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
                    {
                        return Err(Problem::bad_request("添付画像の形式またはサイズが無効です。"));
                    }
                    images.push(json!({ "type": "image", "data": d, "mimeType": mt }));
                }
                let raw_text = data
                    .get("text")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| (!images.is_empty()).then_some("添付画像を確認してください。"));
                let text = clean_text(raw_text, 32_000)?;
                let mode = data.get("mode").and_then(|v| v.as_str()).unwrap_or("");
                if !matches!(mode, "start" | "steer" | "follow_up")
                    || text.lines().any(|l| {
                        l.starts_with('/')
                            && l.chars().nth(1).map(|c| c.is_alphanumeric() || c == '_').unwrap_or(false)
                    })
                {
                    return Err(Problem::bad_request(
                        "操作モードが無効です。GUI からのスラッシュコマンドは未対応です。",
                    ));
                }
                let run_arg = data.get("run").and_then(|v| v.as_str());
                if mode == "start" {
                    if run_arg != session.run.as_deref() {
                        return Err(Problem::conflict(
                            "実行状態が変わりました。最新状態を確認してください。",
                        ));
                    }
                    runtime.start(session.clone(), req_id.unwrap_or(""), text, images)
                } else {
                    runtime.queued_instruction(&session, req_id.unwrap_or(""), run_arg, mode, text, images)
                }
            }
            "stop" => runtime.stop(
                &session,
                req_id.unwrap_or(""),
                data.get("run").and_then(|v| v.as_str()),
            ),
            "answer" => runtime.answer(&session, req_id.unwrap_or(""), &data),
            "compact" => runtime.compact(session.clone(), req_id.unwrap_or("")),
            "delete" => {
                if is_active_state(&session.state) || session.unresolved {
                    return Err(Problem::conflict(
                        "実行中または未確定のセッションは削除できません。",
                    ));
                }
                state.store.with_conn(|conn| {
                    let _ = conn
                        .prepare_cached("DELETE FROM events WHERE session=?")
                        .unwrap()
                        .execute(params![&session.id]);
                    let _ = conn
                        .prepare_cached("DELETE FROM sessions WHERE id=?")
                        .unwrap()
                        .execute(params![&session.id]);
                });
                state.store.bump_version();
                state.store.notify_session(&session.id);
                let _ = fs::remove_file(state.config.data.join("pi").join(format!("{}.jsonl", session.id)));
                Ok(json!({ "target": session.id, "delivery": "accepted" }))
            }
            "metadata" => {
                let Some(archived) = data.get("archived").and_then(|v| v.as_bool()) else {
                    return Err(Problem::conflict("アーカイブ操作が無効です。"));
                };
                if archived && is_active_state(&session.state) {
                    return Err(Problem::conflict("アーカイブ操作が無効です。"));
                }
                let title = clean_text(data.get("title").and_then(|v| v.as_str()), 120)?;
                let pi_cfg = state.config.pi.as_ref().unwrap();
                let mut next_provider = session.provider.clone().unwrap_or_else(|| pi_cfg.provider.clone());
                let mut next_model = session.model.clone().unwrap_or_else(|| pi_cfg.model.clone());
                if data.get("provider").is_some() || data.get("model").is_some() {
                    if is_active_state(&session.state) {
                        return Err(Problem::conflict("実行中はモデルを変更できません。"));
                    }
                    let p = data.get("provider").and_then(|v| v.as_str());
                    let m = data.get("model").and_then(|v| v.as_str());
                    let found = models
                        .as_ref()
                        .unwrap()
                        .iter()
                        .find(|x| Some(x.provider.as_str()) == p && Some(x.id.as_str()) == m)
                        .ok_or_else(|| Problem::bad_request("指定されたモデルは利用できません。"))?;
                    next_provider = found.provider.clone();
                    next_model = found.id.clone();
                }
                let next_pinned = data.get("pinned").and_then(|v| v.as_bool()).unwrap_or(session.pinned);
                let next_web = data
                    .get("webSearch")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(session.web_search);
                let next_review = data
                    .get("autoReview")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(session.auto_review);
                let next_prompt = data
                    .get("systemPrompt")
                    .and_then(|v| v.as_str())
                    .filter(|s| s.len() <= 4000 && !s.contains('\0'))
                    .map(|s| s.trim().to_string())
                    .unwrap_or_else(|| session.system_prompt.clone());
                if (next_web != session.web_search
                    || next_review != session.auto_review
                    || next_prompt != session.system_prompt)
                    && is_active_state(&session.state)
                {
                    return Err(Problem::conflict(
                        "実行中は Web 検索・完了前レビュー・システムプロンプトを変更できません。",
                    ));
                }
                let auto_title = if title != session.title {
                    0i64
                } else {
                    i64::from(session.auto_title)
                };
                state.store.with_conn(|conn| {
                    let _ = conn
                        .prepare_cached(
                            "UPDATE sessions SET title=?,archived=?,provider=?,model=?,auto_title=?,pinned=?,web_search=?,system_prompt=?,auto_review=?,updated=? WHERE id=?",
                        )
                        .unwrap()
                        .execute(params![
                            &title, i64::from(archived), &next_provider, &next_model, auto_title,
                            i64::from(next_pinned), i64::from(next_web), &next_prompt, i64::from(next_review), stamp(), &session.id
                        ]);
                });
                state.store.bump_version();
                state.store.notify_session(&session.id);
                Ok(json!({ "target": session.id, "delivery": "accepted" }))
            }
            _ => Err(Problem::not_found("操作が見つかりません。")),
        },
    )?;

    let mut res = json_response(StatusCode::ACCEPTED, out);
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}

pub async fn api_session_history(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<HistoryQuery>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let (origin, _) = state.validate_request(&method, &uri, &headers)?;
    let (key, device) = state.require_auth(&headers)?;
    let session = state.store.get_session(&device, &id)?;
    let runtime = state.runtime.as_ref().unwrap();

    let before = parse_cursor(q.before.as_deref())?;
    let after = parse_cursor(q.after.as_deref())?;
    let mut page = state.store.events(&session.id, before, after);

    if after.is_some() && before.is_none() && page.events.is_empty() && q.wait.is_some() {
        let current = state.polls.fetch_add(1, Ordering::AcqRel);
        if current >= 40 {
            state.polls.fetch_sub(1, Ordering::AcqRel);
            return Err(Problem::too_many_requests("接続数が上限に達しました。"));
        }
        struct PollGuard<'a>(&'a std::sync::atomic::AtomicUsize);
        impl Drop for PollGuard<'_> {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::AcqRel);
            }
        }
        let _guard = PollGuard(&state.polls);

        let deadline = tokio::time::Instant::now() + LONG_POLL_TIMEOUT;
        while page.events.is_empty() {
            let now = tokio::time::Instant::now();
            if now >= deadline {
                break;
            }
            let woke = state.store.wait_for_session(&session.id, deadline - now).await;
            let fresh = state
                .store
                .authenticate(Some(&key))
                .ok_or_else(|| Problem::unauthorized("端末の登録が失効しています。"))?;
            let _ = state.store.get_session(&fresh, &session.id)?;
            page = state.store.events(&session.id, None, after);
            if !woke {
                break;
            }
        }
    }

    let latest_session = state.store.get_session(&device, &session.id)?;
    let mut res = json_response(
        StatusCode::OK,
        json!({
            "events": page.events,
            "older": page.older,
            "more": page.more,
            "session": runtime.summary(&latest_session),
        }),
    );
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}

pub async fn api_session_stream(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<HistoryQuery>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>, Problem> {
    let (_origin, _) = state.validate_request(&method, &uri, &headers)?;
    let (key, device) = state.require_auth(&headers)?;
    let _ = state.store.get_session(&device, &id)?;
    let mut cursor = parse_cursor(q.after.as_deref())?.unwrap_or(0);

    let (tx, rx) = tokio::sync::mpsc::channel::<Result<SseEvent, Infallible>>(32);
    let state_bg = Arc::clone(&state);
    let sid = id.clone();

    tokio::spawn(async move {
        let runtime = state_bg.runtime.as_ref().unwrap();
        loop {
            let Some(fresh) = state_bg.store.authenticate(Some(&key)) else {
                break;
            };
            let Ok(sess) = state_bg.store.get_session(&fresh, &sid) else {
                break;
            };
            let page = state_bg.store.events(&sid, None, Some(cursor));
            if !page.events.is_empty() {
                cursor = page.events.last().unwrap().seq;
                let payload = json!({
                    "events": page.events,
                    "older": page.older,
                    "more": page.more,
                    "session": runtime.summary(&sess),
                });
                if tx
                    .send(Ok(SseEvent::default().data(payload.to_string())))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            let _ = state_bg.store.wait_for_session(&sid, Duration::from_secs(25)).await;
            if tx.is_closed() {
                break;
            }
        }
    });

    let stream = tokio_stream::wrappers::ReceiverStream::new(rx);
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))))
}

pub async fn api_session_review(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let (origin, _) = state.validate_request(&method, &uri, &headers)?;
    let (key, device) = state.require_auth(&headers)?;
    let session = state.store.get_session(&device, &id)?;
    {
        let mut guard = state.reviews.lock();
        if guard.contains(&device.id) || guard.len() >= 4 {
            return Err(Problem::too_many_requests("別の差分を読み込み中です。"));
        }
        guard.insert(device.id.clone());
    }
    let result = review(session.path.as_deref().unwrap_or("")).await;
    state.reviews.lock().remove(&device.id);
    let report = result?;
    let fresh = state
        .store
        .authenticate(Some(&key))
        .ok_or_else(|| Problem::unauthorized("端末の登録が失効しています。"))?;
    let _ = state.store.get_session(&fresh, &session.id)?;
    let mut res = json_response(StatusCode::OK, report);
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}
