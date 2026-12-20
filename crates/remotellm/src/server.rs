use crate::auth::{parse_credential, RateLimiter};
use crate::config::{Config, Role};
use crate::error::Problem;
use crate::pi::{
    list_models, parse_models_json, read_models_json, write_models_json, DefaultPiLauncher,
    ModelInfo, PiLauncher,
};
use crate::power::{DefaultPowerBackend, Power, PowerBackend};
use crate::push::Push;
use crate::routes;
use crate::runtime::Runtime;
use crate::static_assets::serve_static;
use crate::store::{Device, Store};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{header, HeaderMap, Method, Request, StatusCode, Uri};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;
use url::Url;

fn is_allowed_lan_host(host: &str, expected_port: u16) -> bool {
    let Some((hostname, port_str)) = host.rsplit_once(':') else {
        return false;
    };
    if port_str.parse::<u16>().ok() != Some(expected_port) {
        return false;
    }
    if let Ok(ip) = hostname.parse::<Ipv4Addr>() {
        return ip.is_private();
    }
    let Some(label) = hostname.strip_suffix(".local") else {
        return false;
    };
    !label.is_empty()
        && label.len() <= 63
        && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !label.starts_with('-')
        && !label.ends_with('-')
}

pub struct AppOptions {
    pub stop_secret: Option<String>,
    pub launcher: Option<Arc<dyn PiLauncher>>,
    pub power_backend: Option<Arc<dyn PowerBackend>>,
    pub fast_power_intervals: bool,
}

impl Default for AppOptions {
    fn default() -> Self {
        Self {
            stop_secret: None,
            launcher: None,
            power_backend: None,
            fast_power_intervals: false,
        }
    }
}

pub struct AppState {
    pub config: Config,
    pub store: Arc<Store>,
    pub runtime: Option<Arc<Runtime>>,
    pub power: Option<Arc<Power>>,
    pub push: Option<Arc<Push>>,
    pub models: Arc<Mutex<Vec<ModelInfo>>>,
    models_loaded: tokio::sync::Mutex<bool>,
    expected_hosts: HashMap<String, String>,
    pub pair_limiter: RateLimiter,
    pub polls: AtomicUsize,
    pub reviews: Mutex<HashSet<String>>,
    pub host_name: String,
    pub stop_secret: Option<String>,
    pub stop_notify: Arc<Notify>,
}

impl AppState {
    pub fn new(config: Config, store: Arc<Store>, stop_secret: Option<String>) -> Arc<Self> {
        Self::with_options(
            config,
            store,
            AppOptions {
                stop_secret,
                ..Default::default()
            },
        )
    }

    pub fn with_options(config: Config, store: Arc<Store>, options: AppOptions) -> Arc<Self> {
        let wake = config.role == Role::Wake;
        let models = Arc::new(Mutex::new(Vec::new()));
        let push = if wake {
            None
        } else {
            Some(Arc::new(Push::new(
                Arc::clone(&store),
                config.push_subject.clone(),
            )))
        };
        let launcher = options
            .launcher
            .unwrap_or_else(|| Arc::new(DefaultPiLauncher));
        let runtime = if wake {
            None
        } else {
            Some(Runtime::with_launcher(
                Arc::clone(&store),
                config.clone(),
                Arc::clone(&models),
                launcher,
                push.clone(),
            ))
        };
        let power_backend = options
            .power_backend
            .unwrap_or_else(|| Arc::new(DefaultPowerBackend::new()));
        let power = config.gpu.clone().map(|g| {
            if options.fast_power_intervals {
                Power::with_fast_intervals(Arc::clone(&store), g, power_backend)
            } else {
                Power::with_backend(Arc::clone(&store), g, power_backend)
            }
        });

        let mut expected_hosts = HashMap::new();
        for origin in [Some(&config.local_origin), config.public_origin.as_ref()]
            .into_iter()
            .flatten()
        {
            if let Ok(parsed) = Url::parse(origin) {
                if let Some(host) = parsed.host_str() {
                    let key = match parsed.port() {
                        Some(p) => format!("{host}:{p}"),
                        None => host.to_string(),
                    };
                    expected_hosts.insert(key, origin.clone());
                }
            }
        }

        let host_name = hostname::get()
            .ok()
            .and_then(|s| s.into_string().ok())
            .unwrap_or_else(|| "localhost".into());

        Arc::new(Self {
            config,
            store,
            runtime,
            power,
            push,
            models,
            models_loaded: tokio::sync::Mutex::new(false),
            expected_hosts,
            pair_limiter: RateLimiter::new(20, Duration::from_secs(60)),
            polls: AtomicUsize::new(0),
            reviews: Mutex::new(HashSet::new()),
            host_name,
            stop_secret: options.stop_secret,
            stop_notify: Arc::new(Notify::new()),
        })
    }

    pub async fn get_models(&self) -> Vec<ModelInfo> {
        if self.config.role == Role::Wake {
            return Vec::new();
        }
        let mut loaded = self.models_loaded.lock().await;
        if !*loaded {
            if let Some(ref pi) = self.config.pi {
                let list = list_models(pi).await;
                *self.models.lock() = list;
            }
            *loaded = true;
        }
        self.models.lock().clone()
    }

    pub async fn mutate_models<F>(&self, f: F) -> Result<Vec<ModelInfo>, Problem>
    where
        F: FnOnce(&mut serde_json::Value) -> Result<(), String>,
    {
        let pi = self
            .config
            .pi
            .as_ref()
            .ok_or_else(|| Problem::not_found("Pi 設定がありません。"))?;
        let mut loaded = self.models_loaded.lock().await;
        let raw = read_models_json(pi)
            .await
            .map_err(|e| Problem::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
        let mut doc = if raw.trim().is_empty() {
            serde_json::json!({ "providers": {} })
        } else {
            serde_json::from_str::<serde_json::Value>(&raw).map_err(|_| {
                Problem::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "既存の models.json の解析に失敗しました。",
                )
            })?
        };
        f(&mut doc).map_err(Problem::bad_request)?;
        let serialized = serde_json::to_string_pretty(&doc).map_err(|_| {
            Problem::new(StatusCode::INTERNAL_SERVER_ERROR, "JSON 生成に失敗しました。")
        })?;
        write_models_json(pi, &(serialized.clone() + "\n"))
            .await
            .map_err(|e| Problem::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
        let list = parse_models_json(&serialized, pi);
        *self.models.lock() = list.clone();
        *loaded = true;
        self.store.bump_version();
        Ok(list)
    }

    pub fn creation_root(&self, device: &Device) -> Option<PathBuf> {
        if device.scopes.control && device.scopes.has_all_projects() {
            self.config.remote_project_root.clone()
        } else {
            None
        }
    }

    pub fn validate_request(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
    ) -> Result<(String, bool), Problem> {
        let host = headers
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let (origin, is_lan) = match self.expected_hosts.get(host).cloned() {
            Some(o) => (o, false),
            None if self.config.lan_access && is_allowed_lan_host(host, self.config.port) => {
                (format!("http://{host}"), true)
            }
            None => return Err(Problem::forbidden("接続先が許可されていません。")),
        };
        let raw_uri = uri.to_string();
        if !raw_uri.starts_with('/') || raw_uri.starts_with("//") || raw_uri.contains('\\') {
            return Err(Problem::forbidden("接続先が許可されていません。"));
        }
        if headers.contains_key("tailscale-funnel-request") {
            return Err(Problem::forbidden(
                "許可された tailnet の HTTPS 経路から接続してください。",
            ));
        }
        if is_lan
            && (headers.contains_key("tailscale-user-login")
                || headers.contains_key("x-forwarded-host")
                || headers.contains_key("x-forwarded-proto")
                || headers.contains_key("x-forwarded-for")
                || headers.contains_key("forwarded"))
        {
            return Err(Problem::forbidden(
                "宅内 LAN からの直接接続のみ許可されています。",
            ));
        }
        if self.config.public_origin.as_deref() == Some(origin.as_str()) {
            let proto = headers.get("x-forwarded-proto").and_then(|v| v.to_str().ok());
            let fhost = headers.get("x-forwarded-host").and_then(|v| v.to_str().ok());
            if proto != Some("https") || fhost != Some(host) {
                return Err(Problem::forbidden(
                    "許可された tailnet の HTTPS 経路から接続してください。",
                ));
            }
        }
        if *method != Method::GET && *method != Method::POST {
            return Err(Problem::new(
                StatusCode::METHOD_NOT_ALLOWED,
                "HTTP メソッドに対応していません。",
            ));
        }
        if *method == Method::POST {
            let req_origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
            if req_origin != Some(origin.as_str()) {
                return Err(Problem::forbidden("同一オリジンから操作してください。"));
            }
        }
        let local = origin == self.config.local_origin
            && !headers.contains_key("tailscale-user-login")
            && !headers.contains_key("x-forwarded-host")
            && !headers.contains_key("x-forwarded-proto")
            && !headers.contains_key("x-forwarded-for")
            && !headers.contains_key("forwarded");
        Ok((origin, local))
    }

    pub fn require_auth(&self, headers: &HeaderMap) -> Result<(String, Device), Problem> {
        let key = parse_credential(headers)
            .ok_or_else(|| Problem::unauthorized("端末を登録してください。"))?;
        let device = self
            .store
            .authenticate(Some(&key))
            .ok_or_else(|| Problem::unauthorized("端末を登録してください。"))?;
        Ok((key, device))
    }
}

async fn fallback_handler(
    State(state): State<Arc<AppState>>,
    req: Request<Body>,
) -> Result<Response, Problem> {
    let (origin, _) = state.validate_request(req.method(), req.uri(), req.headers())?;
    if *req.method() == Method::GET {
        if let Some(mut res) = serve_static(req.uri().path(), req.headers()) {
            routes::add_hsts(&state, &origin, &mut res);
            return Ok(res);
        }
    }
    Err(Problem::not_found("操作が見つかりません。"))
}

pub fn create_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/internal/launch", post(routes::internal::internal_launch))
        .route("/internal/stop", post(routes::internal::internal_stop))
        .route("/api/pair", post(routes::auth::api_pair))
        .route("/api/signout", post(routes::auth::api_signout))
        .route("/api/home", get(routes::sessions::api_home))
        .route("/api/request/{id}", get(routes::auth::api_request_get))
        .route("/api/push", post(routes::auth::api_push_post))
        .route("/api/power/{action}", post(routes::power::api_power_post))
        .route("/api/project/folders", get(routes::projects::api_project_folders))
        .route("/api/project/{action}", post(routes::projects::api_project_action))
        .route("/api/project/{id}/{action}", get(routes::projects::api_project_files))
        .route("/api/presets", post(routes::sessions::api_presets_post))
        .route(
            "/api/models",
            get(routes::sessions::api_models_get).post(routes::sessions::api_models_post),
        )
        .route("/api/session", post(routes::sessions::api_session_create))
        .route(
            "/api/session/{id}/{action}",
            post(routes::sessions::api_session_post).layer(DefaultBodyLimit::max(12_000_000)),
        )
        .route("/api/session/{id}/history", get(routes::sessions::api_session_history))
        .route("/api/session/{id}/stream", get(routes::sessions::api_session_stream))
        .route("/api/session/{id}/review", get(routes::sessions::api_session_review))
        .fallback(fallback_handler)
        .layer(DefaultBodyLimit::max(256_000))
        .with_state(state)
}
