use crate::config::{GpuConfig, NetworkTarget};
use crate::error::Problem;
use crate::pi::BoxFuture;
use crate::store::{now_ms, stamp, Device, Store};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::{TcpStream, UdpSocket};
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PowerState {
    pub phase: String,
    pub detail: String,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub time: String,
    #[serde(default)]
    pub model: String,
}

#[derive(Debug, Clone)]
pub struct SshError {
    pub code: Option<i32>,
    pub killed: bool,
    pub stderr: String,
}

pub trait PowerBackend: Send + Sync {
    fn probe<'a>(&'a self, gpu: &'a GpuConfig) -> BoxFuture<'a, (String, String)>;
    fn magic_packet<'a>(&'a self, gpu: &'a GpuConfig) -> BoxFuture<'a, Result<(), String>>;
    fn run_ssh<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
    ) -> BoxFuture<'a, Result<(), SshError>>;
    fn check_ssh<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, bool>;
}

pub struct DefaultPowerBackend {
    client: reqwest::Client,
}

impl DefaultPowerBackend {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_default();
        Self { client }
    }
}

impl Default for DefaultPowerBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl PowerBackend for DefaultPowerBackend {
    fn probe<'a>(&'a self, gpu: &'a GpuConfig) -> BoxFuture<'a, (String, String)> {
        Box::pin(probe_gpu(&self.client, gpu))
    }

    fn magic_packet<'a>(&'a self, gpu: &'a GpuConfig) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(send_magic_packet(gpu))
    }

    fn run_ssh<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
    ) -> BoxFuture<'a, Result<(), SshError>> {
        Box::pin(async move {
            let out = tokio::time::timeout(
                Duration::from_secs(12),
                Command::new(program).args(args).output(),
            )
            .await
            .map_err(|_| SshError {
                code: None,
                killed: true,
                stderr: "timeout".into(),
            })?
            .map_err(|e| SshError {
                code: None,
                killed: false,
                stderr: e.to_string(),
            })?;
            if out.status.success() {
                Ok(())
            } else {
                Err(SshError {
                    code: out.status.code(),
                    killed: out.status.code().is_none(),
                    stderr: String::from_utf8_lossy(&out.stderr).to_string(),
                })
            }
        })
    }

    fn check_ssh<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            tokio::time::timeout(Duration::from_millis(1600), TcpStream::connect((host, port)))
                .await
                .map(|r| r.is_ok())
                .unwrap_or(false)
        })
    }
}

async fn tcp_reachable(target: Option<&NetworkTarget>) -> bool {
    let Some(t) = target else { return false };
    tokio::time::timeout(
        Duration::from_millis(1600),
        TcpStream::connect((t.host.as_str(), t.port)),
    )
    .await
    .map(|r| r.is_ok())
    .unwrap_or(false)
}

async fn send_magic_packet(gpu: &GpuConfig) -> Result<(), String> {
    let hex: String = gpu.mac.chars().filter(|c| *c != ':').collect();
    if hex.len() != 12 {
        return Err("MAC アドレスが無効です。".to_string());
    }
    let mut mac = [0u8; 6];
    for i in 0..6 {
        mac[i] = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).map_err(|e| e.to_string())?;
    }
    let mut packet = [0xffu8; 102];
    for i in 0..16 {
        packet[6 + i * 6..6 + (i + 1) * 6].copy_from_slice(&mac);
    }
    let sock = UdpSocket::bind("0.0.0.0:0").await.map_err(|e| e.to_string())?;
    sock.set_broadcast(true).map_err(|e| e.to_string())?;
    sock.send_to(&packet, format!("{}:9", gpu.broadcast))
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn is_in_broadcast_subnet(broadcast: &str) -> bool {
    let Ok(bcast) = broadcast.parse::<std::net::Ipv4Addr>() else {
        return false;
    };
    let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") else {
        return false;
    };
    if sock.connect((bcast, 9)).is_err() {
        return false;
    }
    match sock.local_addr() {
        Ok(std::net::SocketAddr::V4(addr)) => addr.ip().octets()[..3] == bcast.octets()[..3],
        _ => false,
    }
}

async fn send_wol_via_ssh(
    backend: &dyn PowerBackend,
    gpu: &GpuConfig,
    target: &str,
) -> Result<(), String> {
    let hex: String = gpu
        .mac
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .collect();
    if hex.len() != 12 {
        return Err("MAC アドレスが無効です。".to_string());
    }
    let remote_cmd = format!(
        "python3 -c 'import socket,sys; s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); s.setsockopt(socket.SOL_SOCKET,socket.SO_BROADCAST,1); s.sendto(bytes([255]*6)+bytes.fromhex(sys.argv[1])*16,(sys.argv[2],9))' {hex} {}",
        gpu.broadcast
    );
    let args: Vec<String> = [
        "-n",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ConnectTimeout=5",
        "-o",
        "ConnectionAttempts=1",
        "--",
        target,
        remote_cmd.as_str(),
    ]
    .iter()
    .map(|s| (*s).to_string())
    .collect();

    backend
        .run_ssh("ssh", &args)
        .await
        .map_err(|e| e.stderr)
}

async fn probe_gpu(client: &reqwest::Client, gpu: &GpuConfig) -> (String, String) {
    if gpu.key_file.is_none() {
        let url = format!("{}/models", gpu.api_base);
        match client.get(&url).timeout(Duration::from_secs(8)).send().await {
            Ok(resp) => {
                let st = resp.status().as_u16();
                if resp.status().is_success() || st == 401 {
                    return ("ready".into(), "推論 API が稼働しています。".into());
                }
                return ("preparing".into(), format!("推論 API 応答 HTTP {st}。"));
            }
            Err(_) => {
                return if tcp_reachable(gpu.network.as_ref()).await
                    || tcp_reachable(gpu.fallback_network.as_ref()).await
                {
                    (
                        "preparing".into(),
                        "GPU サーバーは起動中ですが、推論 API の応答を確認できません。".into(),
                    )
                } else {
                    ("unreachable".into(), "GPU サーバーは停止中または未到達です。".into())
                };
            }
        }
    }

    let key = match gpu
        .key_file
        .as_deref()
        .and_then(|p| fs::read_to_string(p).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        Some(k) => k,
        None => return ("auth_failed".into(), "推論 API の資格情報ファイルを読み取れません。".into()),
    };

    if let Some(ref health_url) = gpu.health_url {
        match client
            .get(health_url)
            .bearer_auth(&key)
            .timeout(Duration::from_secs(8))
            .send()
            .await
        {
            Ok(resp) => {
                let st = resp.status().as_u16();
                if st == 401 || st == 403 {
                    return ("auth_failed".into(), "ヘルス確認の認証に失敗しました。".into());
                }
                if !resp.status().is_success() {
                    return (
                        "preparing".into(),
                        format!("GPU に到達しました。ヘルス応答 HTTP {st}。"),
                    );
                }
            }
            Err(_) => {
                return if tcp_reachable(gpu.network.as_ref()).await
                    || tcp_reachable(gpu.fallback_network.as_ref()).await
                {
                    (
                        "preparing".into(),
                        "GPU に到達しました。推論サービスのヘルス応答を待っています。".into(),
                    )
                } else {
                    ("unreachable".into(), "GPU のネットワーク到達を確認できません。".into())
                };
            }
        }
    }

    let models_url = format!("{}/models", gpu.api_base);
    let Ok(models_resp) = client
        .get(&models_url)
        .bearer_auth(&key)
        .timeout(Duration::from_secs(8))
        .send()
        .await
    else {
        return (
            "preparing".into(),
            "GPU には到達しました。推論 API の準備完了を確認できません。".into(),
        );
    };
    let mst = models_resp.status().as_u16();
    if mst == 401 || mst == 403 {
        return ("auth_failed".into(), "推論 API の認証に失敗しました。".into());
    }
    if !models_resp.status().is_success() {
        return (
            "preparing".into(),
            format!("モデル一覧の取得を待っています（HTTP {mst}）。"),
        );
    }
    let body: Value = models_resp.json().await.unwrap_or(Value::Null);
    let has_model = body
        .get("data")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().any(|m| m.get("id").and_then(|v| v.as_str()) == Some(&gpu.model)))
        .unwrap_or(false);
    if !has_model {
        return ("model_missing".into(), "指定モデルが API の一覧にありません。".into());
    }

    // Minimal inference verification matching Node power.mjs
    let chat_url = format!("{}/chat/completions", gpu.api_base);
    let Ok(chat_resp) = client
        .post(&chat_url)
        .bearer_auth(&key)
        .timeout(Duration::from_secs(8))
        .json(&json!({
            "model": gpu.model,
            "messages": [{ "role": "user", "content": "Reply OK." }],
            "max_tokens": 1,
            "stream": false,
        }))
        .send()
        .await
    else {
        return (
            "preparing".into(),
            "GPU には到達しました。推論 API の準備完了を確認できません。".into(),
        );
    };
    let cst = chat_resp.status().as_u16();
    if cst == 401 || cst == 403 {
        return ("auth_failed".into(), "最小推論の認証に失敗しました。".into());
    }
    if !chat_resp.status().is_success() {
        return (
            "inference_failed".into(),
            format!("最小推論に失敗しました（HTTP {cst}）。"),
        );
    }
    let chat_json: Value = chat_resp.json().await.unwrap_or(Value::Null);
    let choice = chat_json.get("choices").and_then(|v| v.as_array()).and_then(|a| a.first());
    let has_msg = choice.and_then(|c| c.get("message")).is_some();
    let finish = choice.and_then(|c| c.get("finish_reason")).and_then(|v| v.as_str());
    if !has_msg || finish.is_none() || finish == Some("error") {
        return ("inference_failed".into(), "最小推論の出力形式を確認できません。".into());
    }

    ("ready".into(), "ヘルス、指定モデル、最小推論を確認しました。".into())
}

fn is_ssh_hard_failure(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("permission denied")
        || lower.contains("host key verification failed")
        || lower.contains("could not resolve hostname")
        || lower.contains("connection refused")
        || lower.contains("connection timed out")
        || lower.contains("no route to host")
}

struct PowerInner {
    current: PowerState,
    next_refresh_ms: i64,
    checking: bool,
}

pub struct Power {
    store: Arc<Store>,
    gpu: GpuConfig,
    backend: Arc<dyn PowerBackend>,
    client: reqwest::Client,
    inner: Mutex<PowerInner>,
    ssh_poll_interval: Duration,
    wol_wait_interval: Duration,
    boot_poll_interval: Duration,
}

impl Power {
    pub fn new(store: Arc<Store>, gpu: GpuConfig) -> Arc<Self> {
        Self::with_backend(store, gpu, Arc::new(DefaultPowerBackend::new()))
    }

    pub fn with_backend(
        store: Arc<Store>,
        gpu: GpuConfig,
        backend: Arc<dyn PowerBackend>,
    ) -> Arc<Self> {
        let mut current: PowerState = store
            .setting("power")
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_else(|| PowerState {
                phase: "unknown".into(),
                detail: "GPU の状態は未確認です。".into(),
                active: false,
                time: stamp(),
                model: gpu.model.clone(),
            });
        if current.active {
            if let Some(req) = store.setting("powerRequest").and_then(|v| v.as_str().map(String::from)) {
                store.update_request_result(&req, json!({ "delivery": "interrupted" }));
            }
            current.phase = "interrupted".into();
            current.detail = "中継を再起動しました。WoL の再送は行いません。".into();
            current.active = false;
            current.time = stamp();
            store.save_setting("power", &serde_json::to_value(&current).unwrap());
        }
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_default();
        Arc::new(Self {
            store,
            gpu,
            backend,
            client,
            inner: Mutex::new(PowerInner {
                current,
                next_refresh_ms: 0,
                checking: false,
            }),
            ssh_poll_interval: Duration::from_millis(1000),
            wol_wait_interval: Duration::from_millis(2000),
            boot_poll_interval: Duration::from_millis(1500),
        })
    }

    pub fn with_fast_intervals(
        store: Arc<Store>,
        gpu: GpuConfig,
        backend: Arc<dyn PowerBackend>,
    ) -> Arc<Self> {
        let mut s = Arc::try_unwrap(Self::with_backend(store, gpu, backend)).ok().unwrap();
        s.ssh_poll_interval = Duration::from_millis(20);
        s.wol_wait_interval = Duration::from_millis(20);
        s.boot_poll_interval = Duration::from_millis(20);
        Arc::new(s)
    }

    fn update(&self, phase: &str, detail: &str, active: bool) {
        let next = PowerState {
            phase: phase.to_string(),
            detail: detail.to_string(),
            active,
            time: stamp(),
            model: self.gpu.model.clone(),
        };
        self.inner.lock().current = next.clone();
        self.store
            .save_setting("power", &serde_json::to_value(&next).unwrap());
    }

    pub fn can_shutdown(&self) -> bool {
        self.gpu.shutdown_ssh_target.is_some()
            || self.gpu.fallback_shutdown_ssh_target.is_some()
            || (self.gpu.agent_url.is_some() && self.gpu.agent_token_file.is_some())
    }

    pub fn status(self: &Arc<Self>) -> PowerState {
        let should_check = {
            let mut inner = self.inner.lock();
            let now = now_ms();
            if !inner.current.active && !inner.checking && now >= inner.next_refresh_ms {
                inner.checking = true;
                inner.next_refresh_ms = now + 60_000;
                true
            } else {
                false
            }
        };
        if should_check {
            let this = Arc::clone(self);
            tokio::spawn(async move {
                let (phase, detail) = this.backend.probe(&this.gpu).await;
                let mut inner = this.inner.lock();
                inner.checking = false;
                if !inner.current.active {
                    drop(inner);
                    this.update(&phase, &detail, false);
                }
            });
        }
        self.inner.lock().current.clone()
    }

    pub fn refresh(self: &Arc<Self>) -> PowerState {
        self.inner.lock().next_refresh_ms = 0;
        self.status()
    }

    pub fn start(self: &Arc<Self>, device: &Device, req_id: &str) -> Result<Value, Problem> {
        if self.inner.lock().current.active {
            return Ok(json!({ "delivery": "coalesced" }));
        }
        let last = self
            .store
            .setting("powerLastStart")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        if now_ms() - last < 15_000 {
            return Err(Problem::too_many_requests(
                "起動要求の間隔が短すぎます。少し待って状態を確認してください。",
            ));
        }
        self.store.save_setting("powerLastStart", &json!(now_ms()));
        self.store.save_setting("powerRequest", &json!(req_id));
        self.update("accepted", "起動要求を受け付けました。現在の状態を確認しています。", true);

        let this = Arc::clone(self);
        let dev_id = device.id.clone();
        let req = req_id.to_string();
        tokio::spawn(async move {
            let mut result = this.backend.probe(&this.gpu).await;
            if result.0 == "unreachable" {
                let in_subnet = is_in_broadcast_subnet(&this.gpu.broadcast);
                let local_ok = this.backend.magic_packet(&this.gpu).await.is_ok();
                let mut ssh_ok = false;
                for target in &this.gpu.wol_ssh_targets {
                    if send_wol_via_ssh(&*this.backend, &this.gpu, target).await.is_ok() {
                        ssh_ok = true;
                        break;
                    }
                }
                let wol_ok = if this.gpu.wol_ssh_targets.is_empty() {
                    local_ok
                } else if in_subnet {
                    local_ok || ssh_ok
                } else {
                    ssh_ok
                };
                if !wol_ok {
                    this.inner.lock().next_refresh_ms = now_ms() + 60_000;
                    this.update("failed", "WoL 送信に失敗しました。", false);
                    this.store.update_request_result(&req, json!({ "delivery": "failed" }));
                    this.store.audit(&dev_id, "power.result", Some("gpu"), Some(&req), "failed");
                    return;
                }
                this.update("wol_sent", "WoL パケットを送信しました。", true);
                this.store.audit(&dev_id, "power.wol", Some("gpu"), Some(&req), "sent");
                tokio::time::sleep(this.wol_wait_interval).await;
            }
            let deadline = now_ms() + this.gpu.deadline_ms as i64;
            while result.0 != "ready" && result.0 != "auth_failed" && now_ms() < deadline {
                let phase = if result.0 == "unreachable" { "boot_wait" } else { &result.0 };
                this.update(phase, &result.1, true);
                tokio::time::sleep(this.boot_poll_interval).await;
                result = this.backend.probe(&this.gpu).await;
            }
            if result.0 != "ready" && result.0 != "auth_failed" {
                result = (
                    "timeout".into(),
                    format!("起動確認がタイムアウトしました。最後の状態: {}", result.1),
                );
            }
            this.inner.lock().next_refresh_ms = now_ms() + 60_000;
            this.update(&result.0, &result.1, false);
            this.store.update_request_result(&req, json!({ "delivery": &result.0 }));
            this.store.audit(&dev_id, "power.result", Some("gpu"), Some(&req), &result.0);
        });
        Ok(json!({ "delivery": "accepted" }))
    }

    pub fn stop(self: &Arc<Self>, device: &Device, req_id: &str) -> Result<Value, Problem> {
        if !self.can_shutdown() {
            return Err(Problem::bad_request("GPU シャットダウン設定がありません。"));
        }
        if self.inner.lock().current.active {
            return Err(Problem::conflict("GPU の電源操作が進行中です。"));
        }
        self.store.save_setting("powerRequest", &json!(req_id));
        self.update("stopping", "シャットダウン要求を送信しています。", true);

        let this = Arc::clone(self);
        let dev_id = device.id.clone();
        let req = req_id.to_string();
        tokio::spawn(async move {
            this.run_stop(&dev_id, &req).await;
        });
        Ok(json!({ "delivery": "sending" }))
    }

    async fn pick_shutdown_target(&self) -> Option<String> {
        let mut cands: Vec<&str> = Vec::new();
        if let Some(ref primary) = self.gpu.shutdown_ssh_target {
            cands.push(primary.as_str());
        }
        if let Some(ref fallback) = self.gpu.fallback_shutdown_ssh_target {
            if !cands.contains(&fallback.as_str()) {
                cands.push(fallback.as_str());
            }
        }
        if cands.is_empty() {
            return None;
        }
        if cands.len() == 1 {
            return Some(cands[0].to_string());
        }
        for c in &cands {
            if let Some(host) = c.split('@').nth(1) {
                if self.backend.check_ssh(host, 22).await {
                    return Some((*c).to_string());
                }
            }
        }
        Some(cands[0].to_string())
    }

    async fn run_stop(&self, dev_id: &str, req_id: &str) {
        if let Some(ref target) = self.pick_shutdown_target().await {
            let args: Vec<String> = [
                "-n",
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "ConnectTimeout=5",
                "-o",
                "ConnectionAttempts=1",
                "--",
                target.as_str(),
                "sudo -n /sbin/poweroff",
            ]
            .iter()
            .map(|s| (*s).to_string())
            .collect();

            match self.backend.run_ssh("ssh", &args).await {
                Ok(()) => {
                    self.store.update_request_result(req_id, json!({ "delivery": "accepted" }));
                    self.store.audit(dev_id, "power.stop", Some("gpu"), Some(req_id), "sent");
                    self.confirm_ssh_stop(target, true).await;
                }
                Err(err) if err.killed || (err.code == Some(255) && !is_ssh_hard_failure(&err.stderr)) => {
                    self.store.update_request_result(req_id, json!({ "delivery": "unknown" }));
                    self.store
                        .audit(dev_id, "power.stop", Some("gpu"), Some(req_id), "ssh_response_unknown");
                    self.confirm_ssh_stop(target, false).await;
                }
                Err(_) => {
                    self.inner.lock().next_refresh_ms = now_ms() + 15_000;
                    self.update(
                        "failed",
                        "GPU の SSH または電源停止権限を確認できず、シャットダウンを受け付けませんでした。",
                        false,
                    );
                    self.store.update_request_result(req_id, json!({ "delivery": "failed" }));
                    self.store.audit(dev_id, "power.stop", Some("gpu"), Some(req_id), "failed");
                }
            }
            return;
        }

        if let (Some(url), Some(tok_file)) = (&self.gpu.agent_url, &self.gpu.agent_token_file) {
            let res: Result<(), String> = async {
                let tok = fs::read_to_string(tok_file)
                    .map_err(|_| "電源操作の認証トークンを読み取れません。".to_string())?
                    .trim()
                    .to_string();
                if tok.is_empty() {
                    return Err("電源操作の認証トークンが空です。".into());
                }
                let resp = self
                    .client
                    .post(format!("{url}/shutdown"))
                    .bearer_auth(&tok)
                    .timeout(Duration::from_secs(5))
                    .send()
                    .await
                    .map_err(|_| "シャットダウン要求の送信に失敗しました。".to_string())?;
                if !resp.status().is_success() {
                    return Err(format!(
                        "シャットダウン要求が拒否されました（HTTP {}）。",
                        resp.status().as_u16()
                    ));
                }
                Ok(())
            }
            .await;

            self.inner.lock().next_refresh_ms = now_ms() + 15_000;
            match res {
                Ok(()) => {
                    self.store.update_request_result(req_id, json!({ "delivery": "accepted" }));
                    self.store.audit(dev_id, "power.stop", Some("gpu"), Some(req_id), "sent");
                    self.update("unreachable", "シャットダウン要求を送信しました。", false);
                }
                Err(msg) => {
                    self.update("failed", &msg, false);
                    self.store.update_request_result(req_id, json!({ "delivery": "failed" }));
                    self.store.audit(dev_id, "power.stop", Some("gpu"), Some(req_id), "failed");
                }
            }
        }
    }

    async fn confirm_ssh_stop(&self, target: &str, acknowledged: bool) {
        let host = target.split('@').nth(1).unwrap_or("");
        let prefix = if acknowledged {
            "GPU がシャットダウン要求を受け付けました。"
        } else {
            "GPU からシャットダウン要求の応答を受け取れませんでした。"
        };
        self.update("stopping", &format!("{prefix} SSH の到達状態を確認しています。"), true);
        let deadline = now_ms() + 60_000;
        let mut misses = 0u8;
        loop {
            if self.backend.check_ssh(host, 22).await {
                misses = 0;
            } else {
                misses += 1;
            }
            if misses == 2 || now_ms() >= deadline {
                break;
            }
            tokio::time::sleep(self.ssh_poll_interval).await;
        }
        self.inner.lock().next_refresh_ms = now_ms() + 15_000;
        if misses == 2 {
            self.update(
                "unreachable",
                &format!("{prefix} GPU の SSH に到達できなくなりました。"),
                false,
            );
        } else {
            self.update("timeout", &format!("{prefix} 停止を確認できませんでした。"), false);
        }
    }
}
