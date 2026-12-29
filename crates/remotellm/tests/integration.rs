use parking_lot::Mutex;
use remotellm::auth::{launch_signature, matching_signature, random_token};
use remotellm::config::{Config, GpuConfig, PiConfig, Role};
use remotellm::pi::{BoxFuture, PiCloseInfo, PiEvent, PiHandle, PiLauncher};
use remotellm::power::{PowerBackend, SshError};
use remotellm::projects::{register_project, review, safe_directory, tree_root};
use remotellm::server::{create_router, AppOptions, AppState};
use remotellm::store::{DeviceScopes, SessionRow, Store};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use uuid::Uuid;

fn test_pi_cfg() -> PiConfig {
    PiConfig {
        mode: "native".into(),
        executable: "/bin/true".into(),
        distribution: None,
        args: vec![],
        provider: "local".into(),
        model: "test-model".into(),
        base_url: "http://127.0.0.1:10001/v1".into(),
        version: "1.7.0".into(),
        extension: None,
    }
}

struct FakeAgent {
    session_id: String,
    session_file: String,
    event_tx: mpsc::UnboundedSender<PiEvent>,
    calls: Mutex<Vec<(String, Value)>>,
    answers: Mutex<Vec<Value>>,
    compacted: AtomicBool,
    hold: AtomicBool,
    closed: AtomicBool,
}

impl FakeAgent {
    fn emit(&self, msg: Value) {
        let _ = self.event_tx.send(PiEvent::Message(msg));
    }

    fn settle(&self, aborted: bool) {
        self.emit(json!({ "type": "agent_settled", "aborted": aborted }));
    }

    fn close_with(&self, code: Option<i32>, drained: bool, supervised: bool) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            let _ = self.event_tx.send(PiEvent::Closed(PiCloseInfo {
                code,
                drained,
                supervised,
            }));
        }
    }
}

impl PiHandle for FakeAgent {
    fn session_file(&self) -> &str {
        &self.session_file
    }

    fn session_exists(&self) -> bool {
        true
    }

    fn write(&self, value: &Value) -> Result<(), String> {
        self.answers.lock().push(value.clone());
        Ok(())
    }

    fn call<'a>(
        &'a self,
        method: &'a str,
        args: Value,
        _timeout: Duration,
    ) -> BoxFuture<'a, Result<Value, (String, bool)>> {
        let method_s = method.to_string();
        Box::pin(async move {
            self.calls.lock().push((method_s.clone(), args));
            match method_s.as_str() {
                "get_state" => Ok(json!({
                    "model": { "provider": "local", "id": "test-model", "baseUrl": "http://127.0.0.1:10001/v1" },
                    "sessionFile": self.session_file,
                    "sessionId": self.session_id,
                })),
                "get_session_stats" => {
                    let used = if self.compacted.load(Ordering::Relaxed) { 320 } else { 1200 };
                    Ok(json!({
                        "tokens": { "input": used, "output": 200, "cacheRead": 0, "cacheWrite": 0, "total": used + 200 },
                        "cost": 0,
                        "contextUsage": { "tokens": used, "contextWindow": 10000, "percent": (used as f64) / 100.0 },
                        "userMessages": 1,
                        "assistantMessages": 1,
                        "toolCalls": 0,
                        "totalMessages": 2,
                    }))
                }
                "compact" => {
                    self.compacted.store(true, Ordering::Relaxed);
                    Ok(json!({ "tokensBefore": 1200, "estimatedTokensAfter": 320 }))
                }
                "abort" => {
                    self.settle(true);
                    Ok(json!({ "disposition": "accepted" }))
                }
                "prompt" => Ok(json!({ "disposition": "started" })),
                _ => Ok(json!({ "disposition": "queued" })),
            }
        })
    }

    fn end(&self) {
        if !self.hold.load(Ordering::Acquire) {
            self.close_with(Some(0), true, true);
        }
    }
}

struct FakeLauncher {
    agents: Mutex<HashMap<String, Arc<FakeAgent>>>,
    title_override: Mutex<Option<String>>,
}

impl FakeLauncher {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            agents: Mutex::new(HashMap::new()),
            title_override: Mutex::new(None),
        })
    }

    fn get(&self, session_id: &str) -> Option<Arc<FakeAgent>> {
        self.agents.lock().get(session_id).cloned()
    }
}

impl PiLauncher for FakeLauncher {
    fn launch<'a>(
        &'a self,
        _config: &'a PiConfig,
        data: &'a Path,
        session: &'a SessionRow,
        event_tx: mpsc::UnboundedSender<PiEvent>,
    ) -> BoxFuture<'a, Result<Arc<dyn PiHandle>, String>> {
        let sid = session.id.clone();
        let sfile = data.join(format!("{sid}.jsonl")).to_string_lossy().to_string();
        Box::pin(async move {
            let agent = Arc::new(FakeAgent {
                session_id: sid.clone(),
                session_file: sfile,
                event_tx,
                calls: Mutex::new(Vec::new()),
                answers: Mutex::new(Vec::new()),
                compacted: AtomicBool::new(false),
                hold: AtomicBool::new(false),
                closed: AtomicBool::new(false),
            });
            self.agents.lock().insert(sid, Arc::clone(&agent));
            Ok(agent as Arc<dyn PiHandle>)
        })
    }

    fn summarize_title<'a>(
        &'a self,
        _config: &'a PiConfig,
        _session: &'a SessionRow,
        _user_text: &'a str,
        _assistant_text: &'a str,
    ) -> BoxFuture<'a, Option<String>> {
        let t = self.title_override.lock().clone();
        Box::pin(async move { t })
    }
}

struct FakePower {
    probe_fn: Box<dyn Fn() -> (String, String) + Send + Sync>,
    wol_fn: Box<dyn Fn() -> Result<(), String> + Send + Sync>,
    ssh_fn: Box<dyn Fn(&str, &[String]) -> Result<(), SshError> + Send + Sync>,
    check_ssh_fn: Box<dyn Fn(&str, u16) -> bool + Send + Sync>,
}

impl PowerBackend for FakePower {
    fn probe<'a>(&'a self, _gpu: &'a GpuConfig) -> BoxFuture<'a, (String, String)> {
        let res = (self.probe_fn)();
        Box::pin(async move { res })
    }
    fn magic_packet<'a>(&'a self, _gpu: &'a GpuConfig) -> BoxFuture<'a, Result<(), String>> {
        let res = (self.wol_fn)();
        Box::pin(async move { res })
    }
    fn run_ssh<'a>(&'a self, program: &'a str, args: &'a [String]) -> BoxFuture<'a, Result<(), SshError>> {
        let res = (self.ssh_fn)(program, args);
        Box::pin(async move { res })
    }
    fn check_ssh<'a>(&'a self, host: &'a str, port: u16) -> BoxFuture<'a, bool> {
        let res = (self.check_ssh_fn)(host, port);
        Box::pin(async move { res })
    }
}

struct Fixture {
    origin: String,
    state: Arc<AppState>,
    dir: TempDir,
    client: reqwest::Client,
}

impl Fixture {
    async fn start(
        role: Role,
        remote_root: Option<std::path::PathBuf>,
        gpu: Option<GpuConfig>,
        options: AppOptions,
    ) -> Self {
        let dir = TempDir::new().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let local_origin = format!("http://127.0.0.1:{port}");
        let config = Config {
            role,
            port,
            data: dir.path().join("state"),
            local_origin: local_origin.clone(),
            public_origin: Some("https://test.example.ts.net".into()),
            wake_origin: None,
            dev_origin: None,
            push_subject: "https://remote-llm.invalid".into(),
            max_concurrent: 2,
            lan_access: false,
            remote_project_root: remote_root,
            pi: Some(test_pi_cfg()),
            gpu,
        };
        let store = Arc::new(Store::open(&config.data).unwrap());
        let state = AppState::with_options(config, store, options);
        let router = create_router(Arc::clone(&state));
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        Self {
            origin: local_origin,
            state,
            dir,
            client: reqwest::Client::new(),
        }
    }

    async fn login(&self, name: &str, scopes: DeviceScopes) -> (String, String) {
        let (id, code) = self.state.store.issue_device(name, &scopes);
        let resp = self
            .client
            .post(format!("{}/api/pair", self.origin))
            .header("Origin", &self.origin)
            .json(&json!({ "code": code }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let cookie = resp
            .headers()
            .get("set-cookie")
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();
        (id, cookie)
    }

    async fn get(&self, path: &str, cookie: &str, extra: &[(&str, &str)]) -> (u16, Value) {
        let mut req = self
            .client
            .get(format!("{}{path}", self.origin))
            .header("Cookie", cookie);
        for &(k, v) in extra {
            req = req.header(k, v);
        }
        let resp = req.send().await.unwrap();
        let code = resp.status().as_u16();
        let body = resp.json::<Value>().await.unwrap_or(Value::Null);
        (code, body)
    }

    async fn post(&self, path: &str, cookie: &str, body: Value, extra: &[(&str, &str)]) -> (u16, Value) {
        let mut req = self
            .client
            .post(format!("{}{path}", self.origin))
            .header("Origin", &self.origin)
            .header("Cookie", cookie)
            .json(&body);
        for &(k, v) in extra {
            req = req.header(k, v);
        }
        let resp = req.send().await.unwrap();
        let code = resp.status().as_u16();
        let val = resp.json::<Value>().await.unwrap_or(Value::Null);
        (code, val)
    }
}

fn cmd(mut v: Value) -> Value {
    v.as_object_mut()
        .unwrap()
        .insert("request".into(), json!(Uuid::new_v4().to_string()));
    v
}

async fn eventually<F, Fut>(label: &str, mut f: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if f().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    panic!("timed out waiting for: {label}");
}

#[tokio::test]
async fn test_01_windows_launcher_local_one_time_pairing() {
    let secret = random_token();
    let app = Fixture::start(
        Role::Dev,
        None,
        None,
        AppOptions {
            stop_secret: Some(secret.clone()),
            ..Default::default()
        },
    )
    .await;

    let nonce = random_token();
    let sig = launch_signature(&secret, &["request", &nonce]);
    assert_eq!(app.post("/internal/launch", "", json!({ "nonce": nonce }), &[]).await.0, 404);
    assert_eq!(
        app.post("/internal/launch", "", json!({ "nonce": random_token() }), &[("X-RemoteLLM-Launch", &sig)])
            .await
            .0,
        404
    );
    assert_eq!(
        app.post(
            "/internal/launch",
            "",
            json!({ "nonce": nonce }),
            &[("X-RemoteLLM-Launch", &sig), ("X-Forwarded-Proto", "https")]
        )
        .await
        .0,
        404
    );

    let (code_st, issued) = app
        .post("/internal/launch", "", json!({ "nonce": nonce }), &[("X-RemoteLLM-Launch", &sig)])
        .await;
    assert_eq!(code_st, 200);
    let code = issued["code"].as_str().unwrap().to_string();
    assert!(matching_signature(
        issued["signature"].as_str(),
        &launch_signature(&secret, &["response", &nonce, &code])
    ));

    // Proxy cannot redeem launcher code
    assert_eq!(
        app.post("/api/pair", "", json!({ "code": code }), &[("X-Forwarded-Proto", "https")])
            .await
            .0,
        401
    );

    // Concurrent local pairing: exactly one succeeds
    let (r1, r2) = tokio::join!(
        app.client.post(format!("{}/api/pair", app.origin)).header("Origin", &app.origin).json(&json!({ "code": code })).send(),
        app.client.post(format!("{}/api/pair", app.origin)).header("Origin", &app.origin).json(&json!({ "code": code })).send(),
    );
    let r1 = r1.unwrap();
    let r2 = r2.unwrap();
    let mut codes = [r1.status().as_u16(), r2.status().as_u16()];
    codes.sort();
    assert_eq!(codes, [200, 401]);
    let winner = if r1.status() == 200 { r1 } else { r2 };
    let cookie = winner.headers().get("set-cookie").unwrap().to_str().unwrap().split(';').next().unwrap();
    assert_eq!(app.get("/api/home", cookie, &[]).await.1["manage"], true);
}

#[tokio::test]
async fn test_02_remote_project_create_in_parent_root() {
    let root_dir = TempDir::new().unwrap();
    let root = root_dir.path().to_path_buf();
    let app = Fixture::start(Role::Dev, Some(root.clone()), None, AppOptions::default()).await;

    let (_, phone) = app
        .login("スマホ", DeviceScopes { manage: false, control: true, wake: false, projects: Some(json!("*")) })
        .await;
    let (_, scoped) = app
        .login("限定端末", DeviceScopes { manage: false, control: true, wake: false, projects: Some(json!([])) })
        .await;
    let (_, viewer) = app
        .login("閲覧端末", DeviceScopes { manage: false, control: false, wake: false, projects: Some(json!("*")) })
        .await;

    let proxy = &[("X-Forwarded-Proto", "https")];
    assert_eq!(app.get("/api/home", &phone, proxy).await.1["projectCreationRoot"], root.to_string_lossy().as_ref());
    assert!(app.get("/api/home", &scoped, &[]).await.1["projectCreationRoot"].is_null());
    assert!(app.get("/api/home", &viewer, &[]).await.1["projectCreationRoot"].is_null());

    for c in [&scoped, &viewer] {
        assert_eq!(app.post("/api/project/create", c, cmd(json!({ "name": "拒否" })), proxy).await.0, 403);
    }
    let long_name = "a".repeat(81);
    for bad in ["..", "../escape", "a/b", "C:\\escape", "CON.txt", "LPT¹", ".git", "末尾.", &long_name] {
        assert_eq!(app.post("/api/project/create", &phone, cmd(json!({ "name": bad })), proxy).await.0, 400, "{bad}");
    }

    fs::create_dir(root.join("既存")).unwrap();
    assert_eq!(app.post("/api/project/create", &phone, cmd(json!({ "name": "既存" })), proxy).await.0, 409);
    assert_eq!(
        app.post("/api/project/register", &phone, cmd(json!({ "path": root.join("他"), "create": true })), proxy)
            .await
            .0,
        403
    );

    let req = cmd(json!({ "name": "新規 プロジェクト" }));
    let (c1, d1) = app.post("/api/project/create", &phone, req.clone(), proxy).await;
    let (c2, d2) = app.post("/api/project/create", &phone, req, proxy).await;
    assert_eq!(c1, 201);
    assert_eq!(c2, 201);
    assert_eq!(d1["target"], d2["target"]);
    assert_eq!(d2["duplicate"], true);
}

#[tokio::test]
async fn test_03_remote_project_hierarchy_browse_and_register() {
    let root_dir = TempDir::new().unwrap();
    let root = root_dir.path().join("projects");
    let existing = root.join("分類").join("既存");
    let repo = root.join("GitRepo");
    let outside = root_dir.path().join("outside");
    for d in [&existing, &repo.join("src"), &outside, &root.join(".hidden")] {
        fs::create_dir_all(d).unwrap();
    }
    Command::new("git").args(["init", "-q"]).arg(&repo).status().unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, root.join("外部リンク")).unwrap();
    fs::write(root.join("メモ.txt"), "file").unwrap();

    let app = Fixture::start(Role::Dev, Some(root.clone()), None, AppOptions::default()).await;
    let repo_safe = safe_directory(&repo.to_string_lossy()).unwrap();
    let pc_project = register_project(&app.state.store, &repo_safe, &repo_safe, "Git のプロジェクト").unwrap();

    let (_, phone) = app
        .login("スマホ", DeviceScopes { manage: false, control: true, wake: false, projects: Some(json!("*")) })
        .await;
    let proxy = &[("X-Forwarded-Proto", "https")];

    let (st, top) = app.get("/api/project/folders?folder=", &phone, proxy).await;
    assert_eq!(st, 200);
    assert_eq!(top["canRegister"], false);
    assert_eq!(top["canCreate"], true);
    let names: Vec<&str> = top["folders"].as_array().unwrap().iter().map(|f| f["name"].as_str().unwrap()).collect();
    assert_eq!(names, vec!["GitRepo", "分類"]);
    assert_eq!(top["folders"][0]["project"]["id"], pc_project);

    for bad in ["../outside", "/分類", "分類/../GitRepo", "外部リンク", ".hidden", "GitRepo/.git"] {
        let enc = bad.replace('/', "%2F");
        assert_eq!(app.get(&format!("/api/project/folders?folder={enc}"), &phone, proxy).await.0, 400, "{bad}");
        assert_eq!(app.post("/api/project/register-folder", &phone, cmd(json!({ "folder": bad })), proxy).await.0, 400, "{bad}");
    }
    assert_eq!(app.post("/api/project/register-folder", &phone, cmd(json!({ "folder": "GitRepo/src" })), proxy).await.0, 409);
    assert_eq!(app.post("/api/project/register-folder", &phone, cmd(json!({ "folder": "分類/既存" })), proxy).await.0, 201);
    assert_eq!(app.post("/api/project/register-folder", &phone, cmd(json!({ "folder": "分類/既存" })), proxy).await.0, 409);
}

#[tokio::test]
async fn test_04_and_05_security_proxy_funnel_origin_symlink_revocation() {
    let app = Fixture::start(Role::Dev, None, None, AppOptions::default()).await;
    let (admin_id, admin) = app
        .login("PC", DeviceScopes { manage: true, control: true, wake: false, projects: Some(json!("*")) })
        .await;
    let (_, other) = app
        .login("スマホ", DeviceScopes { manage: false, control: true, wake: false, projects: Some(json!([])) })
        .await;

    // Unauth rejected
    assert_eq!(app.get("/api/home", "", &[]).await.0, 401);
    // Funnel rejected
    assert_eq!(app.get("/api/home", &admin, &[("tailscale-funnel-request", "1")]).await.0, 403);
    // Wrong origin on POST rejected
    let bad_origin = app
        .client
        .post(format!("{}/api/signout", app.origin))
        .header("Origin", "https://evil.example")
        .header("Cookie", &admin)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_origin.status(), 403);

    // Remote admin redeem rejected
    let (_, adm_code) = app.state.store.issue_device(
        "RemoteAdmin",
        &DeviceScopes { manage: true, control: true, wake: false, projects: Some(json!("*")) },
    );
    let remote_pair = app
        .post("/api/pair", "", json!({ "code": adm_code }), &[("X-Forwarded-Proto", "https")])
        .await;
    assert_eq!(remote_pair.0, 403);

    // Symlink project rejected
    let real_dir = app.dir.path().join("real");
    let link_dir = app.dir.path().join("link");
    fs::create_dir(&real_dir).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();
    assert_eq!(
        app.post("/api/project/register", &admin, cmd(json!({ "path": link_dir })), &[]).await.0,
        400
    );

    // Register real project, create session, other cannot see it
    let (st, proj) = app.post("/api/project/register", &admin, cmd(json!({ "path": real_dir })), &[]).await;
    assert_eq!(st, 201);
    let pid = proj["target"].as_str().unwrap();
    let (_, sess) = app
        .post("/api/session", &admin, cmd(json!({ "project": pid, "title": "秘密" })), &[])
        .await;
    let sid = sess["target"].as_str().unwrap().to_string();
    assert_eq!(app.get(&format!("/api/session/{sid}/history"), &other, &[]).await.0, 404);

    // Revoking device wakes long-poll immediately with 401
    let c2 = app.client.clone();
    let origin2 = app.origin.clone();
    let admin2 = admin.clone();
    let sid2 = sid.clone();
    let poll = tokio::spawn(async move {
        c2.get(format!("{origin2}/api/session/{sid2}/history?after=0&wait"))
            .header("Cookie", &admin2)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    app.state.store.revoke_device(&admin_id);
    let status = tokio::time::timeout(Duration::from_secs(2), poll).await.unwrap().unwrap();
    assert_eq!(status, 401);
}

#[tokio::test]
async fn japanese_conversation_uses_browser_character_limits() {
    let app = Fixture::start(
        Role::Dev,
        None,
        None,
        AppOptions {
            launcher: Some(FakeLauncher::new()),
            ..Default::default()
        },
    )
    .await;
    let folder = safe_directory(&app.dir.path().to_string_lossy()).unwrap();
    let project = register_project(&app.state.store, &folder, &folder, "work").unwrap();
    let (_, browser) = app
        .login("Phone", DeviceScopes { manage: false, control: true, wake: false, projects: Some(json!([project])) })
        .await;

    for (title, expected) in [
        (format!("{}…", "あ".repeat(48)), 201),
        (format!("{}😀", "あ".repeat(118)), 201),
        (format!("{}😀", "あ".repeat(119)), 400),
    ] {
        let (status, body) = app
            .post("/api/session", &browser, cmd(json!({ "project": project, "title": title })), &[])
            .await;
        assert_eq!(status, expected, "{body}");
    }
}

#[tokio::test]
async fn test_06_multi_device_serialize_dialog_stop_recover() {
    let launcher = FakeLauncher::new();
    let app = Fixture::start(
        Role::Dev,
        None,
        None,
        AppOptions {
            launcher: Some(launcher.clone()),
            ..Default::default()
        },
    )
    .await;

    let folder = safe_directory(&app.dir.path().to_string_lossy()).unwrap();
    let pid = register_project(&app.state.store, &folder, &folder, "work").unwrap();
    let (_, pc) = app
        .login("PC", DeviceScopes { manage: true, control: true, wake: false, projects: Some(json!("*")) })
        .await;

    let (_, s1) = app.post("/api/session", &pc, cmd(json!({ "project": pid, "title": "S1" })), &[]).await;
    let (_, s2) = app.post("/api/session", &pc, cmd(json!({ "project": pid, "title": "S2" })), &[]).await;
    let id1 = s1["target"].as_str().unwrap().to_string();
    let id2 = s2["target"].as_str().unwrap().to_string();

    // Start both on same worktree -> s2 must wait (serialized)
    let (c1, r1) = app
        .post(&format!("/api/session/{id1}/instruction"), &pc, cmd(json!({ "mode": "start", "text": "task1" })), &[])
        .await;
    assert_eq!(c1, 202);
    let run1 = r1["run"].as_str().unwrap().to_string();
    eventually("agent 1 spawns", || async { launcher.get(&id1).is_some() }).await;

    assert_eq!(
        app.post(&format!("/api/session/{id2}/instruction"), &pc, cmd(json!({ "mode": "start", "text": "task2" })), &[])
            .await
            .0,
        202
    );
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(launcher.get(&id2).is_none(), "s2 must be serialized behind s1 on same worktree");

    // Dialog request & confirm answer
    let agent1 = launcher.get(&id1).unwrap();
    agent1.emit(json!({
        "type": "extension_ui_request",
        "id": "dlg-1",
        "method": "confirm",
        "title": "確認",
        "message": "続行しますか？",
    }));
    eventually("session enters waiting state", || async {
        app.get(&format!("/api/session/{id1}/history"), &pc, &[]).await.1["session"]["state"] == "waiting"
    })
    .await;

    let (ans_st, _) = app
        .post(&format!("/api/session/{id1}/answer"), &pc, cmd(json!({ "dialog": "dlg-1", "confirmed": true })), &[])
        .await;
    assert_eq!(ans_st, 202);
    eventually("answer written to Pi", || async { !agent1.answers.lock().is_empty() }).await;
    assert_eq!(agent1.answers.lock()[0]["confirmed"], true);

    // Stop s1 -> s2 starts automatically
    assert_eq!(
        app.post(&format!("/api/session/{id1}/stop"), &pc, cmd(json!({ "run": run1 })), &[]).await.0,
        202
    );
    eventually("s1 stops and s2 starts", || async { launcher.get(&id2).is_some() }).await;
    launcher.get(&id2).unwrap().settle(false);
    eventually("s2 finishes", || async { !app.state.runtime.as_ref().unwrap().has_run(&id2) }).await;
}

#[tokio::test]
async fn test_07_pi_exited_holds_until_drained() {
    let launcher = FakeLauncher::new();
    let app = Fixture::start(
        Role::Dev,
        None,
        None,
        AppOptions {
            launcher: Some(launcher.clone()),
            ..Default::default()
        },
    )
    .await;

    let folder = safe_directory(&app.dir.path().to_string_lossy()).unwrap();
    let pid = register_project(&app.state.store, &folder, &folder, "work").unwrap();
    let (_, pc) = app
        .login("PC", DeviceScopes { manage: true, control: true, wake: false, projects: Some(json!("*")) })
        .await;
    let (_, s) = app.post("/api/session", &pc, cmd(json!({ "project": pid, "title": "Hold" })), &[]).await;
    let sid = s["target"].as_str().unwrap().to_string();

    app.post(&format!("/api/session/{sid}/instruction"), &pc, cmd(json!({ "mode": "start", "text": "go" })), &[]).await;
    eventually("agent spawns", || async { launcher.get(&sid).is_some() }).await;
    let agent = launcher.get(&sid).unwrap();
    agent.hold.store(true, Ordering::Release);
    agent.settle(false);
    agent.emit(json!({ "type": "remote_supervisor", "state": "pi_exited", "code": 0 }));

    eventually("complete with cleanupPending=true", || async {
        let h = app.get(&format!("/api/session/{sid}/history"), &pc, &[]).await.1;
        h["session"]["state"] == "complete" && h["session"]["cleanupPending"] == true && h["session"]["unresolved"] == true
    })
    .await;

    // Cannot start new run while cleanupPending
    let run_id = app.get(&format!("/api/session/{sid}/history"), &pc, &[]).await.1["session"]["run"].as_str().unwrap().to_string();
    assert_eq!(
        app.post(&format!("/api/session/{sid}/instruction"), &pc, cmd(json!({ "mode": "start", "run": run_id, "text": "next" })), &[])
            .await
            .0,
        409
    );

    // Drain completes -> unresolved clears
    agent.close_with(Some(0), true, true);
    eventually("unresolved clears after drained", || async {
        let h = app.get(&format!("/api/session/{sid}/history"), &pc, &[]).await.1;
        h["session"]["unresolved"] == false && h["session"]["cleanupPending"] == false
    })
    .await;
}

#[tokio::test]
async fn test_08_restart_interrupts_unfinished_without_rerun() {
    let dir = TempDir::new().unwrap();
    let data = dir.path().join("state");
    let store = Arc::new(Store::open(&data).unwrap());
    let sid = Uuid::new_v4().to_string();
    store.with_conn(|conn| {
        conn.execute(
            "INSERT INTO sessions(id,project,title,state,updated,kind) VALUES (?,'','Test','running','2026-01-01T00:00:00.000Z','chat')",
            rusqlite::params![&sid],
        ).unwrap();
    });
    let (_, cookie_dev) = store.issue_device("PC", &DeviceScopes { manage: true, control: true, wake: false, projects: Some(json!("*")) });
    let _ = cookie_dev;
    // Recreate AppState (simulating server restart)
    let cfg = Config {
        role: Role::Dev,
        port: 43999,
        data: data.clone(),
        local_origin: "http://127.0.0.1:43999".into(),
        public_origin: None,
        wake_origin: None,
        dev_origin: None,
        push_subject: "https://remote-llm.invalid".into(),
        max_concurrent: 2,
        lan_access: false,
        remote_project_root: None,
        pi: Some(test_pi_cfg()),
        gpu: None,
    };
    let state = AppState::new(cfg, store, None);
    let dev = remotellm::store::Device {
        id: "d".into(),
        name: "PC".into(),
        scopes: DeviceScopes { manage: true, control: true, wake: false, projects: Some(json!("*")) },
    };
    let row = state.store.get_session(&dev, &sid).unwrap();
    assert_eq!(row.state, "interrupted");
    assert!(row.unresolved);
    assert_eq!(state.runtime.as_ref().unwrap().active_run_count(), 0);
}

#[tokio::test]
async fn test_09_auto_title_stats_compact_chat_presets_delete() {
    let launcher = FakeLauncher::new();
    *launcher.title_override.lock() = Some("要約されたタイトル".into());
    let app = Fixture::start(
        Role::Dev,
        None,
        None,
        AppOptions {
            launcher: Some(launcher.clone()),
            ..Default::default()
        },
    )
    .await;

    let (_, pc) = app
        .login("PC", DeviceScopes { manage: true, control: true, wake: false, projects: Some(json!("*")) })
        .await;

    // Presets save
    assert_eq!(
        app.post(
            "/api/presets",
            &pc,
            cmd(json!({ "presets": [{ "id": "p1", "name": "簡潔", "prompt": "簡潔に" }, { "id": "p2", "name": "詳細", "prompt": "詳しく" }] })),
            &[]
        )
        .await
        .0,
        200
    );

    // Chat session with autoTitle=true
    let (st, created) = app
        .post(
            "/api/session",
            &pc,
            cmd(json!({ "kind": "chat", "title": "仮タイトル", "autoTitle": true, "pinned": true, "webSearch": true, "systemPrompt": "簡潔に" })),
            &[],
        )
        .await;
    assert_eq!(st, 201);
    let sid = created["target"].as_str().unwrap().to_string();

    app.post(&format!("/api/session/{sid}/instruction"), &pc, cmd(json!({ "mode": "start", "text": "hello" })), &[]).await;
    eventually("agent spawns", || async { launcher.get(&sid).is_some() }).await;
    let agent = launcher.get(&sid).unwrap();
    for sample in [
        json!({"prompt_n":100, "prompt_ms":50, "cache_n":20, "predicted_n":10, "predicted_ms":200, "ttftMs":60}),
        json!({"prompt_n":300, "prompt_ms":100, "cache_n":80, "predicted_n":60, "predicted_ms":400, "ttftMs":140}),
    ] {
        agent.emit(json!({
            "type": "extension_ui_request", "method": "setStatus",
            "statusKey": "remotellm.inference", "statusText": sample.to_string()
        }));
    }
    agent.emit(json!({
        "type": "message_end",
        "message": { "role": "assistant", "content": [{ "type": "text", "text": "こんにちは！" }] }
    }));
    agent.settle(false);

    eventually("auto title & stats updated", || async {
        let h = app.get(&format!("/api/session/{sid}/history"), &pc, &[]).await.1;
        h["session"]["title"] == "要約されたタイトル"
            && h["session"]["stats"]["contextUsage"]["tokens"] == 1200
    })
    .await;

    let history = app.get(&format!("/api/session/{sid}/history"), &pc, &[]).await.1;
    let metrics = history["events"].as_array().unwrap().iter().find(|e| e["kind"] == "metrics").unwrap();
    let totals = &metrics["body"]["inference"];
    assert_eq!(totals["measured"], 2);
    assert_eq!(totals["cached"], 100);
    assert_eq!(totals["prompt"], 400);
    assert_eq!(totals["generated"], 70);
    assert_eq!(totals["promptMs"], 150.0);
    assert_eq!(totals["decodeMs"], 600.0);
    assert_eq!(totals["ttftMs"], 200.0);

    // Compact
    assert_eq!(app.post(&format!("/api/session/{sid}/compact"), &pc, cmd(json!({})), &[]).await.0, 202);
    eventually("compact updates stats to 320", || async {
        let h = app.get(&format!("/api/session/{sid}/history"), &pc, &[]).await.1;
        h["session"]["state"] == "complete" && h["session"]["stats"]["contextUsage"]["tokens"] == 320
    })
    .await;

    // Delete
    assert_eq!(app.post(&format!("/api/session/{sid}/delete"), &pc, cmd(json!({})), &[]).await.0, 202);
    assert_eq!(app.get(&format!("/api/session/{sid}/history"), &pc, &[]).await.0, 404);
}

#[tokio::test]
async fn test_10_11_12_gpu_ssh_stop_and_unknown_handling() {
    let calls: Arc<Mutex<Vec<(String, Vec<String>)>>> = Arc::new(Mutex::new(Vec::new()));
    let checks = Arc::new(AtomicUsize::new(0));
    let calls_c = Arc::clone(&calls);
    let checks_c = Arc::clone(&checks);

    let backend = Arc::new(FakePower {
        probe_fn: Box::new(|| ("ready".into(), "推論可能".into())),
        wol_fn: Box::new(|| Ok(())),
        ssh_fn: Box::new(move |prog, args| {
            calls_c.lock().push((prog.to_string(), args.to_vec()));
            Ok(())
        }),
        check_ssh_fn: Box::new(move |host, port| {
            assert_eq!(host, "gpu.test");
            assert_eq!(port, 22);
            checks_c.fetch_add(1, Ordering::AcqRel) == 0
        }),
    });

    let gpu = GpuConfig {
        mac: "D8:43:AE:12:D1:4E".into(),
        broadcast: "192.168.10.255".into(),
        model: "test-model".into(),
        api_base: "http://127.0.0.1:18080/v1".into(),
        health_url: None,
        key_file: None,
        agent_url: None,
        agent_token_file: None,
        network: None,
        shutdown_ssh_target: Some("operator@gpu.test".into()),
        deadline_ms: 2000,
        ..Default::default()
    };

    let app = Fixture::start(
        Role::Dev,
        None,
        Some(gpu.clone()),
        AppOptions {
            power_backend: Some(backend),
            fast_power_intervals: true,
            ..Default::default()
        },
    )
    .await;

    let (_, op) = app
        .login("PC", DeviceScopes { manage: false, control: true, wake: false, projects: Some(json!("*")) })
        .await;
    let (_, viewer) = app
        .login("閲覧", DeviceScopes { manage: false, control: false, wake: false, projects: Some(json!("*")) })
        .await;

    assert_eq!(app.get("/api/home", &op, &[]).await.1["gpuCanShutdown"], true);
    assert_eq!(app.post("/api/power/stop", &viewer, cmd(json!({ "confirm": true })), &[]).await.0, 403);
    assert_eq!(app.post("/api/power/stop", &op, cmd(json!({ "confirm": false })), &[]).await.0, 400);

    let req = cmd(json!({ "confirm": true }));
    let req_id = req["request"].as_str().unwrap().to_string();
    assert_eq!(app.post("/api/power/stop", &op, req, &[]).await.0, 202);
    eventually("SSH reachability confirms unreachable", || async {
        app.get("/api/home", &op, &[]).await.1["power"]["phase"] == "unreachable"
    })
    .await;
    assert_eq!(app.get(&format!("/api/request/{req_id}"), &op, &[]).await.1["delivery"], "accepted");
    assert_eq!(checks.load(Ordering::Acquire), 3);
    assert_eq!(calls.lock()[0].0, "ssh");

    // Test 12: SSH exit 255 connection drop preserves delivery=unknown
    let backend2 = Arc::new(FakePower {
        probe_fn: Box::new(|| ("ready".into(), "推論可能".into())),
        wol_fn: Box::new(|| Ok(())),
        ssh_fn: Box::new(|_, _| {
            Err(SshError {
                code: Some(255),
                killed: false,
                stderr: "Connection closed by remote host.".into(),
            })
        }),
        check_ssh_fn: Box::new(|_, _| false),
    });
    let app2 = Fixture::start(
        Role::Dev,
        None,
        Some(gpu),
        AppOptions {
            power_backend: Some(backend2),
            fast_power_intervals: true,
            ..Default::default()
        },
    )
    .await;
    let (_, pc2) = app2
        .login("PC", DeviceScopes { manage: false, control: true, wake: false, projects: Some(json!("*")) })
        .await;
    let req2 = cmd(json!({ "confirm": true }));
    let req2_id = req2["request"].as_str().unwrap().to_string();
    assert_eq!(app2.post("/api/power/stop", &pc2, req2, &[]).await.0, 202);
    eventually("SSH drop reaches unreachable", || async {
        app2.get("/api/home", &pc2, &[]).await.1["power"]["phase"] == "unreachable"
    })
    .await;
    assert_eq!(app2.get(&format!("/api/request/{req2_id}"), &pc2, &[]).await.1["delivery"], "unknown");
}

#[tokio::test]
async fn test_13_git_diff_review_modified_deleted_untracked_and_non_git() {
    let dir = TempDir::new().unwrap();
    let d = dir.path().to_string_lossy().to_string();
    assert_eq!(review(&d).await.unwrap()["kind"], "none");

    let run = |args: &[&str]| {
        Command::new("git").args(args).current_dir(dir.path()).status().unwrap()
    };
    run(&["init", "-q"]);
    fs::write(dir.path().join("before.txt"), "before\n").unwrap();
    fs::write(dir.path().join("deleted.txt"), "delete\n").unwrap();
    run(&["add", "."]);
    run(&["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base"]);
    fs::write(dir.path().join("before.txt"), "after\n").unwrap();
    fs::remove_file(dir.path().join("deleted.txt")).unwrap();
    fs::write(dir.path().join("新規 ファイル.txt"), "日本語\n").unwrap();

    let data = review(&d).await.unwrap();
    assert_eq!(data["kind"], "git");
    assert_eq!(data["base"], "HEAD");
    assert!(data["diff"].as_str().unwrap().contains("+after"));
    let mut statuses: Vec<&str> = data["files"].as_array().unwrap().iter().map(|f| f["status"].as_str().unwrap()).collect();
    statuses.sort();
    assert_eq!(statuses, vec!["A?", "D", "M"]);
    let untracked = data["files"].as_array().unwrap().iter().find(|f| f["status"] == "A?").unwrap();
    assert_eq!(untracked["patch"], "+日本語\n+");
    assert_eq!(tree_root(&d).await.unwrap().unwrap(), safe_directory(&d).unwrap());
}

#[tokio::test]
async fn test_14_and_15_wake_relay_coalesce_ready_and_timeout() {
    let checked = Arc::new(AtomicUsize::new(0));
    let packets = Arc::new(AtomicUsize::new(0));
    let c1 = Arc::clone(&checked);
    let p1 = Arc::clone(&packets);

    let backend = Arc::new(FakePower {
        probe_fn: Box::new(move || {
            if c1.fetch_add(1, Ordering::AcqRel) == 0 {
                ("unreachable".into(), "不通".into())
            } else {
                ("ready".into(), "推論成功".into())
            }
        }),
        wol_fn: Box::new(move || {
            p1.fetch_add(1, Ordering::AcqRel);
            Ok(())
        }),
        ssh_fn: Box::new(|_, _| Ok(())),
        check_ssh_fn: Box::new(|_, _| false),
    });

    let gpu = GpuConfig {
        mac: "D8:43:AE:12:D1:4E".into(),
        broadcast: "192.168.10.255".into(),
        model: "test-model".into(),
        api_base: "http://127.0.0.1:18080/v1".into(),
        health_url: Some("http://127.0.0.1:18080/health".into()),
        key_file: None,
        agent_url: None,
        agent_token_file: None,
        network: None,
        shutdown_ssh_target: None,
        deadline_ms: 2000,
        ..Default::default()
    };

    let app = Fixture::start(
        Role::Wake,
        None,
        Some(gpu.clone()),
        AppOptions {
            power_backend: Some(backend),
            fast_power_intervals: true,
            ..Default::default()
        },
    )
    .await;

    let (_, first) = app.login("PC", DeviceScopes { manage: false, control: false, wake: true, projects: None }).await;
    let (_, second) = app.login("スマホ", DeviceScopes { manage: false, control: false, wake: true, projects: None }).await;

    assert_eq!(app.post("/api/power/start", "", cmd(json!({ "confirm": true })), &[]).await.0, 401);
    assert_eq!(app.post("/api/power/start", &first, cmd(json!({ "confirm": false })), &[]).await.0, 400);

    let req = cmd(json!({ "confirm": true }));
    let req_id = req["request"].as_str().unwrap().to_string();
    assert_eq!(app.post("/api/power/start", &first, req.clone(), &[]).await.0, 202);
    assert_eq!(app.post("/api/power/start", &first, req, &[]).await.1["duplicate"], true);
    assert_eq!(app.post("/api/power/start", &second, cmd(json!({ "confirm": true })), &[]).await.1["delivery"], "coalesced");

    eventually("wake relay reaches ready", || async {
        app.get("/api/home", &first, &[]).await.1["power"]["phase"] == "ready"
    })
    .await;
    assert_eq!(packets.load(Ordering::Acquire), 1);
    assert_eq!(app.get(&format!("/api/request/{req_id}"), &first, &[]).await.1["delivery"], "ready");

    // Timeout & revoked device
    let timeout_backend = Arc::new(FakePower {
        probe_fn: Box::new(|| ("unreachable".into(), "疎通なし".into())),
        wol_fn: Box::new(|| Ok(())),
        ssh_fn: Box::new(|_, _| Ok(())),
        check_ssh_fn: Box::new(|_, _| false),
    });
    let mut gpu2 = gpu;
    gpu2.deadline_ms = 60;
    let app2 = Fixture::start(
        Role::Wake,
        None,
        Some(gpu2),
        AppOptions {
            power_backend: Some(timeout_backend),
            fast_power_intervals: true,
            ..Default::default()
        },
    )
    .await;
    let (dev_id, dev_cookie) = app2
        .login("PC", DeviceScopes { manage: false, control: false, wake: true, projects: None })
        .await;
    let req2 = cmd(json!({ "confirm": true }));
    let req2_id = req2["request"].as_str().unwrap().to_string();
    assert_eq!(app2.post("/api/power/start", &dev_cookie, req2, &[]).await.0, 202);
    eventually("timeout recorded", || async {
        app2.get(&format!("/api/request/{req2_id}"), &dev_cookie, &[]).await.1["delivery"] == "timeout"
    })
    .await;
    app2.state.store.revoke_device(&dev_id);
    assert_eq!(app2.post("/api/power/start", &dev_cookie, cmd(json!({ "confirm": true })), &[]).await.0, 401);
}

#[tokio::test]
async fn test_16_static_brotli_etag_and_home_304() {
    let app = Fixture::start(Role::Dev, None, None, AppOptions::default()).await;
    let res = app
        .client
        .get(format!("{}/", app.origin))
        .header("Accept-Encoding", "br, gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let etag = res.headers().get("etag").unwrap().to_str().unwrap().to_string();
    assert_eq!(
        app.client
            .get(format!("{}/", app.origin))
            .header("If-None-Match", &etag)
            .send()
            .await
            .unwrap()
            .status(),
        304
    );

    let html = app.client.get(format!("{}/", app.origin)).send().await.unwrap().text().await.unwrap();
    let js_path = html.split('"').find(|s| s.starts_with("/assets/") && s.ends_with(".js")).unwrap();
    let asset = app
        .client
        .get(format!("{}{js_path}", app.origin))
        .header("Accept-Encoding", "br")
        .send()
        .await
        .unwrap();
    assert_eq!(asset.headers().get("content-encoding").unwrap(), "br");
    assert_eq!(asset.headers().get("cache-control").unwrap(), "public, max-age=31536000, immutable");
}

#[tokio::test]
async fn test_17_cross_client_reflection_latency_benchmark() {
    let launcher = FakeLauncher::new();
    let app = Fixture::start(
        Role::Dev,
        None,
        None,
        AppOptions {
            launcher: Some(launcher.clone()),
            ..Default::default()
        },
    )
    .await;
    let folder = safe_directory(&app.dir.path().to_string_lossy()).unwrap();
    let pid = register_project(&app.state.store, &folder, &folder, "計測").unwrap();
    let (_, sender) = app
        .login("送信", DeviceScopes { manage: false, control: true, wake: false, projects: Some(json!([pid])) })
        .await;
    let (_, watcher) = app
        .login("観測", DeviceScopes { manage: false, control: false, wake: false, projects: Some(json!([pid])) })
        .await;

    let mut acks = Vec::with_capacity(20);
    let mut refls = Vec::with_capacity(20);
    for _ in 0..20 {
        let (_, sess) = app.post("/api/session", &sender, cmd(json!({ "project": pid, "title": "計測" })), &[]).await;
        let sid = sess["target"].as_str().unwrap().to_string();

        let c_w = app.client.clone();
        let o_w = app.origin.clone();
        let wc = watcher.clone();
        let sid_w = sid.clone();
        let wait_task = tokio::spawn(async move {
            c_w.get(format!("{o_w}/api/session/{sid_w}/history?after=0&wait"))
                .header("Cookie", &wc)
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(8)).await;

        let t0 = Instant::now();
        let (st, _) = app
            .post(&format!("/api/session/{sid}/instruction"), &sender, cmd(json!({ "mode": "start", "text": "計測" })), &[])
            .await;
        let ack = t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(st, 202);
        let update = wait_task.await.unwrap();
        let refl = t0.elapsed().as_secs_f64() * 1000.0;
        assert!(update["events"].as_array().unwrap().iter().any(|e| e["kind"] == "state" && e["body"]["state"] == "queued"));
        acks.push(ack);
        refls.push(refl);

        eventually("agent spawns", || async { launcher.get(&sid).is_some() }).await;
        launcher.get(&sid).unwrap().settle(false);
        eventually("run finishes", || async { !app.state.runtime.as_ref().unwrap().has_run(&sid) }).await;
    }
    acks.sort_by(|a, b| a.partial_cmp(b).unwrap());
    refls.sort_by(|a, b| a.partial_cmp(b).unwrap());
    eprintln!("RUST acknowledged p50={:.2}ms p95={:.2}ms", acks[9], acks[18]);
    eprintln!("RUST reflected    p50={:.2}ms p95={:.2}ms", refls[9], refls[18]);
    assert!(refls[18] < 20.0);
}

#[tokio::test]
async fn test_18_lan_access_allows_private_ip_and_mdns_rejects_external_and_admin() {
    let dir = TempDir::new().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let local_origin = format!("http://127.0.0.1:{port}");
    let store = Arc::new(Store::open(&dir.path().join("state")).unwrap());

    let make_state = |port_num: u16, lan_access: bool| {
        let local_origin = format!("http://127.0.0.1:{port_num}");
        let cfg = Config {
            role: Role::Dev,
            port: port_num,
            data: dir.path().join("state"),
            local_origin,
            public_origin: Some("https://test.example.ts.net".into()),
            wake_origin: None,
            dev_origin: None,
            push_subject: "https://remote-llm.invalid".into(),
            max_concurrent: 2,
            lan_access,
            remote_project_root: None,
            pi: Some(test_pi_cfg()),
            gpu: None,
        };
        AppState::with_options(
            cfg,
            Arc::clone(&store),
            AppOptions {
                stop_secret: Some("secret-token-for-test-only-0123456789012345".into()),
                ..Default::default()
            },
        )
    };

    let client = reqwest::Client::new();

    // lan_access = false rejects LAN Host
    let listener_off = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port_off = listener_off.local_addr().unwrap().port();
    let state_off = make_state(port_off, false);
    let router_off = create_router(state_off);
    tokio::spawn(async move {
        axum::serve(listener_off, router_off).await.unwrap();
    });
    let res_off = client
        .get(format!("http://127.0.0.1:{port_off}/"))
        .header("Host", format!("192.168.10.7:{port_off}"))
        .send()
        .await
        .unwrap();
    assert_eq!(res_off.status(), 403);

    // lan_access = true allows private IPv4 & .local mDNS
    let state_on = make_state(port, true);
    let router = create_router(Arc::clone(&state_on));
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });

    for lan_host in [format!("192.168.10.7:{port}"), format!("zenbook.local:{port}")] {
        let get_root = client
            .get(format!("{local_origin}/"))
            .header("Host", &lan_host)
            .send()
            .await
            .unwrap();
        assert_eq!(get_root.status(), 200);
    }

    // Pairing a control device via LAN succeeds without Secure cookie attribute
    let (_, ctrl_code) = store.issue_device(
        "スマホ",
        &DeviceScopes {
            manage: false,
            control: true,
            wake: false,
            projects: Some(json!("*")),
        },
    );
    let lan_host = format!("192.168.10.7:{port}");
    let lan_origin = format!("http://{lan_host}");
    let pair_res = client
        .post(format!("{local_origin}/api/pair"))
        .header("Host", &lan_host)
        .header("Origin", &lan_origin)
        .json(&json!({ "code": ctrl_code }))
        .send()
        .await
        .unwrap();
    assert_eq!(pair_res.status(), 200);
    let set_cookie = pair_res
        .headers()
        .get("set-cookie")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(!set_cookie.contains("Secure"));
    let cookie = set_cookie.split(';').next().unwrap().to_string();

    let home_res = client
        .get(format!("{local_origin}/api/home"))
        .header("Host", &lan_host)
        .header("Cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(home_res.status(), 200);

    // Admin pairing via LAN must be rejected (local = false)
    let (_, adm_code) = store.issue_device(
        "LanAdmin",
        &DeviceScopes {
            manage: true,
            control: true,
            wake: false,
            projects: Some(json!("*")),
        },
    );
    let adm_pair = client
        .post(format!("{local_origin}/api/pair"))
        .header("Host", &lan_host)
        .header("Origin", &lan_origin)
        .json(&json!({ "code": adm_code }))
        .send()
        .await
        .unwrap();
    assert_eq!(adm_pair.status(), 403);

    // Internal routes via LAN must be rejected
    let internal = client
        .post(format!("{local_origin}/internal/stop"))
        .header("Host", &lan_host)
        .header("Origin", &lan_origin)
        .send()
        .await
        .unwrap();
    assert_eq!(internal.status(), 404);

    // External host, public IP, wrong port, proxy headers, and mismatched Origin must be rejected
    for bad_host in [
        format!("evil.example:{port}"),
        format!("8.8.8.8:{port}"),
        "192.168.10.7:9999".to_string(),
        format!("sub.zenbook.local:{port}"),
    ] {
        let bad = client
            .get(format!("{local_origin}/"))
            .header("Host", &bad_host)
            .send()
            .await
            .unwrap();
        assert_eq!(bad.status(), 403, "expected 403 for {bad_host}");
    }

    let proxied = client
        .get(format!("{local_origin}/"))
        .header("Host", &lan_host)
        .header("X-Forwarded-For", "192.168.10.50")
        .send()
        .await
        .unwrap();
    assert_eq!(proxied.status(), 403);

    let bad_origin_post = client
        .post(format!("{local_origin}/api/signout"))
        .header("Host", &lan_host)
        .header("Origin", "http://evil.example")
        .header("Cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_origin_post.status(), 403);
}

#[tokio::test]
async fn auto_review_defaults_off_and_toggles_via_metadata() {
    let app = Fixture::start(
        Role::Dev,
        None,
        None,
        AppOptions {
            launcher: Some(FakeLauncher::new()),
            ..Default::default()
        },
    )
    .await;
    let folder = safe_directory(&app.dir.path().to_string_lossy()).unwrap();
    let project = register_project(&app.state.store, &folder, &folder, "work").unwrap();
    let (_, browser) = app
        .login("Phone", DeviceScopes { manage: false, control: true, wake: false, projects: Some(json!([project])) })
        .await;

    // Default autoReview is false
    let (status, created) = app
        .post("/api/session", &browser, cmd(json!({ "project": project, "title": "default off" })), &[])
        .await;
    assert_eq!(status, 201, "{created}");
    let id1 = created["target"].as_str().unwrap().to_string();

    // Explicit autoReview: true
    let (status, created2) = app
        .post(
            "/api/session",
            &browser,
            cmd(json!({ "project": project, "title": "explicit on", "autoReview": true })),
            &[],
        )
        .await;
    assert_eq!(status, 201, "{created2}");
    let id2 = created2["target"].as_str().unwrap().to_string();

    let (_, home) = app.get("/api/home", &browser, &[]).await;
    let sessions = home["sessions"].as_array().unwrap();
    let s1 = sessions.iter().find(|s| s["id"] == id1).unwrap();
    let s2 = sessions.iter().find(|s| s["id"] == id2).unwrap();
    assert_eq!(s1["autoReview"], false);
    assert_eq!(s2["autoReview"], true);

    // Toggle id1 to true via metadata
    let (status, body) = app
        .post(
            &format!("/api/session/{id1}/metadata"),
            &browser,
            cmd(json!({ "title": "default off", "archived": false, "autoReview": true })),
            &[],
        )
        .await;
    assert_eq!(status, 202, "{body}");

    let (_, home) = app.get("/api/home", &browser, &[]).await;
    let s1 = home["sessions"].as_array().unwrap().iter().find(|s| s["id"] == id1).unwrap();
    assert_eq!(s1["autoReview"], true);

    // Toggle id1 back to false via metadata
    let (status, body) = app
        .post(
            &format!("/api/session/{id1}/metadata"),
            &browser,
            cmd(json!({ "title": "default off", "archived": false, "autoReview": false })),
            &[],
        )
        .await;
    assert_eq!(status, 202, "{body}");

    let (_, home) = app.get("/api/home", &browser, &[]).await;
    let s1 = home["sessions"].as_array().unwrap().iter().find(|s| s["id"] == id1).unwrap();
    assert_eq!(s1["autoReview"], false);
}

#[tokio::test]
async fn test_gpu_wol_ssh_relay_and_fallback_shutdown() {
    let calls: Arc<Mutex<Vec<(String, Vec<String>)>>> = Arc::new(Mutex::new(Vec::new()));
    let probes = Arc::new(AtomicUsize::new(0));
    let stopped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let calls_c = Arc::clone(&calls);
    let probes_c = Arc::clone(&probes);
    let stopped_ssh = Arc::clone(&stopped);
    let stopped_chk = Arc::clone(&stopped);

    let backend = Arc::new(FakePower {
        probe_fn: Box::new(move || {
            let n = probes_c.fetch_add(1, Ordering::AcqRel);
            if n == 0 {
                ("unreachable".into(), "停止中".into())
            } else {
                ("ready".into(), "推論可能".into())
            }
        }),
        wol_fn: Box::new(|| Err("local udp unavailable".into())),
        ssh_fn: Box::new(move |prog, args| {
            if args.last().map(|s| s == "sudo -n /sbin/poweroff").unwrap_or(false) {
                stopped_ssh.store(true, Ordering::Release);
            }
            calls_c.lock().push((prog.to_string(), args.to_vec()));
            Ok(())
        }),
        check_ssh_fn: Box::new(move |host, port| {
            assert_eq!(port, 22);
            !stopped_chk.load(Ordering::Acquire) && host == "100.102.35.51"
        }),
    });

    let gpu = GpuConfig {
        mac: "D8:43:AE:12:D1:4E".into(),
        broadcast: "192.168.10.255".into(),
        model: "test-model".into(),
        api_base: "http://127.0.0.1:18080/v1".into(),
        network: Some(remotellm::config::NetworkTarget {
            host: "192.168.10.20".into(),
            port: 22,
        }),
        fallback_network: Some(remotellm::config::NetworkTarget {
            host: "100.102.35.51".into(),
            port: 22,
        }),
        wol_ssh_targets: vec!["shinsuke@100.107.150.122".into()],
        shutdown_ssh_target: Some("shinsuke@192.168.10.20".into()),
        fallback_shutdown_ssh_target: Some("shinsuke@100.102.35.51".into()),
        deadline_ms: 2000,
        ..Default::default()
    };

    let app = Fixture::start(
        Role::Dev,
        None,
        Some(gpu),
        AppOptions {
            power_backend: Some(backend),
            fast_power_intervals: true,
            ..Default::default()
        },
    )
    .await;

    let (_, pc) = app.login("PC", DeviceScopes { manage: true, control: true, wake: true, projects: None }).await;
    assert_eq!(app.post("/api/power/start", &pc, cmd(json!({ "confirm": true })), &[]).await.0, 202);
    eventually("power start uses wol ssh relay to reach ready", || async {
        app.get("/api/home", &pc, &[]).await.1["power"]["phase"] == "ready"
    })
    .await;

    assert_eq!(app.post("/api/power/stop", &pc, cmd(json!({ "confirm": true })), &[]).await.0, 202);
    eventually("power stop waits after fallback shutdown", || async {
        let p = &app.get("/api/home", &pc, &[]).await.1["power"];
        p["phase"] == "timeout" || p["phase"] == "unreachable"
    })
    .await;

    let recorded = calls.lock().clone();
    assert!(
        recorded.iter().any(|(prog, args)| prog == "ssh"
            && args.iter().any(|a| a == "shinsuke@100.107.150.122")
            && args.last().map(|s| s.contains("D843AE12D14E 192.168.10.255")).unwrap_or(false)),
        "expected WoL via DS223j SSH, got {recorded:?}"
    );
    assert!(
        recorded.iter().any(|(prog, args)| prog == "ssh"
            && args.iter().any(|a| a == "shinsuke@100.102.35.51")
            && args.last().map(|s| s == "sudo -n /sbin/poweroff").unwrap_or(false)),
        "expected fallback shutdown SSH target, got {recorded:?}"
    );
}
