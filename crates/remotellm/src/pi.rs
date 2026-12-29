use crate::config::PiConfig;
use crate::store::SessionRow;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub provider: String,
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub supports_image: bool,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub max_tokens: Option<u64>,
    #[serde(default)]
    pub reasoning: bool,
}

#[derive(Debug, Clone)]
pub struct NewModelSpec {
    pub provider: String,
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    pub context_window: u64,
    pub max_tokens: u64,
    pub supports_image: bool,
    pub reasoning: bool,
}

#[derive(Debug, Clone)]
pub struct PiCloseInfo {
    pub code: Option<i32>,
    pub drained: bool,
    pub supervised: bool,
}

pub enum PiEvent {
    Message(Value),
    Closed(PiCloseInfo),
}

pub trait PiHandle: Send + Sync {
    fn session_file(&self) -> &str;
    fn session_exists(&self) -> bool;
    fn write(&self, value: &Value) -> Result<(), String>;
    fn call<'a>(
        &'a self,
        method: &'a str,
        args: Value,
        timeout: Duration,
    ) -> BoxFuture<'a, Result<Value, (String, bool)>>;
    fn end(&self);
}

pub trait PiLauncher: Send + Sync {
    fn launch<'a>(
        &'a self,
        config: &'a PiConfig,
        data: &'a Path,
        session: &'a SessionRow,
        event_tx: mpsc::UnboundedSender<PiEvent>,
    ) -> BoxFuture<'a, Result<Arc<dyn PiHandle>, String>>;

    fn summarize_title<'a>(
        &'a self,
        config: &'a PiConfig,
        session: &'a SessionRow,
        user_text: &'a str,
        assistant_text: &'a str,
    ) -> BoxFuture<'a, Option<String>>;
}

pub struct DefaultPiLauncher;

impl PiLauncher for DefaultPiLauncher {
    fn launch<'a>(
        &'a self,
        config: &'a PiConfig,
        data: &'a Path,
        session: &'a SessionRow,
        event_tx: mpsc::UnboundedSender<PiEvent>,
    ) -> BoxFuture<'a, Result<Arc<dyn PiHandle>, String>> {
        Box::pin(async move {
            let conn = PiConnection::spawn(config, data, session, event_tx).await?;
            Ok(conn as Arc<dyn PiHandle>)
        })
    }

    fn summarize_title<'a>(
        &'a self,
        config: &'a PiConfig,
        session: &'a SessionRow,
        user_text: &'a str,
        assistant_text: &'a str,
    ) -> BoxFuture<'a, Option<String>> {
        Box::pin(summarize_title_impl(config, session, user_text, assistant_text))
    }
}

static WSL_PATH_CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn wsl_prefix(config: &PiConfig) -> Vec<&str> {
    match config.distribution.as_deref() {
        Some(dist) if !dist.is_empty() => vec!["--distribution", dist],
        _ => Vec::new(),
    }
}

pub async fn wsl_path(config: &PiConfig, path: &Path) -> Result<String, String> {
    let path_str = path.to_string_lossy().to_string();
    let key = format!("{}\0{}", config.distribution.as_deref().unwrap_or(""), path_str);
    let cache = WSL_PATH_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(hit) = cache.lock().get(&key).cloned() {
        return Ok(hit);
    }
    let mut cmd = Command::new("wsl.exe");
    cmd.args(wsl_prefix(config))
        .args(["--exec", "/usr/bin/wslpath", "-a", "-u", &path_str]);
    let out = tokio::time::timeout(Duration::from_secs(10), cmd.output())
        .await
        .map_err(|_| "WSL のパス変換がタイムアウトしました。".to_string())?
        .map_err(|e| format!("WSL のパスに変換できません: {e}"))?;
    let val = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !val.starts_with('/') {
        return Err("WSL のパスに変換できません。".to_string());
    }
    let mut guard = cache.lock();
    if guard.len() > 256 {
        guard.clear();
    }
    guard.insert(key, val.clone());
    Ok(val)
}

pub async fn verify_pi(config: &PiConfig) -> Result<(), String> {
    let wsl = config.mode == "wsl";
    let mut cmd = if wsl {
        let mut c = Command::new("wsl.exe");
        c.args(wsl_prefix(config))
            .args(["--exec", &config.executable]);
        c
    } else {
        Command::new(&config.executable)
    };
    cmd.args(&config.args).arg("--version");
    let out = tokio::time::timeout(Duration::from_secs(20), cmd.output())
        .await
        .map_err(|_| "Pi のバージョン確認がタイムアウトしました。".to_string())?
        .map_err(|e| format!("Pi を起動できません: {e}"))?;
    let got = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if got != config.version {
        return Err(format!(
            "Pi のバージョンが検証対象と一致しません（期待: {}, 実際: {}）。",
            config.version, got
        ));
    }
    Ok(())
}

pub fn keep_wsl_alive(config: &PiConfig) -> Option<tokio::task::AbortHandle> {
    if config.mode != "wsl" {
        return None;
    }
    let cfg = config.clone();
    let handle = tokio::spawn(async move {
        let mut delay_ms = 3000u64;
        loop {
            let started = tokio::time::Instant::now();
            let mut cmd = Command::new("wsl.exe");
            cmd.args(wsl_prefix(&cfg))
                .args(["--exec", "/bin/sleep", "infinity"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            if let Ok(mut child) = cmd.spawn() {
                let _ = child.wait().await;
            }
            if started.elapsed() < Duration::from_secs(10) {
                delay_ms = (delay_ms * 2).min(60_000);
            } else {
                delay_ms = 3000;
            }
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        }
    });
    Some(handle.abort_handle())
}

pub async fn check_lease(config: &PiConfig, data: &Path, session_id: &str) -> Result<(), String> {
    if config.mode != "wsl" {
        return Ok(());
    }
    let dir = wsl_path(config, &data.join("pi")).await?;
    let mut cmd = Command::new("wsl.exe");
    cmd.args(wsl_prefix(config)).args([
        "--exec",
        "/usr/bin/flock",
        "-n",
        &format!("{dir}/{session_id}.lease"),
        "/usr/bin/true",
    ]);
    let out = tokio::time::timeout(Duration::from_secs(10), cmd.output())
        .await
        .map_err(|_| "リース確認がタイムアウトしました。".to_string())?
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err("リースが残っています。".to_string());
    }
    Ok(())
}

fn models_json_local_path() -> PathBuf {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_default();
    PathBuf::from(home).join(".pi").join("agent").join("models.json")
}

pub async fn read_models_json(config: &PiConfig) -> Result<String, String> {
    if config.mode == "wsl" {
        let mut cmd = Command::new("wsl.exe");
        cmd.args(wsl_prefix(config)).args([
            "--exec",
            "/bin/sh",
            "-c",
            "cat \"$HOME/.pi/agent/models.json\" 2>/dev/null || true",
        ]);
        let out = tokio::time::timeout(Duration::from_secs(8), cmd.output())
            .await
            .map_err(|_| "models.json の読み込みがタイムアウトしました。".to_string())?
            .map_err(|e| format!("models.json を読み込めませんでした: {e}"))?;
        if !out.status.success() {
            return Err("models.json の読み込みに失敗しました。".to_string());
        }
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    } else {
        match fs::read_to_string(models_json_local_path()) {
            Ok(s) => Ok(s),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
            Err(e) => Err(format!("models.json を読み込めませんでした: {e}")),
        }
    }
}

pub async fn write_models_json(config: &PiConfig, content: &str) -> Result<(), String> {
    if config.mode == "wsl" {
        let mut cmd = Command::new("wsl.exe");
        cmd.args(wsl_prefix(config))
            .args([
                "--exec",
                "/bin/sh",
                "-c",
                "set -e; mkdir -p \"$HOME/.pi/agent\"; tmp=\"$HOME/.pi/agent/models.json.tmp.$$\"; cat > \"$tmp\"; chmod 600 \"$tmp\"; mv \"$tmp\" \"$HOME/.pi/agent/models.json\"",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("models.json の書き込みプロセスを起動できませんでした: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(content.as_bytes())
                .await
                .map_err(|e| format!("models.json の書き込みに失敗しました: {e}"))?;
            stdin
                .shutdown()
                .await
                .map_err(|e| format!("models.json の書き込み完了に失敗しました: {e}"))?;
        }
        let out = tokio::time::timeout(Duration::from_secs(10), child.wait_with_output())
            .await
            .map_err(|_| "models.json の書き込みがタイムアウトしました。".to_string())?
            .map_err(|e| format!("models.json の書き込み待機に失敗しました: {e}"))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(format!("models.json の保存に失敗しました: {}", err.trim()));
        }
        Ok(())
    } else {
        let path = models_json_local_path();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("ディレクトリを作成できませんでした: {e}"))?;
        }
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, content.as_bytes())
            .map_err(|e| format!("一時ファイルの書き込みに失敗しました: {e}"))?;
        fs::rename(&tmp, &path)
            .map_err(|e| format!("models.json の置換に失敗しました: {e}"))?;
        Ok(())
    }
}

pub fn parse_models_json(raw: &str, config: &PiConfig) -> Vec<ModelInfo> {
    let fallback = vec![ModelInfo {
        provider: config.provider.clone(),
        id: config.model.clone(),
        name: config.model.clone(),
        base_url: config.base_url.clone(),
        supports_image: true,
        context_window: None,
        max_tokens: None,
        reasoning: false,
    }];

    if raw.trim().is_empty() {
        return fallback;
    }
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return fallback;
    };
    let Some(providers) = parsed.get("providers").and_then(|v| v.as_object()) else {
        return fallback;
    };

    let mut list = Vec::new();
    for (provider, info) in providers {
        let Some(base_url) = info.get("baseUrl").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(models) = info.get("models").and_then(|v| v.as_array()) else {
            continue;
        };
        for m in models {
            let Some(id) = m.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            let name = m
                .get("name")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(id);
            let supports_image = m
                .get("input")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().any(|x| x.as_str() == Some("image")))
                .unwrap_or(true);
            let context_window = m.get("contextWindow").and_then(|v| v.as_u64());
            let max_tokens = m.get("maxTokens").and_then(|v| v.as_u64());
            let reasoning = m.get("reasoning").and_then(|v| v.as_bool()).unwrap_or(false);
            list.push(ModelInfo {
                provider: provider.clone(),
                id: id.to_string(),
                name: name.to_string(),
                base_url: base_url.to_string(),
                supports_image,
                context_window,
                max_tokens,
                reasoning,
            });
        }
    }
    if list.is_empty() {
        return fallback;
    }
    list
}

pub fn apply_add_model(doc: &mut Value, spec: &NewModelSpec) -> Result<(), String> {
    if !doc.is_object() {
        *doc = json!({ "providers": {} });
    }
    let root = doc.as_object_mut().unwrap();
    if !root.get("providers").map(|v| v.is_object()).unwrap_or(false) {
        root.insert("providers".to_string(), json!({}));
    }
    let providers = root.get_mut("providers").unwrap().as_object_mut().unwrap();

    let input = if spec.supports_image {
        json!(["text", "image"])
    } else {
        json!(["text"])
    };
    let mut model_obj = json!({
        "id": spec.id,
        "name": spec.name,
        "reasoning": spec.reasoning,
        "input": input,
        "contextWindow": spec.context_window,
        "maxTokens": spec.max_tokens,
        "compat": {
            "supportsStore": false,
            "supportsDeveloperRole": false,
            "supportsReasoningEffort": spec.reasoning,
            "maxTokensField": "max_tokens"
        }
    });
    if spec.reasoning {
        model_obj.as_object_mut().unwrap().insert(
            "thinkingLevelMap".to_string(),
            json!({
                "off": "none",
                "minimal": null,
                "low": "low",
                "medium": null,
                "high": "high",
                "xhigh": "xhigh",
                "max": "max"
            }),
        );
    }

    if let Some(existing) = providers.get_mut(&spec.provider) {
        let Some(pobj) = existing.as_object_mut() else {
            return Err("既存プロバイダの形式が不正です。".to_string());
        };
        let existing_url = pobj.get("baseUrl").and_then(|v| v.as_str()).unwrap_or("");
        let existing_models_len = pobj
            .get("models")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        let replacing_same_id = pobj
            .get("models")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().any(|m| m.get("id").and_then(|v| v.as_str()) == Some(&spec.id)))
            .unwrap_or(false);
        if !existing_url.is_empty()
            && existing_url != spec.base_url
            && (existing_models_len > 1 || (existing_models_len == 1 && !replacing_same_id))
        {
            return Err(format!(
                "プロバイダ \"{}\" は別の Base URL ({}) を使用中です。別のプロバイダ名を指定してください。",
                spec.provider, existing_url
            ));
        }
        pobj.insert("baseUrl".to_string(), Value::String(spec.base_url.clone()));
        if !spec.api_key.is_empty() {
            pobj.insert("apiKey".to_string(), Value::String(spec.api_key.clone()));
        } else if !pobj.contains_key("apiKey") {
            pobj.insert("apiKey".to_string(), Value::String("dummy".to_string()));
        }
        if !pobj.contains_key("api") {
            pobj.insert(
                "api".to_string(),
                Value::String("openai-completions".to_string()),
            );
        }
        if !pobj.get("models").map(|v| v.is_array()).unwrap_or(false) {
            pobj.insert("models".to_string(), json!([]));
        }
        let models = pobj.get_mut("models").unwrap().as_array_mut().unwrap();
        if let Some(slot) = models
            .iter_mut()
            .find(|m| m.get("id").and_then(|v| v.as_str()) == Some(&spec.id))
        {
            *slot = model_obj;
        } else {
            models.push(model_obj);
        }
    } else {
        let api_key = if spec.api_key.is_empty() {
            "dummy"
        } else {
            spec.api_key.as_str()
        };
        providers.insert(
            spec.provider.clone(),
            json!({
                "baseUrl": spec.base_url,
                "api": "openai-completions",
                "apiKey": api_key,
                "models": [model_obj]
            }),
        );
    }
    Ok(())
}

pub fn apply_remove_model(doc: &mut Value, provider: &str, id: &str) -> Result<(), String> {
    let Some(providers) = doc.get_mut("providers").and_then(|v| v.as_object_mut()) else {
        return Err("指定されたモデルが見つかりません。".to_string());
    };
    let total_models: usize = providers
        .values()
        .filter_map(|p| p.get("models").and_then(|v| v.as_array()).map(|a| a.len()))
        .sum();
    if total_models <= 1 {
        return Err("最後の1件のモデルは削除できません。".to_string());
    }
    let Some(pobj) = providers.get_mut(provider).and_then(|v| v.as_object_mut()) else {
        return Err("指定されたプロバイダが見つかりません。".to_string());
    };
    let Some(models) = pobj.get_mut("models").and_then(|v| v.as_array_mut()) else {
        return Err("指定されたモデルが見つかりません。".to_string());
    };
    let before = models.len();
    models.retain(|m| m.get("id").and_then(|v| v.as_str()) != Some(id));
    if models.len() == before {
        return Err("指定されたモデルが見つかりません。".to_string());
    }
    if models.is_empty() {
        providers.remove(provider);
    }
    Ok(())
}

pub async fn list_models(config: &PiConfig) -> Vec<ModelInfo> {
    let raw = read_models_json(config).await.unwrap_or_default();
    parse_models_json(&raw, config)
}

async fn summarize_title_impl(
    config: &PiConfig,
    session: &SessionRow,
    user_text: &str,
    assistant_text: &str,
) -> Option<String> {
    let provider = session.provider.as_deref().unwrap_or(&config.provider);
    let model = session.model.as_deref().unwrap_or(&config.model);
    let sys = "以下のやり取りから、簡潔な日本語の会話タイトル（24文字以内、鍵括弧や引用符や改行なし）を1行だけ出力してください。";
    let u_snip: String = user_text.chars().take(600).collect();
    let a_snip: String = assistant_text.chars().take(800).collect();
    let snippet = format!("ユーザー: {u_snip}\nアシスタント: {a_snip}");

    let mut args = config.args.clone();
    args.extend([
        "--no-session".into(),
        "--no-tools".into(),
        "--no-extensions".into(),
        "--no-mcp".into(),
        "--thinking".into(),
        "off".into(),
        "--print".into(),
        "--provider".into(),
        provider.into(),
        "--model".into(),
        model.into(),
        "--system-prompt".into(),
        sys.into(),
        snippet,
    ]);

    let wsl = config.mode == "wsl";
    let mut cmd = if wsl {
        let mut c = Command::new("wsl.exe");
        c.args(wsl_prefix(config))
            .args(["--exec", &config.executable]);
        c
    } else {
        Command::new(&config.executable)
    };
    cmd.args(&args);

    let out = tokio::time::timeout(Duration::from_secs(20), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let first = stdout.lines().map(str::trim).find(|l| !l.is_empty())?;
    let cleaned = first
        .trim_matches(|c| matches!(c, '"' | '\'' | '「' | '」' | '『' | '』' | '【' | '】'))
        .trim();
    if cleaned.is_empty() {
        return None;
    }
    let truncated: String = cleaned.chars().take(60).collect();
    Some(truncated)
}

pub struct PiConnection {
    session_file: String,
    local_session_file: PathBuf,
    stdin_tx: mpsc::UnboundedSender<Option<String>>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, (String, bool)>>>>>,
}

impl PiConnection {
    pub async fn spawn(
        config: &PiConfig,
        data: &Path,
        session: &SessionRow,
        event_tx: mpsc::UnboundedSender<PiEvent>,
    ) -> Result<Arc<Self>, String> {
        let dir = data.join("pi");
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let is_chat = session.kind == "chat";
        let cwd = if is_chat {
            let p = data.join("chat-cwd");
            fs::create_dir_all(&p).map_err(|e| e.to_string())?;
            p
        } else {
            PathBuf::from(session.path.as_deref().unwrap_or("."))
        };

        let wsl = config.mode == "wsl";
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            .unwrap_or_else(|| PathBuf::from("."));
        let rust_supervisor = exe_dir.join("pi-supervisor");
        let py_supervisor = PathBuf::from("scripts/pi-supervisor.py");
        let observer = PathBuf::from("scripts/pi-observer.ts");

        let (base, observer_ext, sup_cmd) = if wsl {
            let use_rust_sup = rust_supervisor.exists();
            let sup_path = if use_rust_sup { &rust_supervisor } else { &py_supervisor };
            let (b, o, s) = tokio::try_join!(
                wsl_path(config, &dir),
                wsl_path(config, &observer),
                wsl_path(config, sup_path)
            )?;
            (b, o, (use_rust_sup, s))
        } else {
            (
                dir.to_string_lossy().to_string(),
                observer.to_string_lossy().to_string(),
                (false, String::new()),
            )
        };

        let session_file = if wsl {
            format!("{base}/{}.jsonl", session.id)
        } else {
            dir.join(format!("{}.jsonl", session.id))
                .to_string_lossy()
                .to_string()
        };
        let local_session_file = dir.join(format!("{}.jsonl", session.id));

        let provider = session.provider.as_deref().unwrap_or(&config.provider);
        let model = session.model.as_deref().unwrap_or(&config.model);

        let mut args: Vec<String> = config.args.clone();
        args.extend([
            "--mode".into(),
            "rpc".into(),
            "--session".into(),
            session_file.clone(),
            "--provider".into(),
            provider.into(),
            "--model".into(),
            model.into(),
        ]);
        if is_chat {
            args.push("--no-builtin-tools".into());
        }
        if !session.web_search {
            args.push("--no-mcp".into());
        }
        if !session.system_prompt.is_empty() {
            args.extend(["--append-system-prompt".into(), session.system_prompt.clone()]);
        }
        args.extend(["--extension".into(), observer_ext]);
        if let Some(ref ext) = config.extension {
            args.extend(["--extension".into(), ext.clone()]);
        }

        let mut cmd = if wsl {
            let mut c = Command::new("wsl.exe");
            c.args(wsl_prefix(config))
                .arg("--cd")
                .arg(&cwd)
                .arg("--exec");
            if sup_cmd.0 {
                c.arg(&sup_cmd.1);
            } else {
                c.args(["/usr/bin/python3", &sup_cmd.1]);
            }
            c.arg(format!("{base}/{}.lease", session.id))
                .arg(&config.executable)
                .args(&args);
            c
        } else {
            let mut c = Command::new(&config.executable);
            c.current_dir(&cwd).args(&args);
            c
        };

        if !session.auto_review {
            cmd.env("PI_REVIEWER_DISABLE", "1");
            if wsl {
                let prev = std::env::var("WSLENV").unwrap_or_default();
                let next = if prev.is_empty() {
                    "PI_REVIEWER_DISABLE/u".to_string()
                } else if prev
                    .split(':')
                    .any(|e| e == "PI_REVIEWER_DISABLE/u" || e == "PI_REVIEWER_DISABLE")
                {
                    prev
                } else {
                    format!("{prev}:PI_REVIEWER_DISABLE/u")
                };
                cmd.env("WSLENV", next);
            }
        } else {
            cmd.env_remove("PI_REVIEWER_DISABLE");
        }

        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Pi プロセスの起動に失敗しました: {e}"))?;

        let stdin: ChildStdin = child.stdin.take().ok_or("stdin を取得できません")?;
        let stdout = child.stdout.take().ok_or("stdout を取得できません")?;
        let stderr = child.stderr.take().ok_or("stderr を取得できません")?;

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<Option<String>>();
        let pending: Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, (String, bool)>>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        tokio::spawn(async move {
            let mut stdin = stdin;
            while let Some(msg) = stdin_rx.recv().await {
                match msg {
                    Some(line) => {
                        if stdin.write_all(line.as_bytes()).await.is_err()
                            || stdin.write_all(b"\n").await.is_err()
                            || stdin.flush().await.is_err()
                        {
                            break;
                        }
                    }
                    None => {
                        let _ = stdin.shutdown().await;
                        break;
                    }
                }
            }
        });

        let err_tx = event_tx.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut buf = String::new();
            if reader.read_line(&mut buf).await.unwrap_or(0) > 0 {
                let detail: String = buf.replace('\0', "").trim().chars().take(300).collect();
                let _ = err_tx.send(PiEvent::Message(json!({
                    "type": "remote_diagnostic",
                    "source": "stderr",
                    "detail": detail,
                })));
            }
        });

        let pending_reader = Arc::clone(&pending);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            let mut drained = false;
            loop {
                line.clear();
                match reader.read_line(&mut line).await {
                    Ok(0) => break,
                    Ok(_) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if trimmed.len() > 8_000_000 {
                            let _ = event_tx.send(PiEvent::Message(json!({
                                "type": "remote_diagnostic",
                                "source": "oversize",
                            })));
                            continue;
                        }
                        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                            let _ = event_tx.send(PiEvent::Message(json!({
                                "type": "remote_diagnostic",
                                "source": "invalid_json",
                            })));
                            continue;
                        };
                        let Some(ty) = msg.get("type").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        if ty == "response" {
                            if let Some(id) = msg.get("id").and_then(|v| v.as_str()) {
                                if let Some(tx) = pending_reader.lock().remove(id) {
                                    let ok = msg.get("success").and_then(|v| v.as_bool()).unwrap_or(false);
                                    if ok {
                                        let _ = tx.send(Ok(msg.get("data").cloned().unwrap_or_else(|| json!({}))));
                                    } else {
                                        let err = msg
                                            .get("error")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("Pi RPC の操作に失敗しました。")
                                            .to_string();
                                        let _ = tx.send(Err((err, true)));
                                    }
                                }
                            }
                            continue;
                        }
                        if ty == "remote_supervisor"
                            && msg.get("state").and_then(|v| v.as_str()) == Some("drained")
                        {
                            drained = true;
                        }
                        let _ = event_tx.send(PiEvent::Message(msg));
                    }
                    Err(_) => break,
                }
            }
            let code = child.wait().await.ok().and_then(|s| s.code());
            let leftover: Vec<_> = pending_reader.lock().drain().collect();
            for (_, tx) in leftover {
                let _ = tx.send(Err(("Pi RPC が切断されました。".to_string(), false)));
            }
            let _ = event_tx.send(PiEvent::Closed(PiCloseInfo {
                code,
                drained,
                supervised: wsl,
            }));
        });

        Ok(Arc::new(Self {
            session_file,
            local_session_file,
            stdin_tx,
            pending,
        }))
    }
}

impl PiHandle for PiConnection {
    fn session_file(&self) -> &str {
        &self.session_file
    }

    fn session_exists(&self) -> bool {
        self.local_session_file.exists()
    }

    fn write(&self, value: &Value) -> Result<(), String> {
        let encoded = serde_json::to_string(value).map_err(|e| e.to_string())?;
        self.stdin_tx
            .send(Some(encoded))
            .map_err(|_| "Pi RPC の入力経路が閉じています。".to_string())
    }

    fn call<'a>(
        &'a self,
        method: &'a str,
        args: Value,
        timeout: Duration,
    ) -> BoxFuture<'a, Result<Value, (String, bool)>> {
        Box::pin(async move {
            let id = Uuid::new_v4().to_string();
            let (tx, rx) = oneshot::channel();
            self.pending.lock().insert(id.clone(), tx);

            let mut payload = match args {
                Value::Object(map) => map,
                _ => serde_json::Map::new(),
            };
            payload.insert("type".into(), Value::String(method.to_string()));
            payload.insert("id".into(), Value::String(id.clone()));

            if let Err(e) = self.write(&Value::Object(payload)) {
                self.pending.lock().remove(&id);
                return Err((e, false));
            }

            match tokio::time::timeout(timeout, rx).await {
                Ok(Ok(res)) => res,
                Ok(Err(_)) => Err(("Pi RPC が切断されました。".to_string(), false)),
                Err(_) => {
                    self.pending.lock().remove(&id);
                    Err(("Pi RPC の応答がタイムアウトしました。".to_string(), false))
                }
            }
        })
    }

    fn end(&self) {
        let _ = self.stdin_tx.send(None);
    }
}
