use remotellm::auth::{is_valid_token, is_valid_uuid, launch_signature, matching_signature, random_token};
use remotellm::config::{load_config, Config, Role};
use remotellm::pi::{check_lease, keep_wsl_alive, verify_pi};
use remotellm::projects::{register_project, remove_project, safe_directory, tree_root};
use remotellm::server::{create_router, AppState};
use remotellm::store::{DeviceScopes, Store};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::net::SocketAddr;
use std::path::Path;
use std::process::{Command, ExitCode, Stdio};
use std::sync::Arc;
use std::time::Duration;

fn usage() {
    println!(
        "remotellm [--config config.local.json] <command>
  launch | serve | stop | status | doctor
  project-add <フォルダ> [名前] | projects | project-remove <ID> --confirmed
  device-issue <名前> <admin|control|read|wake> [プロジェクトID ... | '*']
  devices | device-revoke <ID> --confirmed
  recover <セッションID> --confirmed
  audit"
    );
}

fn is_pid_alive(pid: u32) -> bool {
    if pid < 2 {
        return false;
    }
    #[cfg(unix)]
    unsafe {
        let rc = libc::kill(pid as libc::pid_t, 0);
        if rc == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
    #[cfg(windows)]
    {
        Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()))
            .unwrap_or(false)
    }
}

struct InstanceLock {
    _conn: Connection,
    control_file: std::path::PathBuf,
    pid_file: std::path::PathBuf,
}

impl InstanceLock {
    fn acquire(data: &Path, control_file: &Path, pid_file: &Path) -> Result<Self, String> {
        fs::create_dir_all(data).map_err(|e| e.to_string())?;
        let conn = Connection::open(data.join("manager-lock.sqlite"))
            .map_err(|e| format!("ロックファイルを開けません: {e}"))?;
        conn.execute_batch("BEGIN EXCLUSIVE").map_err(|e| {
            if let rusqlite::Error::SqliteFailure(err, _) = &e {
                if err.extended_code == 5 || err.code == rusqlite::ErrorCode::DatabaseBusy {
                    return "同じデータディレクトリで実行管理が起動済みです。".to_string();
                }
            }
            format!("起動ロックを取得できません: {e}")
        })?;
        fs::write(pid_file, std::process::id().to_string()).map_err(|e| e.to_string())?;
        Ok(Self {
            _conn: conn,
            control_file: control_file.to_path_buf(),
            pid_file: pid_file.to_path_buf(),
        })
    }
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.control_file);
        let _ = fs::remove_file(&self.pid_file);
    }
}

async fn request_launch_url(config: &Config) -> Option<String> {
    let control_file = config.data.join("manager-control");
    let secret = fs::read_to_string(control_file).ok()?.trim().to_string();
    if !is_valid_token(&secret) {
        return None;
    }
    let nonce = random_token();
    let sig = launch_signature(&secret, &["request", &nonce]);
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(800))
        .build()
        .ok()?;
    let resp = client
        .post(format!("{}/internal/launch", config.local_origin))
        .header("Origin", &config.local_origin)
        .header("X-RemoteLLM-Launch", &sig)
        .json(&json!({ "nonce": nonce }))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body: Value = resp.json().await.ok()?;
    let code = body.get("code")?.as_str()?;
    let resp_sig = body.get("signature")?.as_str();
    let expected = launch_signature(&secret, &["response", &nonce, code]);
    if !is_valid_token(code) || !matching_signature(resp_sig, &expected) {
        return None;
    }
    Some(format!("{}/#launcher={code}", config.local_origin))
}

fn open_browser(url: &str) {
    #[cfg(windows)]
    {
        use std::path::PathBuf;
        let local_app = env::var("LOCALAPPDATA").unwrap_or_default();
        let candidates = [
            env::var("ProgramFiles").ok().map(|r| PathBuf::from(r).join(r"Microsoft\Edge\Application\msedge.exe")),
            env::var("ProgramFiles(x86)").ok().map(|r| PathBuf::from(r).join(r"Microsoft\Edge\Application\msedge.exe")),
            env::var("ProgramFiles").ok().map(|r| PathBuf::from(r).join(r"Google\Chrome\Application\chrome.exe")),
            env::var("ProgramFiles(x86)").ok().map(|r| PathBuf::from(r).join(r"Google\Chrome\Application\chrome.exe")),
        ];
        if let Some(browser) = candidates.into_iter().flatten().find(|p| p.exists()) {
            let profile = PathBuf::from(&local_app).join("RemoteLLM").join("browser");
            let _ = fs::create_dir_all(&profile);
            if Command::new(browser)
                .arg(format!("--app={url}"))
                .arg(format!("--user-data-dir={}", profile.display()))
                .arg("--no-first-run")
                .arg("--no-default-browser-check")
                .spawn()
                .is_ok()
            {
                return;
            }
        }
        let _ = Command::new("cmd").args(["/C", "start", "", url]).spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

async fn run_cli() -> Result<(), String> {
    let mut args: Vec<String> = env::args().skip(1).collect();
    let config_path = if let Some(pos) = args.iter().position(|a| a == "--config") {
        args.remove(pos);
        if pos < args.len() {
            args.remove(pos)
        } else {
            return Err("--config にパスを指定してください。".into());
        }
    } else {
        env::var("REMOTELLM_CONFIG").unwrap_or_else(|_| "config.local.json".into())
    };

    let cmd = args.first().map(|s| s.as_str()).unwrap_or("launch");
    let rest = if args.is_empty() { &[][..] } else { &args[1..] };

    if cmd == "help" || cmd == "--help" || cmd == "-h" {
        usage();
        return Ok(());
    }

    if cmd == "launch" && !Path::new(&config_path).exists() && env::var_os("REMOTELLM_CONFIG").is_none() {
        let example = Path::new("config.windows.example.json");
        if example.exists() {
            let _ = fs::copy(example, &config_path);
        }
    }

    let config = load_config(&config_path)?;
    let store = Arc::new(Store::open(&config.data)?);
    let control_file = config.data.join("manager-control");
    let pid_file = config.data.join("manager.pid");

    match cmd {
        "launch" => {
            if config.role != Role::Dev {
                return Err("このランチャーは開発画面を起動します。".into());
            }
            if let Some(url) = request_launch_url(&config).await {
                open_browser(&url);
                return Ok(());
            }
            let exe = env::current_exe().map_err(|e| e.to_string())?;
            let _ = fs::create_dir_all(&config.data);
            let log_file = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(config.data.join("launcher.log"))
                .map_err(|e| e.to_string())?;
            let log_err = log_file.try_clone().map_err(|e| e.to_string())?;
            Command::new(exe)
                .args(["--config", &config_path, "serve"])
                .stdin(Stdio::null())
                .stdout(Stdio::from(log_file))
                .stderr(Stdio::from(log_err))
                .spawn()
                .map_err(|e| format!("起動に失敗しました: {e}"))?;

            let deadline = tokio::time::Instant::now() + Duration::from_secs(23);
            while tokio::time::Instant::now() < deadline {
                if let Some(url) = request_launch_url(&config).await {
                    open_browser(&url);
                    return Ok(());
                }
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
            Err("実行管理の起動を確認できませんでした。".into())
        }
        "serve" => {
            let _lock = InstanceLock::acquire(&config.data, &control_file, &pid_file)?;
            if config.role == Role::Dev {
                if let Some(ref pi) = config.pi {
                    verify_pi(pi).await?;
                }
            }
            let wsl_guard = if config.role == Role::Dev {
                config.pi.as_ref().and_then(keep_wsl_alive)
            } else {
                None
            };
            let stop_secret = random_token();
            let state = AppState::new(config.clone(), store, Some(stop_secret.clone()));
            let router = create_router(Arc::clone(&state));
            let bind_ip = if config.lan_access {
                [0, 0, 0, 0]
            } else {
                [127, 0, 0, 1]
            };
            let addr: SocketAddr = (bind_ip, config.port).into();
            let listener = tokio::net::TcpListener::bind(addr)
                .await
                .map_err(|e| format!("ポート {} を待受できません: {e}", config.port))?;
            fs::write(&control_file, &stop_secret).map_err(|e| e.to_string())?;
            println!("RemoteLLM {}: {}", config.role.as_str(), config.local_origin);
            if config.lan_access {
                if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
                    if sock.connect("192.168.0.1:80").is_ok() {
                        if let Ok(SocketAddr::V4(local)) = sock.local_addr() {
                            if local.ip().is_private() {
                                println!("  LAN: http://{}:{}", local.ip(), config.port);
                            }
                        }
                    }
                }
                if let Ok(host) = hostname::get() {
                    if let Ok(name) = host.into_string() {
                        let label = name.split('.').next().unwrap_or("");
                        if !label.is_empty()
                            && label.len() <= 63
                            && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                            && !label.starts_with('-')
                            && !label.ends_with('-')
                        {
                            println!("  LAN: http://{label}.local:{}", config.port);
                        }
                    }
                }
            }

            let stop_notify = Arc::clone(&state.stop_notify);
            let runtime_shutdown = state.runtime.clone();
            axum::serve(listener, router)
                .with_graceful_shutdown(async move {
                    tokio::select! {
                        _ = tokio::signal::ctrl_c() => {}
                        _ = stop_notify.notified() => {}
                    }
                    if let Some(ref h) = wsl_guard {
                        h.abort();
                    }
                    if let Some(rt) = runtime_shutdown {
                        rt.shutdown();
                        let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
                        while rt.active_run_count() > 0 && tokio::time::Instant::now() < deadline {
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                    }
                })
                .await
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        "status" => {
            let pid = fs::read_to_string(&pid_file)
                .ok()
                .and_then(|s| s.trim().parse::<u32>().ok())
                .unwrap_or(0);
            if is_pid_alive(pid) {
                println!("実行管理のプロセスが稼働中（PID {pid}）");
            } else {
                println!("実行管理は停止しています。");
            }
            Ok(())
        }
        "stop" => {
            let secret = fs::read_to_string(&control_file)
                .map_err(|_| "実行管理の停止鍵が見つかりません。".to_string())?
                .trim()
                .to_string();
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(4))
                .build()
                .map_err(|e| e.to_string())?;
            let resp = client
                .post(format!("{}/internal/stop", config.local_origin))
                .header("Origin", &config.local_origin)
                .bearer_auth(&secret)
                .send()
                .await
                .map_err(|e| format!("停止要求に失敗しました: {e}"))?;
            if resp.status().as_u16() != 202 {
                return Err("停止要求を受理できませんでした。".into());
            }
            println!("実行管理の停止要求を受け付けました。status で終了を確認できます。");
            Ok(())
        }
        "doctor" => {
            if config.role == Role::Dev {
                let pi = config.pi.as_ref().unwrap();
                verify_pi(pi).await?;
                println!("Pi {} ({}) OK", pi.version, pi.mode);
            } else {
                let key_file = config.gpu.as_ref().and_then(|g| g.key_file.as_deref()).unwrap_or("");
                if !Path::new(key_file).exists() {
                    return Err("推論 API の資格情報ファイルが見つかりません。".into());
                }
                println!("GPU 中継の設定を読み取りました。");
            }
            Ok(())
        }
        "project-add" if config.role == Role::Dev => {
            let raw = rest.first().ok_or("フォルダを指定してください。")?;
            let path = safe_directory(raw).map_err(|e| e.message)?;
            let root = tree_root(&path).await.map_err(|e| e.message)?.unwrap_or_else(|| path.clone());
            let name = rest.get(1).map(|s| s.as_str()).unwrap_or("");
            let id = register_project(&store, &path, &root, name).map_err(|e| e.message)?;
            store.audit("local", "project.add", Some(&id), None, "accepted");
            println!("{id}");
            Ok(())
        }
        "projects" if config.role == Role::Dev => {
            store.with_conn(|conn| {
                let mut stmt = conn
                    .prepare_cached("SELECT id,name,path,removed FROM projects ORDER BY name")
                    .unwrap();
                let rows = stmt
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                        ))
                    })
                    .unwrap();
                for row in rows.flatten() {
                    println!("{}\t{}\t{}\tremoved={}", row.0, row.1, row.2, row.3);
                }
            });
            Ok(())
        }
        "project-remove" if config.role == Role::Dev && rest.get(1).map(|s| s.as_str()) == Some("--confirmed") => {
            remove_project(&store, &rest[0]).map_err(|e| e.message)?;
            store.audit("local", "project.remove", Some(&rest[0]), None, "accepted");
            Ok(())
        }
        "device-issue" => {
            let name = rest.first().map(|s| s.as_str()).unwrap_or("");
            let role = rest.get(1).map(|s| s.as_str()).unwrap_or("");
            if name.trim().is_empty() || name.len() > 80 {
                return Err("端末名を指定してください。".into());
            }
            let scopes = if config.role == Role::Wake && role == "wake" {
                DeviceScopes { manage: false, control: false, wake: true, projects: None }
            } else if config.role == Role::Dev && role == "admin" {
                DeviceScopes { manage: true, control: true, wake: false, projects: Some(json!("*")) }
            } else if config.role == Role::Dev && matches!(role, "control" | "read") && rest.len() >= 3 {
                let projs = &rest[2..];
                let proj_val = if projs.join(" ") == "*" {
                    json!("*")
                } else {
                    json!(projs)
                };
                DeviceScopes {
                    manage: false,
                    control: role == "control",
                    wake: false,
                    projects: Some(proj_val),
                }
            } else {
                return Err("このプロファイルで利用できる端末権限と登録プロジェクトを指定してください。".into());
            };
            let (id, code) = store.issue_device(name, &scopes);
            println!("端末 ID {id}\n登録コード（10分間、1回のみ） {code}");
            Ok(())
        }
        "devices" => {
            store.with_conn(|conn| {
                let mut stmt = conn
                    .prepare_cached("SELECT id,name,scopes,revoked FROM devices ORDER BY name")
                    .unwrap();
                let rows = stmt
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                        ))
                    })
                    .unwrap();
                for row in rows.flatten() {
                    println!("{}\t{}\trevoked={}\t{}", row.0, row.1, row.3, row.2);
                }
            });
            Ok(())
        }
        "device-revoke" if rest.get(1).map(|s| s.as_str()) == Some("--confirmed") => {
            if store.revoke_device(&rest[0]) == 0 {
                return Err("有効な端末が見つかりません。".into());
            }
            store.audit("local", "device.revoke", Some(&rest[0]), None, "accepted");
            Ok(())
        }
        "recover" if config.role == Role::Dev && rest.first().map(|s| is_valid_uuid(s)).unwrap_or(false) && rest.get(1).map(|s| s.as_str()) == Some("--confirmed") => {
            if let Some(ref pi) = config.pi {
                check_lease(pi, &config.data, &rest[0])
                    .await
                    .map_err(|_| "WSL の実行リースが残っているか、確認できません。".to_string())?;
            }
            let updated = store.with_conn(|conn| {
                conn.prepare_cached("UPDATE sessions SET unresolved=0 WHERE id=? AND state IN ('complete','failed','stopped','interrupted') AND unresolved=1")
                    .unwrap()
                    .execute(params![&rest[0]])
                    .unwrap_or(0)
            });
            if updated == 0 {
                return Err("残存処理の確認が必要なセッションが見つかりません。".into());
            }
            store.append_event(&rest[0], "notice", &json!({ "text": "ローカル管理者が残存処理を確認し、作業ディレクトリのロックを解除しました。" }));
            store.audit("local", "session.recover", Some(&rest[0]), None, "accepted");
            Ok(())
        }
        "audit" => {
            store.with_conn(|conn| {
                let mut stmt = conn
                    .prepare_cached("SELECT seq,time,device,action,target,outcome FROM audit ORDER BY seq DESC LIMIT 100")
                    .unwrap();
                let rows = stmt
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, Option<String>>(4)?,
                            r.get::<_, String>(5)?,
                        ))
                    })
                    .unwrap();
                for row in rows.flatten() {
                    println!(
                        "{}\t{}\t{}\t{}\t{}\t{}",
                        row.0,
                        row.1,
                        row.2,
                        row.3,
                        row.4.as_deref().unwrap_or("-"),
                        row.5
                    );
                }
            });
            Ok(())
        }
        _ => {
            usage();
            Err("コマンドまたは確認オプションを確認してください。".into())
        }
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    match run_cli().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("{msg}");
            ExitCode::FAILURE
        }
    }
}
