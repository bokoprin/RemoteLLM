use crate::auth::{clean_text, is_valid_uuid};
use crate::error::{json_response, Problem};
use crate::projects::{
    canonical_key, create_project_directory, ensure_directory, list_project_files,
    list_project_folders, project_folder_name, read_project_file, register_project,
    remote_project_directory, remove_project, safe_directory, tree_root,
};
use crate::routes::{add_hsts, read_json};
use crate::server::AppState;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::Response;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::json;
use std::fs;
use std::sync::Arc;

#[derive(Deserialize)]
pub struct FolderQuery {
    #[serde(default)]
    pub folder: String,
}

#[derive(Deserialize)]
pub struct PathQuery {
    #[serde(default)]
    pub path: String,
}

pub async fn api_project_folders(
    State(state): State<Arc<AppState>>,
    Query(q): Query<FolderQuery>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let (origin, _) = state.validate_request(&method, &uri, &headers)?;
    let (key, device) = state.require_auth(&headers)?;
    let root = state
        .creation_root(&device)
        .ok_or_else(|| Problem::forbidden("この端末にはプロジェクトフォルダを閲覧する権限がありません。"))?;
    let out = list_project_folders(&state.store, &root, &q.folder).await?;
    let fresh = state
        .store
        .authenticate(Some(&key))
        .ok_or_else(|| Problem::unauthorized("端末の登録が失効しています。"))?;
    if state.creation_root(&fresh).is_none() {
        return Err(Problem::forbidden("この端末にはプロジェクトフォルダを閲覧する権限がありません。"));
    }
    let mut res = json_response(StatusCode::OK, out);
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}

pub async fn api_project_action(
    State(state): State<Arc<AppState>>,
    Path(action): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result<Response, Problem> {
    let (origin, local) = state.validate_request(&method, &uri, &headers)?;
    let (key, device) = state.require_auth(&headers)?;
    if !device.scopes.control {
        return Err(Problem::forbidden("実行操作の権限がありません。"));
    }
    let data = read_json(&headers, body)?;
    let req_id = data.get("request").and_then(|v| v.as_str());

    match action.as_str() {
        "create" | "register-folder" => {
            let root = state
                .creation_root(&device)
                .ok_or_else(|| Problem::forbidden("この端末にはプロジェクトを登録する権限がありません。"))?;
            let create = action == "create";
            let relative = data.get("folder").and_then(|v| v.as_str()).unwrap_or("");
            let name = if create {
                project_folder_name(data.get("name").and_then(|v| v.as_str()))?
            } else {
                String::new()
            };
            let (_r, folder) = remote_project_directory(&root, relative)?;
            if !create && relative.is_empty() {
                return Err(Problem::bad_request("登録するサブフォルダを指定してください。"));
            }
            let worktree = tree_root(&folder).await?;
            if create && worktree.is_some() {
                return Err(Problem::conflict("新規プロジェクトは Git 作業ツリーの外に作成してください。"));
            }
            if let Some(ref wt) = worktree {
                if canonical_key(wt) != canonical_key(&folder) {
                    return Err(Problem::conflict("Git 作業ツリーはルートフォルダを登録してください。"));
                }
            }
            let fresh = state
                .store
                .authenticate(Some(&key))
                .ok_or_else(|| Problem::unauthorized("端末の登録が失効しています。"))?;
            if state.creation_root(&fresh).is_none() {
                return Err(Problem::forbidden("この端末にはプロジェクトを登録する権限がありません。"));
            }
            let (_, current_folder) = remote_project_directory(&root, relative)?;
            if canonical_key(&current_folder) != canonical_key(&folder) {
                return Err(Problem::conflict("フォルダの場所が変わりました。"));
            }
            let payload = if create {
                if relative.is_empty() {
                    json!({ "name": name })
                } else {
                    json!({ "folder": relative, "name": name })
                }
            } else {
                json!({ "folder": relative })
            };
            let mut created_dir: Option<String> = None;
            let res = state.store.idempotent_request(
                &fresh,
                req_id,
                if create { "project.create" } else { "project.register-folder" },
                &payload,
                || {
                    let project_folder = if create {
                        let created = create_project_directory(&folder, &name)?;
                        created_dir = Some(created.clone());
                        safe_directory(&created)?
                    } else {
                        folder.clone()
                    };
                    let wt_root = worktree.as_deref().unwrap_or(&project_folder);
                    let id = register_project(&state.store, &project_folder, wt_root, &name)?;
                    Ok(json!({ "target": id, "delivery": "accepted" }))
                },
            );
            let out = match res {
                Ok(v) => v,
                Err(e) => {
                    if let Some(ref dir) = created_dir {
                        if let Ok(safe) = safe_directory(dir) {
                            let _ = fs::remove_dir(safe);
                        }
                    }
                    return Err(e);
                }
            };
            let mut res = json_response(StatusCode::CREATED, out);
            add_hsts(&state, &origin, &mut res);
            Ok(res)
        }
        "register" => {
            if !local || !device.scopes.manage {
                return Err(Problem::forbidden(
                    "プロジェクト管理は PC のローカル画面から操作してください。",
                ));
            }
            let raw_path = clean_text(data.get("path").and_then(|v| v.as_str()), 1024)?;
            let folder = if data.get("create").and_then(|v| v.as_bool()) == Some(true) {
                ensure_directory(&raw_path)?
            } else {
                safe_directory(&raw_path)?
            };
            let root = tree_root(&folder).await?.unwrap_or_else(|| folder.clone());
            let fresh = state
                .store
                .authenticate(Some(&key))
                .ok_or_else(|| Problem::unauthorized("端末の登録が失効しています。"))?;
            let name = match data.get("name").and_then(|v| v.as_str()) {
                Some(n) if !n.is_empty() => clean_text(Some(n), 120)?,
                _ => String::new(),
            };
            let out = state.store.idempotent_request(
                &fresh,
                req_id,
                "project.register",
                &json!({ "folder": folder, "name": name }),
                || {
                    let id = register_project(&state.store, &folder, &root, &name)?;
                    Ok(json!({ "target": id, "delivery": "accepted" }))
                },
            )?;
            let mut res = json_response(StatusCode::CREATED, out);
            add_hsts(&state, &origin, &mut res);
            Ok(res)
        }
        "remove" => {
            if !local || !device.scopes.manage {
                return Err(Problem::forbidden(
                    "プロジェクト管理は PC のローカル画面から操作してください。",
                ));
            }
            let project_id = data.get("project").and_then(|v| v.as_str()).unwrap_or("");
            if data.get("confirm").and_then(|v| v.as_bool()) != Some(true) || !is_valid_uuid(project_id) {
                return Err(Problem::bad_request("登録解除の確認が必要です。"));
            }
            let out = state.store.idempotent_request(
                &device,
                req_id,
                "project.remove",
                &json!({ "project": project_id }),
                || {
                    remove_project(&state.store, project_id)?;
                    Ok(json!({ "target": project_id, "delivery": "accepted" }))
                },
            )?;
            let mut res = json_response(StatusCode::OK, out);
            add_hsts(&state, &origin, &mut res);
            Ok(res)
        }
        _ => Err(Problem::not_found("操作が見つかりません。")),
    }
}

pub async fn api_project_files(
    State(state): State<Arc<AppState>>,
    Path((id, action)): Path<(String, String)>,
    Query(q): Query<PathQuery>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Response, Problem> {
    let (origin, _) = state.validate_request(&method, &uri, &headers)?;
    let (_, device) = state.require_auth(&headers)?;
    let proj_path: Option<String> = state.store.with_conn(|conn| {
        conn.prepare_cached("SELECT path FROM projects WHERE id=? AND removed=0")
            .unwrap()
            .query_row(params![&id], |r| r.get(0))
            .optional()
            .unwrap_or(None)
    });
    let Some(path) = proj_path else {
        return Err(Problem::not_found("プロジェクトが見つかりません。"));
    };
    if !device.scopes.visible(&id) {
        return Err(Problem::not_found("プロジェクトが見つかりません。"));
    }
    let out = match action.as_str() {
        "files" => list_project_files(&path, &q.path)?,
        "file" => read_project_file(&path, &q.path)?,
        _ => return Err(Problem::not_found("操作が見つかりません。")),
    };
    let mut res = json_response(StatusCode::OK, out);
    add_hsts(&state, &origin, &mut res);
    Ok(res)
}
