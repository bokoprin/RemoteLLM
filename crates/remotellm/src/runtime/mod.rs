use crate::config::Config;
use crate::error::Problem;
use crate::pi::{DefaultPiLauncher, ModelInfo, PiCloseInfo, PiEvent, PiHandle, PiLauncher};
use crate::projects::{canonical_key, contains, safe_directory, tree_root};
use crate::push::Push;
pub mod metrics;
pub mod redact;

use self::metrics::RunMetrics;
pub use self::redact::redact;
use crate::store::{is_active_state, SessionRow, Store};
use crate::time::{now_ms, stamp};
use parking_lot::Mutex;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::AbortHandle;
use uuid::Uuid;

const COMPACT_INSTRUCTIONS: &str = "完了済みフェーズは1行に圧縮し、重複見出しや重複リストを作らず、ユーザーの制約・設計判断・未解決の失敗・変更中ファイルと次の手順を優先して簡潔に残してください。";

fn output_text(content: Option<&Value>, limit: usize) -> String {
    let Some(arr) = content.and_then(|v| v.as_array()) else {
        return String::new();
    };
    let parts: Vec<&str> = arr
        .iter()
        .filter(|p| p.get("type").and_then(|v| v.as_str()) == Some("text"))
        .filter_map(|p| p.get("text").and_then(|v| v.as_str()))
        .collect();
    redact(&parts.join("\n"), limit)
}

fn same_url(a: Option<&str>, b: &str) -> bool {
    a.map(|s| s.trim_end_matches('/') == b.trim_end_matches('/'))
        .unwrap_or(false)
}

struct QueuedRun {
    session: SessionRow,
    req_id: String,
    text: String,
    images: Vec<Value>,
    mode: String,
}

struct ActiveRun {
    session: SessionRow,
    req_id: String,
    text: String,
    images: Vec<Value>,
    mode: String,
    pi: Option<Arc<dyn PiHandle>>,
    dialog: Option<Value>,
    dialog_abort: Option<AbortHandle>,
    options: Vec<String>,
    accepting: bool,
    stop: bool,
    work_finished: Option<String>,
    terminal: Option<(String, String, bool)>,
    active_tools: HashMap<String, String>,
    tool_updates: HashMap<String, i64>,
    stream_parts: Vec<String>,
    flush_abort: Option<AbortHandle>,
    last_assistant_text: Option<String>,
    metrics: Option<RunMetrics>,
    error: Option<String>,
}

struct RuntimeInner {
    runs: HashMap<String, Arc<Mutex<ActiveRun>>>,
    last_metrics: HashMap<String, Value>,
    waiting: VecDeque<QueuedRun>,
    retry_abort: Option<AbortHandle>,
    closing: bool,
}

pub struct Runtime {
    store: Arc<Store>,
    config: Config,
    models: Arc<Mutex<Vec<ModelInfo>>>,
    launcher: Arc<dyn PiLauncher>,
    push: Option<Arc<Push>>,
    inner: Mutex<RuntimeInner>,
}

impl Runtime {
    pub fn new(
        store: Arc<Store>,
        config: Config,
        models: Arc<Mutex<Vec<ModelInfo>>>,
        push: Option<Arc<Push>>,
    ) -> Arc<Self> {
        Self::with_launcher(store, config, models, Arc::new(DefaultPiLauncher), push)
    }

    pub fn with_launcher(
        store: Arc<Store>,
        config: Config,
        models: Arc<Mutex<Vec<ModelInfo>>>,
        launcher: Arc<dyn PiLauncher>,
        push: Option<Arc<Push>>,
    ) -> Arc<Self> {
        let unfinished: Vec<(String, String, i64)> = store.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached("SELECT id,state,unresolved FROM sessions WHERE state IN ('queued','running','waiting','stopping')")
                .unwrap();
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .unwrap()
                .flatten()
                .collect()
        });
        for (id, st, unr) in unfinished {
            store.set_state(
                &id,
                "interrupted",
                "実行管理が再起動しました。自動再実行は行いません。",
                st != "queued" || unr != 0,
            );
            store.append_event(&id, "dialog_clear", &json!({}));
        }

        let pending_reqs: Vec<(String, String)> = store.with_conn(|conn| {
            let mut stmt = conn.prepare_cached("SELECT id,result FROM requests").unwrap();
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .flatten()
                .collect()
        });
        for (id, res_str) in pending_reqs {
            if let Ok(val) = serde_json::from_str::<Value>(&res_str) {
                if matches!(val.get("delivery").and_then(|v| v.as_str()), Some("queued" | "sending")) {
                    store.update_request_result(&id, json!({ "delivery": "unknown" }));
                }
            }
        }

        Arc::new(Self {
            store,
            config,
            models,
            launcher,
            push,
            inner: Mutex::new(RuntimeInner {
                runs: HashMap::new(),
                last_metrics: HashMap::new(),
                waiting: VecDeque::new(),
                retry_abort: None,
                closing: false,
            }),
        })
    }

    pub fn active_run_count(&self) -> usize {
        self.inner.lock().runs.len()
    }

    pub fn has_run(&self, session_id: &str) -> bool {
        self.inner.lock().runs.contains_key(session_id)
    }

    pub fn summary(&self, session: &SessionRow) -> Value {
        let pi_cfg = self.config.pi.as_ref();
        let default_provider = pi_cfg.map(|p| p.provider.as_str()).unwrap_or("");
        let default_model = pi_cfg.map(|p| p.model.as_str()).unwrap_or("");

        let (cleanup_pending, pending_dialog, can_queue, metrics) = {
            let inner = self.inner.lock();
            if let Some(run_arc) = inner.runs.get(&session.id) {
                let run = run_arc.lock();
                (
                    run.work_finished.is_some(),
                    run.dialog.clone(),
                    run.accepting,
                    run.metrics.as_ref().map(|m| m.snapshot()),
                )
            } else {
                (false, None, false, inner.last_metrics.get(&session.id).cloned())
            }
        };

        let stats: Value = session
            .stats
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or(Value::Null);

        json!({
            "id": session.id,
            "project": session.project,
            "title": session.title,
            "state": session.state,
            "updated": session.updated,
            "archived": session.archived,
            "path": session.path,
            "piId": session.pi_id,
            "model": session.model.as_deref().unwrap_or(default_model),
            "provider": session.provider.as_deref().unwrap_or(default_provider),
            "run": session.run,
            "unresolved": session.unresolved,
            "cleanupPending": cleanup_pending,
            "pending": pending_dialog,
            "canQueue": can_queue,
            "stats": stats,
            "metrics": metrics,
            "kind": session.kind,
            "pinned": session.pinned,
            "webSearch": session.web_search,
            "autoReview": session.auto_review,
            "systemPrompt": session.system_prompt,
        })
    }

    pub fn start(
        self: &Arc<Self>,
        mut session: SessionRow,
        req_id: &str,
        text: String,
        images: Vec<Value>,
    ) -> Result<Value, Problem> {
        if self.inner.lock().closing {
            return Err(Problem::new(
                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                "実行管理が停止処理中です。",
            ));
        }
        if is_active_state(&session.state) || session.unresolved || session.archived {
            return Err(Problem::conflict("このセッションでは新しい実行を開始できません。"));
        }
        let run_id = Uuid::new_v4().to_string();
        self.store.with_conn(|conn| {
            let _ = conn
                .prepare_cached("UPDATE sessions SET run=? WHERE id=?")
                .unwrap()
                .execute(params![&run_id, &session.id]);
        });
        let mut body = json!({
            "text": redact(&text, 32_000),
            "mode": "start",
            "request": req_id,
        });
        if !images.is_empty() {
            let meta: Vec<Value> = images
                .iter()
                .map(|img| json!({ "mimeType": img.get("mimeType").cloned().unwrap_or(Value::Null) }))
                .collect();
            body.as_object_mut().unwrap().insert("images".into(), Value::Array(meta));
        }
        self.store.append_event(&session.id, "instruction", &body);
        self.store
            .set_state(&session.id, "queued", "実行枠または作業フォルダの空きを待っています。", false);
        session.run = Some(run_id.clone());

        self.inner.lock().waiting.push_back(QueuedRun {
            session: session.clone(),
            req_id: req_id.to_string(),
            text,
            images,
            mode: "start".into(),
        });
        let this = Arc::clone(self);
        tokio::spawn(async move { this.drain() });
        Ok(json!({ "target": session.id, "run": run_id, "delivery": "queued" }))
    }

    pub fn compact(self: &Arc<Self>, mut session: SessionRow, req_id: &str) -> Result<Value, Problem> {
        if self.inner.lock().closing {
            return Err(Problem::new(
                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                "実行管理が停止処理中です。",
            ));
        }
        if is_active_state(&session.state)
            || session.unresolved
            || session.archived
            || session.pi_id.is_none()
        {
            return Err(Problem::conflict(
                "このセッションではコンテキスト圧縮を実行できません。",
            ));
        }
        let run_id = Uuid::new_v4().to_string();
        self.store.with_conn(|conn| {
            let _ = conn
                .prepare_cached("UPDATE sessions SET run=? WHERE id=?")
                .unwrap()
                .execute(params![&run_id, &session.id]);
        });
        self.store
            .set_state(&session.id, "queued", "コンテキスト圧縮の実行枠を待っています。", false);
        session.run = Some(run_id.clone());
        self.inner.lock().waiting.push_back(QueuedRun {
            session: session.clone(),
            req_id: req_id.to_string(),
            text: String::new(),
            images: Vec::new(),
            mode: "compact".into(),
        });
        let this = Arc::clone(self);
        tokio::spawn(async move { this.drain() });
        Ok(json!({ "target": session.id, "run": run_id, "delivery": "queued" }))
    }

    pub fn queued_instruction(
        self: &Arc<Self>,
        session: &SessionRow,
        req_id: &str,
        run_id: Option<&str>,
        mode: &str,
        text: String,
        images: Vec<Value>,
    ) -> Result<Value, Problem> {
        let run_arc = self
            .inner
            .lock()
            .runs
            .get(&session.id)
            .cloned()
            .ok_or_else(|| Problem::conflict("実行状態が変わりました。最新状態を確認してください。"))?;
        {
            let run = run_arc.lock();
            if !run.accepting
                || run.stop
                || run_id != session.run.as_deref()
                || !matches!(session.state.as_str(), "running" | "waiting")
            {
                return Err(Problem::conflict(
                    "実行状態が変わりました。最新状態を確認してください。",
                ));
            }
        }
        self.store.append_event(
            &session.id,
            "instruction",
            &json!({ "text": redact(&text, 32_000), "mode": mode, "request": req_id }),
        );
        let this = Arc::clone(self);
        let req = req_id.to_string();
        let mode_s = mode.to_string();
        tokio::spawn(async move {
            let (pi, ok, sid) = {
                let run = run_arc.lock();
                (run.pi.clone(), run.accepting && !run.stop, run.session.id.clone())
            };
            if !ok || pi.is_none() {
                this.delivery(&sid, &req, "failed", Some("実行が終了したため送信されませんでした。"));
                return;
            }
            let args = if images.is_empty() {
                json!({ "message": text })
            } else {
                json!({ "message": text, "images": images })
            };
            match pi.unwrap().call(&mode_s, args, Duration::from_secs(15)).await {
                Ok(data) => {
                    let disp = data.get("disposition").and_then(|v| v.as_str()).unwrap_or("accepted");
                    this.delivery(&sid, &req, disp, None);
                }
                Err((msg, rejected)) => {
                    this.delivery(&sid, &req, if rejected { "failed" } else { "unknown" }, Some(&redact(&msg, 4000)));
                }
            }
        });
        Ok(json!({ "target": session.id, "run": run_id, "delivery": "sending" }))
    }

    pub fn stop(
        self: &Arc<Self>,
        session: &SessionRow,
        req_id: &str,
        run_id: Option<&str>,
    ) -> Result<Value, Problem> {
        if !is_active_state(&session.state) || session.state == "stopping" || run_id != session.run.as_deref() {
            return Err(Problem::conflict("停止対象の実行状態が変わりました。"));
        }
        if session.state == "queued" {
            let mut inner = self.inner.lock();
            if let Some(pos) = inner.waiting.iter().position(|w| w.session.id == session.id) {
                let entry = inner.waiting.remove(pos).unwrap();
                drop(inner);
                self.store.update_request_result(&entry.req_id, json!({ "delivery": "cancelled" }));
                self.store.append_event(
                    &session.id,
                    "delivery",
                    &json!({ "request": entry.req_id, "delivery": "cancelled" }),
                );
            }
            self.store
                .set_state(&session.id, "stopped", "待機中の指示を取り消しました。", false);
            return Ok(json!({ "target": session.id, "delivery": "accepted" }));
        }

        let run_arc = self
            .inner
            .lock()
            .runs
            .get(&session.id)
            .cloned()
            .ok_or_else(|| Problem::conflict("停止対象の実行がありません。"))?;
        {
            let mut run = run_arc.lock();
            if run.terminal.is_some() {
                return Err(Problem::conflict(
                    "Pi は処理を終えています。残存プロセスの終了を確認中です。",
                ));
            }
            run.stop = true;
            run.accepting = false;
        }
        self.store
            .set_state(&session.id, "stopping", "Pi の停止と作業プロセスの終了を待っています。", true);

        let this = Arc::clone(self);
        let req = req_id.to_string();
        tokio::spawn(async move {
            this.abort_run(&run_arc, Some(&req)).await;
        });
        Ok(json!({ "target": session.id, "delivery": "sending" }))
    }

    pub fn answer(
        self: &Arc<Self>,
        session: &SessionRow,
        req_id: &str,
        body: &Value,
    ) -> Result<Value, Problem> {
        let run_arc = self
            .inner
            .lock()
            .runs
            .get(&session.id)
            .cloned()
            .ok_or_else(|| Problem::conflict("この入力要求は終了または回答済みです。"))?;
        let (response_payload, pi) = {
            let mut run = run_arc.lock();
            let dialog = run
                .dialog
                .as_ref()
                .ok_or_else(|| Problem::conflict("この入力要求は終了または回答済みです。"))?;
            let dialog_id = dialog.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let method = dialog.get("method").and_then(|v| v.as_str()).unwrap_or("");
            let deadline = dialog.get("deadline").and_then(|v| v.as_i64());
            if body.get("dialog").and_then(|v| v.as_str()) != Some(dialog_id)
                || run.stop
                || session.state != "waiting"
                || deadline.map(|d| now_ms() >= d).unwrap_or(false)
            {
                return Err(Problem::conflict("この入力要求は終了または回答済みです。"));
            }
            let mut resp = json!({ "type": "extension_ui_response", "id": dialog_id });
            if body.get("cancelled").and_then(|v| v.as_bool()) == Some(true) {
                resp["cancelled"] = json!(true);
            } else if method == "confirm" && body.get("confirmed").and_then(|v| v.as_bool()).is_some() {
                resp["confirmed"] = body["confirmed"].clone();
            } else if method == "select" {
                let idx = body
                    .get("value")
                    .and_then(|v| v.as_u64())
                    .map(|u| u as usize)
                    .ok_or_else(|| Problem::bad_request("入力形式が無効です。"))?;
                let opt = run
                    .options
                    .get(idx)
                    .cloned()
                    .ok_or_else(|| Problem::bad_request("入力形式が無効です。"))?;
                resp["value"] = json!(opt);
            } else if matches!(method, "input" | "editor") {
                let val = body
                    .get("value")
                    .and_then(|v| v.as_str())
                    .filter(|s| s.len() <= 16_000)
                    .ok_or_else(|| Problem::bad_request("入力形式が無効です。"))?;
                resp["value"] = json!(val);
            } else {
                return Err(Problem::bad_request("入力形式が無効です。"));
            }
            let cleared_id = dialog_id.to_string();
            if let Some(h) = run.dialog_abort.take() {
                h.abort();
            }
            run.dialog = None;
            let next_phase = if run.active_tools.is_empty() { "llm" } else { "tool" };
            let active_tool = run.metrics.as_ref().and_then(|m| m.active_tool.clone());
            if let Some(ref mut m) = run.metrics {
                m.switch(next_phase, active_tool);
            }
            self.store
                .append_event(&session.id, "dialog_clear", &json!({ "id": cleared_id }));
            self.store
                .set_state(&session.id, "running", "入力を Pi に送信しています。", true);
            (resp, run.pi.clone())
        };

        let this = Arc::clone(self);
        let sid = session.id.clone();
        let req = req_id.to_string();
        tokio::spawn(async move {
            if let Some(pi) = pi {
                if pi.write(&response_payload).is_ok() {
                    this.delivery(&sid, &req, "written", Some("Pi RPC の入力経路に書き込みました。"));
                    return;
                }
            }
            this.delivery(&sid, &req, "unknown", Some("Pi への入力到達を確認できません。"));
        });
        Ok(json!({ "target": session.id, "delivery": "sending" }))
    }

    fn delivery(&self, session_id: &str, req_id: &str, delivery: &str, detail: Option<&str>) {
        self.store.update_request_result(req_id, json!({ "delivery": delivery }));
        self.store.append_event(
            session_id,
            "delivery",
            &json!({ "request": req_id, "delivery": delivery, "detail": detail }),
        );
    }

    fn drain(self: &Arc<Self>) {
        let mut to_launch: Vec<Arc<Mutex<ActiveRun>>> = Vec::new();
        let schedule_retry: bool;
        {
            let mut inner = self.inner.lock();
            if let Some(h) = inner.retry_abort.take() {
                h.abort();
            }
            if inner.closing {
                return;
            }
            let mut reserved: Vec<String> = self.store.with_conn(|conn| {
                let mut stmt = conn
                    .prepare_cached("SELECT p.root FROM sessions s JOIN projects p ON s.project=p.id WHERE s.unresolved=1 AND s.kind!='chat'")
                    .unwrap();
                stmt.query_map([], |r| r.get::<_, String>(0))
                    .unwrap()
                    .flatten()
                    .collect()
            });

            let mut idx = 0;
            while idx < inner.waiting.len() && inner.runs.len() < self.config.max_concurrent {
                let entry = &inner.waiting[idx];
                let is_chat = entry.session.kind == "chat";
                let overlaps = !is_chat
                    && entry
                        .session
                        .root
                        .as_deref()
                        .map(|r| reserved.iter().any(|res| contains(res, r) || contains(r, res)))
                        .unwrap_or(false);
                if inner.runs.contains_key(&entry.session.id) || overlaps {
                    idx += 1;
                    continue;
                }
                let entry = inner.waiting.remove(idx).unwrap();
                if !is_chat {
                    if let Some(ref r) = entry.session.root {
                        reserved.push(r.clone());
                    }
                }
                let sid = entry.session.id.clone();
                let run_arc = Arc::new(Mutex::new(ActiveRun {
                    session: entry.session,
                    req_id: entry.req_id,
                    text: entry.text,
                    images: entry.images,
                    mode: entry.mode,
                    pi: None,
                    dialog: None,
                    dialog_abort: None,
                    options: Vec::new(),
                    accepting: false,
                    stop: false,
                    work_finished: None,
                    terminal: None,
                    active_tools: HashMap::new(),
                    tool_updates: HashMap::new(),
                    stream_parts: Vec::new(),
                    flush_abort: None,
                    last_assistant_text: None,
                    metrics: None,
                    error: None,
                }));
                self.store.set_state(&sid, "running", "Pi を起動しています。", true);
                inner.runs.insert(sid, Arc::clone(&run_arc));
                to_launch.push(run_arc);
            }
            schedule_retry = !inner.waiting.is_empty() && inner.runs.len() < self.config.max_concurrent;
            if schedule_retry {
                let this = Arc::clone(self);
                let h = tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    this.drain();
                });
                inner.retry_abort = Some(h.abort_handle());
            }
        }

        for run_arc in to_launch {
            let this = Arc::clone(self);
            tokio::spawn(async move {
                this.execute_run(run_arc).await;
            });
        }
    }

    async fn refresh_stats(&self, run_arc: &Arc<Mutex<ActiveRun>>) {
        let (pi, sid) = {
            let run = run_arc.lock();
            if run.stop {
                return;
            }
            (run.pi.clone(), run.session.id.clone())
        };
        let Some(pi) = pi else { return };
        if let Ok(stats) = pi.call("get_session_stats", json!({}), Duration::from_secs(8)).await {
            if stats.get("contextUsage").is_some() || stats.get("tokens").is_some() {
                let summary = json!({
                    "tokens": stats.get("tokens").cloned().unwrap_or(Value::Null),
                    "cost": stats.get("cost").and_then(|v| v.as_f64()),
                    "contextUsage": stats.get("contextUsage").cloned().unwrap_or(Value::Null),
                    "userMessages": stats.get("userMessages").cloned().unwrap_or(Value::Null),
                    "assistantMessages": stats.get("assistantMessages").cloned().unwrap_or(Value::Null),
                    "toolCalls": stats.get("toolCalls").cloned().unwrap_or(Value::Null),
                    "totalMessages": stats.get("totalMessages").cloned().unwrap_or(Value::Null),
                });
                let encoded = serde_json::to_string(&summary).unwrap_or_default();
                self.store.with_conn(|conn| {
                    let _ = conn
                        .prepare_cached("UPDATE sessions SET stats=? WHERE id=?")
                        .unwrap()
                        .execute(params![encoded, &sid]);
                });
                self.store.bump_version();
            }
        }
    }

    async fn execute_run(self: &Arc<Self>, run_arc: Arc<Mutex<ActiveRun>>) {
        let (session, req_id, mode, text, images) = {
            let run = run_arc.lock();
            (
                run.session.clone(),
                run.req_id.clone(),
                run.mode.clone(),
                run.text.clone(),
                run.images.clone(),
            )
        };

        let result: Result<(), (String, bool)> = async {
            if session.kind != "chat" {
                let path = safe_directory(session.path.as_deref().unwrap_or(""))
                    .map_err(|e| (e.message, false))?;
                let root = tree_root(&path)
                    .await
                    .map_err(|e| (e.message, false))?
                    .unwrap_or_else(|| path.clone());
                if canonical_key(&path) != canonical_key(session.path.as_deref().unwrap_or(""))
                    || canonical_key(&root) != canonical_key(session.root.as_deref().unwrap_or(""))
                {
                    return Err((
                        "登録時の作業ツリーと一致しません。ローカルで登録を見直してください。".into(),
                        false,
                    ));
                }
            }

            if run_arc.lock().stop || self.inner.lock().closing {
                self.finish_run(&run_arc, "stopped", "Pi を起動する前に停止しました。", false);
                return Ok(());
            }

            let Some(pi_cfg) = self.config.pi.clone() else {
                return Err(("Pi 設定がありません。".into(), false));
            };
            let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
            let pi = self
                .launcher
                .launch(&pi_cfg, &self.config.data, &session, ev_tx)
                .await
                .map_err(|e| (e, false))?;
            run_arc.lock().pi = Some(Arc::clone(&pi));

            let this_ev = Arc::clone(self);
            let run_ev = Arc::clone(&run_arc);
            tokio::spawn(async move {
                while let Some(ev) = ev_rx.recv().await {
                    match ev {
                        PiEvent::Message(msg) => this_ev.record(&run_ev, msg),
                        PiEvent::Closed(info) => {
                            this_ev.handle_closed(&run_ev, info);
                            break;
                        }
                    }
                }
            });

            let state = pi.call("get_state", json!({}), Duration::from_secs(25)).await?;
            let exp_provider = session.provider.as_deref().unwrap_or(&pi_cfg.provider);
            let exp_model = session.model.as_deref().unwrap_or(&pi_cfg.model);
            let exp_base = self
                .models
                .lock()
                .iter()
                .find(|m| m.provider == exp_provider && m.id == exp_model)
                .map(|m| m.base_url.clone())
                .unwrap_or_else(|| pi_cfg.base_url.clone());

            let got_model = state.get("model");
            if got_model.and_then(|m| m.get("provider")).and_then(|v| v.as_str()) != Some(exp_provider)
                || got_model.and_then(|m| m.get("id")).and_then(|v| v.as_str()) != Some(exp_model)
                || !same_url(got_model.and_then(|m| m.get("baseUrl")).and_then(|v| v.as_str()), &exp_base)
            {
                return Err(("Pi のプロバイダー、モデルまたは接続先が設定値と一致しません。".into(), false));
            }

            let state_sid = state
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| ("Pi の保存済みセッションが登録内容と一致しません。".into(), false))?;
            if state.get("sessionFile").and_then(|v| v.as_str()) != Some(pi.session_file())
                || (session.pi_id.as_deref().is_some()
                    && session.pi_id.as_deref() != Some(state_sid)
                    && pi.session_exists())
            {
                return Err(("Pi の保存済みセッションが登録内容と一致しません。".into(), false));
            }
            self.store.with_conn(|conn| {
                let _ = conn
                    .prepare_cached("UPDATE sessions SET pi_id=? WHERE id=?")
                    .unwrap()
                    .execute(params![state_sid, &session.id]);
            });

            if run_arc.lock().stop || self.inner.lock().closing {
                let mut run = run_arc.lock();
                if run.terminal.is_none() {
                    run.terminal = Some(("stopped".into(), "指示を送る前に停止しました。".into(), false));
                }
                pi.end();
                return Ok(());
            }

            self.store.update_request_result(&req_id, json!({ "delivery": "sending" }));

            if mode == "compact" {
                run_arc.lock().metrics.get_or_insert_with(RunMetrics::new).switch("compaction", None);
                match pi
                    .call("compact", json!({ "customInstructions": COMPACT_INSTRUCTIONS }), Duration::from_secs(180))
                    .await
                {
                    Ok(compacted) => {
                        self.delivery(&session.id, &req_id, "accepted", None);
                        self.refresh_stats(&run_arc).await;
                        let before = compacted
                            .get("tokensBefore")
                            .and_then(|v| v.as_f64())
                            .map(|n| format!("{}k", (n / 1000.0).round() as i64))
                            .unwrap_or_else(|| "?".into());
                        let after = compacted
                            .get("estimatedTokensAfter")
                            .and_then(|v| v.as_f64())
                            .map(|n| format!("{}k", (n / 1000.0).round() as i64))
                            .unwrap_or_else(|| "?".into());
                        self.store.append_event(
                            &session.id,
                            "notice",
                            &json!({ "text": format!("コンテキストを圧縮しました（{before} → {after} tokens）。") }),
                        );
                        let mut run = run_arc.lock();
                        if run.terminal.is_none() {
                            run.terminal = Some(("complete".into(), "コンテキストの圧縮が完了しました。".into(), false));
                        }
                    }
                    Err((msg, _)) if msg.to_ascii_lowercase().contains("nothing to compact") || msg.to_ascii_lowercase().contains("too small") => {
                        self.delivery(&session.id, &req_id, "accepted", None);
                        self.store.append_event(
                            &session.id,
                            "notice",
                            &json!({ "text": "セッションがまだ小さいため、コンテキスト圧縮は不要でした。" }),
                        );
                        let mut run = run_arc.lock();
                        if run.terminal.is_none() {
                            run.terminal = Some(("complete".into(), "コンテキスト圧縮は不要でした。".into(), false));
                        }
                    }
                    Err(e) => return Err(e),
                }
                pi.end();
                return Ok(());
            }

            let prompt_args = if images.is_empty() {
                json!({ "message": text })
            } else {
                json!({ "message": text, "images": images })
            };
            let resp = pi.call("prompt", prompt_args, Duration::from_secs(180)).await?;
            let disp = resp.get("disposition").and_then(|v| v.as_str()).unwrap_or("accepted");
            self.delivery(&session.id, &req_id, disp, None);
            let mut run = run_arc.lock();
            if !run.stop && run.terminal.is_none() && disp != "handled" {
                run.accepting = true;
            }
            if disp == "handled" && run.terminal.is_none() {
                run.terminal = Some((
                    if run.stop { "stopped" } else { "complete" }.into(),
                    "Pi の入力ハンドラーが指示を処理しました。".into(),
                    false,
                ));
                pi.end();
            }
            Ok(())
        }
        .await;

        if let Err((msg, rejected)) = result {
            let pi = {
                let mut run = run_arc.lock();
                if run.terminal.is_none() {
                    let prev_delivery: Option<String> = self.store.with_conn(|conn| {
                        conn.prepare_cached("SELECT result FROM requests WHERE id=?")
                            .unwrap()
                            .query_row(params![&req_id], |r| r.get::<_, String>(0))
                            .optional()
                            .unwrap_or(None)
                            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                            .and_then(|v| v.get("delivery").and_then(|d| d.as_str()).map(String::from))
                    });
                    let uncertain = run.pi.is_some() && !rejected && prev_delivery.as_deref() == Some("sending");
                    run.terminal = Some((
                        if uncertain { "interrupted" } else { "failed" }.into(),
                        redact(&msg, 4000),
                        uncertain,
                    ));
                    self.delivery(&session.id, &req_id, if uncertain { "unknown" } else { "failed" }, None);
                }
                run.pi.clone()
            };
            if let Some(pi) = pi {
                pi.end();
            } else {
                let (st, reason, unr) = run_arc
                    .lock()
                    .terminal
                    .clone()
                    .unwrap_or_else(|| ("failed".into(), redact(&msg, 4000), false));
                self.finish_run(&run_arc, &st, &reason, unr);
            }
        }
    }

    fn flush_stream(&self, run: &mut ActiveRun) {
        if let Some(h) = run.flush_abort.take() {
            h.abort();
        }
        if !run.stream_parts.is_empty() {
            let joined = run.stream_parts.concat();
            run.stream_parts.clear();
            if !joined.is_empty() {
                self.store
                    .append_event(&run.session.id, "stream", &json!({ "text": redact(&joined, 24_000) }));
            }
        }
    }

    fn record(self: &Arc<Self>, run_arc: &Arc<Mutex<ActiveRun>>, message: Value) {
        let Some(ty) = message.get("type").and_then(|v| v.as_str()) else {
            return;
        };
        let mut run = run_arc.lock();
        if run.work_finished.is_some() {
            return;
        }
        let sid = run.session.id.clone();

        match ty {
            "agent_start" => {
                run.error = None;
                run.metrics.get_or_insert_with(RunMetrics::new).switch("llm", None);
            }
            "turn_start" => {
                run.metrics.get_or_insert_with(RunMetrics::new).switch("llm", None);
            }
            "turn_end" | "message_start" | "agent_end" => {}
            "message_update" => {
                if let Some(delta) = message
                    .get("assistantMessageEvent")
                    .filter(|e| e.get("type").and_then(|v| v.as_str()) == Some("text_delta"))
                    .and_then(|e| e.get("delta"))
                    .and_then(|v| v.as_str())
                {
                    if !delta.is_empty() {
                        run.stream_parts.push(delta.to_string());
                        if run.flush_abort.is_none() {
                            let this = Arc::clone(self);
                            let run_ref = Arc::clone(run_arc);
                            let h = tokio::spawn(async move {
                                tokio::time::sleep(Duration::from_millis(75)).await;
                                let mut r = run_ref.lock();
                                r.flush_abort = None;
                                this.flush_stream(&mut r);
                            });
                            run.flush_abort = Some(h.abort_handle());
                        }
                    }
                }
            }
            "message_end" => {
                self.flush_stream(&mut run);
                if let Some(content) = message.get("message") {
                    match content.get("role").and_then(|v| v.as_str()) {
                        Some("assistant") => {
                            run.metrics.get_or_insert_with(RunMetrics::new).inference.responses += 1;
                            let text = output_text(content.get("content"), 48_000);
                            if !text.is_empty() {
                                run.last_assistant_text = Some(text.clone());
                                self.store.append_event(&sid, "assistant", &json!({ "text": text }));
                            } else {
                                self.store.append_event(&sid, "stream_end", &json!({}));
                            }
                            let stop_reason = content.get("stopReason").and_then(|v| v.as_str());
                            if stop_reason == Some("error") {
                                let err = content
                                    .get("errorMessage")
                                    .and_then(|v| v.as_str())
                                    .map(|s| redact(s, 4000))
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or_else(|| "モデルによる処理が失敗しました。".into());
                                run.error = Some(err.clone());
                                self.store.append_event(&sid, "model_error", &json!({ "text": err }));
                            } else if stop_reason == Some("length") && text.is_empty() {
                                let err = "モデルの応答が出力上限（maxTokens）に達して途切れました。".to_string();
                                run.error = Some(err.clone());
                                self.store.append_event(&sid, "model_error", &json!({ "text": err }));
                            } else if stop_reason != Some("aborted") {
                                run.error = None;
                            }
                            let this = Arc::clone(self);
                            let run_ref = Arc::clone(run_arc);
                            tokio::spawn(async move { this.refresh_stats(&run_ref).await });
                        }
                        Some("user") => {
                            let text = output_text(content.get("content"), 32_000);
                            if !text.is_empty() {
                                self.store.append_event(&sid, "applied", &json!({ "text": text }));
                            }
                        }
                        _ => {}
                    }
                }
            }
            "tool_execution_start" => {
                let call = redact(message.get("toolCallId").and_then(|v| v.as_str()).unwrap_or(""), 140);
                let tool = redact(message.get("toolName").and_then(|v| v.as_str()).unwrap_or(""), 200);
                run.active_tools.insert(call.clone(), tool.clone());
                let m = run.metrics.get_or_insert_with(RunMetrics::new);
                m.switch("tool", Some(tool.clone()));
                m.tool_count += 1;
                let args_str = redact(&serde_json::to_string(message.get("args").unwrap_or(&Value::Null)).unwrap_or_default(), 10_000);
                self.store.append_event(&sid, "tool", &json!({ "call": call, "tool": tool, "phase": "start", "args": args_str }));
            }
            "tool_execution_update" => {
                let call = redact(message.get("toolCallId").and_then(|v| v.as_str()).unwrap_or(""), 140);
                let tool = redact(message.get("toolName").and_then(|v| v.as_str()).unwrap_or(""), 200);
                let now = now_ms();
                let last = run.tool_updates.get(&call).copied().unwrap_or(0);
                if now - last < 600 {
                    return;
                }
                run.tool_updates.insert(call.clone(), now);
                let partial = output_text(message.get("partialResult").and_then(|p| p.get("content")), 3000);
                self.store.append_event(&sid, "tool", &json!({ "call": call, "tool": tool, "phase": "update", "output": partial }));
            }
            "tool_execution_end" => {
                let call = redact(message.get("toolCallId").and_then(|v| v.as_str()).unwrap_or(""), 140);
                let tool = redact(message.get("toolName").and_then(|v| v.as_str()).unwrap_or(""), 200);
                run.active_tools.remove(&call);
                if run.active_tools.is_empty() {
                    run.metrics.get_or_insert_with(RunMetrics::new).switch("llm", None);
                }
                let res = message.get("result");
                let failed = message.get("isError").and_then(|v| v.as_bool()).unwrap_or(false)
                    || res.and_then(|r| r.get("isError")).and_then(|v| v.as_bool()).unwrap_or(false);
                let exit_code = res
                    .and_then(|r| r.get("structuredContent"))
                    .and_then(|s| s.get("exit_code"))
                    .and_then(|v| v.as_i64());
                let out_txt = output_text(res.and_then(|r| r.get("content")), 48_000);
                let output = if !out_txt.is_empty() {
                    out_txt
                } else {
                    redact(
                        res.and_then(|r| r.get("structuredContent"))
                            .and_then(|s| s.get("output"))
                            .and_then(|v| v.as_str())
                            .unwrap_or(""),
                        48_000,
                    )
                };
                self.store.append_event(
                    &sid,
                    "tool",
                    &json!({ "call": call, "tool": tool, "phase": "end", "failed": failed, "exitCode": exit_code, "output": output }),
                );
            }
            "extension_ui_request" => {
                let method = message.get("method").and_then(|v| v.as_str()).unwrap_or("");
                if method == "setStatus" && message["statusKey"] == "remotellm.inference" {
                    if let Some(text) = message["statusText"].as_str() {
                        run.metrics.get_or_insert_with(RunMetrics::new).inference.record(text);
                    }
                    return;
                }
                let is_dialog = matches!(method, "select" | "confirm" | "input" | "editor");
                let msg_id = message.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if is_dialog && !run.stop {
                    if run.dialog.is_some() {
                        if let Some(ref pi) = run.pi {
                            let _ = pi.write(&json!({ "type": "extension_ui_response", "id": msg_id, "cancelled": true }));
                        }
                        self.store.append_event(&sid, "notice", &json!({ "text": "並行する Pi の入力要求を取り消しました。" }));
                        return;
                    }
                    let opts: Vec<String> = message
                        .get("options")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str().map(String::from))
                                .take(60)
                                .collect()
                        })
                        .unwrap_or_default();
                    let timeout_ms = message
                        .get("timeout")
                        .and_then(|v| v.as_i64())
                        .filter(|&t| t > 0)
                        .map(|t| t.min(2_147_483_647));
                    let deadline = timeout_ms.map(|t| now_ms() + t);
                    let dialog = json!({
                        "id": msg_id,
                        "method": method,
                        "title": redact(message.get("title").and_then(|v| v.as_str()).unwrap_or(""), 4000),
                        "message": redact(message.get("message").and_then(|v| v.as_str()).unwrap_or(""), 4000),
                        "options": opts.iter().map(|o| redact(o, 1000)).collect::<Vec<_>>(),
                        "placeholder": redact(message.get("placeholder").and_then(|v| v.as_str()).unwrap_or(""), 500),
                        "prefill": redact(message.get("prefill").and_then(|v| v.as_str()).unwrap_or(""), 12_000),
                        "deadline": deadline,
                    });
                    run.options = opts;
                    run.dialog = Some(dialog.clone());
                    if let Some(t) = timeout_ms {
                        let this = Arc::clone(self);
                        let run_ref = Arc::clone(run_arc);
                        let did = msg_id.clone();
                        let s_id = sid.clone();
                        let h = tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(t as u64)).await;
                            let mut r = run_ref.lock();
                            if r.stop || r.dialog.as_ref().and_then(|d| d.get("id")).and_then(|v| v.as_str()) != Some(did.as_str()) {
                                return;
                            }
                            r.dialog = None;
                            r.dialog_abort = None;
                            this.store.append_event(&s_id, "dialog_clear", &json!({ "id": did }));
                            this.store.set_state(&s_id, "running", "入力要求の回答期限を過ぎました。", true);
                        });
                        run.dialog_abort = Some(h.abort_handle());
                    }
                    let active_tool = run.metrics.as_ref().and_then(|m| m.active_tool.clone());
                    run.metrics.get_or_insert_with(RunMetrics::new).switch("waiting", active_tool);
                    self.store.append_event(&sid, "dialog", &dialog);
                    self.store.set_state(&sid, "waiting", "Pi が入力を待っています。", true);
                    if let Some(ref push) = self.push {
                        let p = Arc::clone(push);
                        let sess = run.session.clone();
                        tokio::spawn(async move { p.notify(&sess, "waiting").await });
                    }
                } else if is_dialog {
                    if let Some(ref pi) = run.pi {
                        let _ = pi.write(&json!({ "type": "extension_ui_response", "id": msg_id, "cancelled": true }));
                    }
                } else {
                    let txt = message
                        .get("message")
                        .or_else(|| message.get("statusText"))
                        .and_then(|v| v.as_str())
                        .map(|s| redact(s, 4000))
                        .unwrap_or_else(|| format!("Pi 拡張 UI: {method}"));
                    self.store.append_event(&sid, "notice", &json!({ "text": txt }));
                }
            }
            "compaction_start" => {
                run.metrics.get_or_insert_with(RunMetrics::new).switch("compaction", None);
            }
            "compaction_end" => {
                let next_phase = if run.active_tools.is_empty() { "llm" } else { "tool" };
                let active_tool = run.metrics.as_ref().and_then(|m| m.active_tool.clone());
                run.metrics.get_or_insert_with(RunMetrics::new).switch(next_phase, active_tool);
            }
            "agent_settled" => {
                run.accepting = false;
                self.flush_stream(&mut run);
                if run.terminal.is_none() {
                    let aborted = message.get("aborted").and_then(|v| v.as_bool()).unwrap_or(false);
                    let pair = if run.stop || aborted {
                        ("stopped".into(), "Pi が中断を報告しました。".into(), false)
                    } else if let Some(ref e) = run.error {
                        ("failed".into(), e.clone(), false)
                    } else {
                        ("complete".into(), "Pi が実行の完了を報告しました。".into(), false)
                    };
                    run.terminal = Some(pair);
                }
                let this = Arc::clone(self);
                let run_ref = Arc::clone(run_arc);
                tokio::spawn(async move {
                    this.refresh_stats(&run_ref).await;
                    let r = run_ref.lock();
                    if !r.stop {
                        if let Some(ref pi) = r.pi {
                            pi.end();
                        }
                    }
                });
            }
            "remote_supervisor" => {
                if message.get("state").and_then(|v| v.as_str()) == Some("pi_exited") {
                    let code = message.get("code").and_then(|v| v.as_i64()).map(|c| c as i32);
                    let (st, reason) = self.work_result(&run, code);
                    self.finish_work(&mut run, &st, &reason, true);
                }
            }
            "remote_diagnostic" => {
                let source = message.get("source").and_then(|v| v.as_str()).unwrap_or("");
                let detail = message.get("detail").and_then(|v| v.as_str()).unwrap_or("");
                let txt = if source == "stderr" && (detail.contains("Wsl/Service/") || detail.contains("E_UNEXPECTED")) {
                    format!("WSL サービスが異常状態です（wsl --shutdown で再起動してください）: {}", redact(detail, 200))
                } else {
                    format!("Pi の診断を検出しました（{source}）。")
                };
                self.store.append_event(&sid, "notice", &json!({ "text": txt }));
            }
            _ => {
                self.store
                    .append_event(&sid, "notice", &json!({ "text": format!("Pi イベント: {}", redact(ty, 120)) }));
            }
        }
    }

    fn work_result(&self, run: &ActiveRun, code: Option<i32>) -> (String, String) {
        let (st, reason, _) = run
            .terminal
            .clone()
            .unwrap_or_else(|| ("interrupted".into(), "Pi が完了イベントを返さずに終了しました。".into(), false));
        if !run.active_tools.is_empty() && st == "complete" {
            return (
                "interrupted".into(),
                "Pi は終了しましたが、ツールの終了結果を取得できませんでした。".into(),
            );
        }
        if let Some(c) = code {
            if c != 0 && (st == "complete" || st == "stopped") {
                return ("failed".into(), format!("Pi の終了コード {c}。"));
            }
        }
        (st, reason)
    }

    fn finish_work(&self, run: &mut ActiveRun, state: &str, reason: &str, unresolved: bool) {
        run.work_finished = Some(state.to_string());
        run.accepting = false;
        run.dialog = None;
        if let Some(h) = run.dialog_abort.take() {
            h.abort();
        }
        self.flush_stream(run);
        for (call, tool) in &run.active_tools {
            self.store.append_event(
                &run.session.id,
                "tool",
                &json!({ "call": call, "tool": tool, "phase": "unknown" }),
            );
        }
        self.store.append_event(&run.session.id, "dialog_clear", &json!({}));
        self.store.set_state(&run.session.id, state, reason, unresolved);

        let prev_delivery: Option<String> = self.store.with_conn(|conn| {
            conn.prepare_cached("SELECT result FROM requests WHERE id=?")
                .unwrap()
                .query_row(params![&run.req_id], |r| r.get::<_, String>(0))
                .optional()
                .unwrap_or(None)
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|v| v.get("delivery").and_then(|d| d.as_str()).map(String::from))
        });
        if matches!(prev_delivery.as_deref(), Some("queued" | "sending")) {
            let delivery = if state == "stopped" && run.pi.is_none() { "cancelled" } else { "unknown" };
            self.store.update_request_result(&run.req_id, json!({ "delivery": delivery }));
            self.store.append_event(
                &run.session.id,
                "delivery",
                &json!({ "request": run.req_id, "delivery": delivery }),
            );
        }

        if matches!(state, "complete" | "failed" | "interrupted") {
            if let Some(ref push) = self.push {
                let p = Arc::clone(push);
                let sess = run.session.clone();
                let st = state.to_string();
                tokio::spawn(async move { p.notify(&sess, &st).await });
            }
        }
    }

    fn handle_closed(self: &Arc<Self>, run_arc: &Arc<Mutex<ActiveRun>>, info: PiCloseInfo) {
        let blocked = "残存プロセスの終了を確認できません。作業フォルダはロックされたままです。";
        let (st, reason, unr) = {
            let run = run_arc.lock();
            if let Some(ref wf) = run.work_finished {
                (
                    wf.clone(),
                    if info.drained {
                        "WSL 内の子プロセスの終了を確認しました。".to_string()
                    } else {
                        blocked.to_string()
                    },
                    !info.drained,
                )
            } else {
                let (s, r) = self.work_result(&run, info.code);
                if (info.supervised && !info.drained)
                    || (!info.supervised
                        && (run.terminal.as_ref().map(|t| t.0.as_str()) == Some("stopped")
                            || !run.active_tools.is_empty()))
                {
                    ("interrupted".into(), blocked.into(), true)
                } else {
                    (s, r, false)
                }
            }
        };
        self.finish_run(run_arc, &st, &reason, unr);
    }

    fn finish_run(self: &Arc<Self>, run_arc: &Arc<Mutex<ActiveRun>>, state: &str, reason: &str, unresolved: bool) {
        let sid = run_arc.lock().session.id.clone();
        {
            let mut inner = self.inner.lock();
            if !inner.runs.contains_key(&sid) {
                return;
            }
            let mut run = run_arc.lock();
            if let Some(ref mut m) = run.metrics {
                m.switch("done", None);
                inner.last_metrics.insert(sid.clone(), m.snapshot());
                self.store.append_event(
                    &sid,
                    "metrics",
                    &json!({
                        "state": state,
                        "totalMs": (now_ms() - m.started_at).max(0),
                        "llmMs": m.llm_ms,
                        "toolMs": m.tool_ms,
                        "compactionMs": m.compaction_ms,
                        "waitingMs": m.waiting_ms,
                        "toolCount": m.tool_count,
                        "inference": m.inference,
                    }),
                );
            }
            inner.runs.remove(&sid);
        }

        let (should_summarize, sess_snap, user_text, assistant_text) = {
            let mut run = run_arc.lock();
            if let Some(ref pi) = run.pi {
                if !pi.session_exists() {
                    self.store.with_conn(|conn| {
                        let _ = conn
                            .prepare_cached("UPDATE sessions SET pi_id=NULL WHERE id=?")
                            .unwrap()
                            .execute(params![&sid]);
                    });
                }
            }
            if run.work_finished.is_some() {
                self.store.with_conn(|conn| {
                    let _ = conn
                        .prepare_cached("UPDATE sessions SET unresolved=? WHERE id=?")
                        .unwrap()
                        .execute(params![i64::from(unresolved), &sid]);
                });
                self.store.append_event(&sid, "notice", &json!({ "text": reason }));
            } else {
                self.finish_work(&mut run, state, reason, unresolved);
            }
            let do_title = state == "complete"
                && !unresolved
                && run.mode != "compact"
                && run.session.auto_title
                && run.last_assistant_text.is_some();
            (
                do_title,
                run.session.clone(),
                run.text.clone(),
                run.last_assistant_text.clone().unwrap_or_default(),
            )
        };

        if should_summarize {
            if let Some(pi_cfg) = self.config.pi.clone() {
                let store = Arc::clone(&self.store);
                let launcher = Arc::clone(&self.launcher);
                tokio::spawn(async move {
                    let title = launcher
                        .summarize_title(&pi_cfg, &sess_snap, &user_text, &assistant_text)
                        .await;
                    let clean: String = title
                        .as_deref()
                        .unwrap_or("")
                        .trim()
                        .chars()
                        .take(120)
                        .collect();
                    if !clean.is_empty() {
                        store.with_conn(|conn| {
                            let _ = conn
                                .prepare_cached("UPDATE sessions SET title=?,auto_title=0,updated=? WHERE id=? AND auto_title=1")
                                .unwrap()
                                .execute(params![&clean, stamp(), &sess_snap.id]);
                        });
                    } else {
                        store.with_conn(|conn| {
                            let _ = conn
                                .prepare_cached("UPDATE sessions SET auto_title=0 WHERE id=? AND auto_title=1")
                                .unwrap()
                                .execute(params![&sess_snap.id]);
                        });
                    }
                    store.bump_version();
                    store.notify_session(&sess_snap.id);
                });
            }
        }

        self.drain();
    }

    async fn abort_run(&self, run_arc: &Arc<Mutex<ActiveRun>>, req_id: Option<&str>) {
        let (pi, sid, dialog_id) = {
            let mut run = run_arc.lock();
            let did = run.dialog.take().and_then(|d| d.get("id").and_then(|v| v.as_str()).map(String::from));
            if let Some(h) = run.dialog_abort.take() {
                h.abort();
            }
            (run.pi.clone(), run.session.id.clone(), did)
        };
        let Some(pi) = pi else {
            if let Some(req) = req_id {
                self.delivery(&sid, req, "accepted", None);
            }
            return;
        };
        let res = async {
            let _ = pi.call("clear_queue", json!({}), Duration::from_secs(10)).await?;
            if let Some(did) = dialog_id {
                self.store.append_event(&sid, "dialog_clear", &json!({ "id": did }));
                let _ = pi.write(&json!({ "type": "extension_ui_response", "id": did, "cancelled": true }));
            }
            let _ = pi.call("abort", json!({}), Duration::from_secs(10)).await?;
            Ok::<(), (String, bool)>(())
        }
        .await;
        match res {
            Ok(()) => {
                if let Some(req) = req_id {
                    self.delivery(&sid, req, "accepted", None);
                }
                let mut run = run_arc.lock();
                if run.terminal.is_none() {
                    run.terminal = Some(("stopped".into(), "Pi と作業プロセスが終了しました。".into(), false));
                }
                pi.end();
            }
            Err((msg, _)) => {
                if let Some(req) = req_id {
                    self.delivery(&sid, req, "unknown", Some(&redact(&msg, 4000)));
                }
                let mut run = run_arc.lock();
                if run.terminal.is_none() {
                    run.terminal = Some(("interrupted".into(), "停止への応答を確認できませんでした。".into(), true));
                }
                pi.end();
            }
        }
    }

    pub fn shutdown(self: &Arc<Self>) {
        let active: Vec<Arc<Mutex<ActiveRun>>> = {
            let mut inner = self.inner.lock();
            inner.closing = true;
            if let Some(h) = inner.retry_abort.take() {
                h.abort();
            }
            inner.runs.values().cloned().collect()
        };
        for run_arc in active {
            let sid = {
                let mut run = run_arc.lock();
                if run.work_finished.is_some() {
                    continue;
                }
                run.stop = true;
                run.accepting = false;
                run.session.id.clone()
            };
            self.store
                .set_state(&sid, "stopping", "実行管理を停止しています。", true);
            let this = Arc::clone(self);
            tokio::spawn(async move {
                this.abort_run(&run_arc, None).await;
            });
        }
    }
}
