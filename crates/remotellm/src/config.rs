use serde::{Deserialize, Serialize};
use std::fs;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use url::Url;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Dev,
    Wake,
}

impl Role {
    pub fn as_str(&self) -> &'static str {
        match self {
            Role::Dev => "dev",
            Role::Wake => "wake",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiConfig {
    pub mode: String,
    pub executable: String,
    #[serde(default)]
    pub distribution: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    pub provider: String,
    pub model: String,
    pub base_url: String,
    #[serde(default = "default_pi_version")]
    pub version: String,
    #[serde(default)]
    pub extension: Option<String>,
}

fn default_pi_version() -> String {
    "1.7.0".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetworkTarget {
    pub host: String,
    pub port: u16,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuConfig {
    #[serde(default)]
    pub mac: String,
    #[serde(default)]
    pub broadcast: String,
    pub model: String,
    #[serde(default)]
    pub api_base: String,
    #[serde(default)]
    pub health_url: Option<String>,
    #[serde(default)]
    pub key_file: Option<String>,
    #[serde(default)]
    pub agent_url: Option<String>,
    #[serde(default)]
    pub agent_token_file: Option<String>,
    #[serde(default)]
    pub network: Option<NetworkTarget>,
    #[serde(default)]
    pub fallback_network: Option<NetworkTarget>,
    #[serde(default)]
    pub wol_ssh_targets: Vec<String>,
    #[serde(default)]
    pub shutdown_ssh_target: Option<String>,
    #[serde(default)]
    pub fallback_shutdown_ssh_target: Option<String>,
    #[serde(default = "default_deadline_ms")]
    pub deadline_ms: u64,
}

fn default_deadline_ms() -> u64 {
    300_000
}

#[derive(Debug, Clone)]
pub struct Config {
    pub role: Role,
    pub port: u16,
    pub data: PathBuf,
    pub local_origin: String,
    pub public_origin: Option<String>,
    pub wake_origin: Option<String>,
    pub dev_origin: Option<String>,
    pub push_subject: String,
    pub max_concurrent: usize,
    pub lan_access: bool,
    pub remote_project_root: Option<PathBuf>,
    pub pi: Option<PiConfig>,
    pub gpu: Option<GpuConfig>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawConfig {
    role: Option<String>,
    port: Option<u16>,
    data_dir: Option<String>,
    public_origin: Option<String>,
    wake_origin: Option<String>,
    dev_origin: Option<String>,
    push_subject: Option<String>,
    max_concurrent: Option<usize>,
    #[serde(default)]
    lan_access: bool,
    remote_project_root: Option<String>,
    pi: Option<PiConfig>,
    gpu: Option<GpuConfig>,
}

fn validate_url(value: &str, allowed_schemes: &[&str]) -> Result<Url, String> {
    let parsed = Url::parse(value).map_err(|_| "URL の形式が無効です。".to_string())?;
    if !allowed_schemes.contains(&parsed.scheme())
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("URL の形式が無効です。".to_string());
    }
    Ok(parsed)
}

fn validate_origin(value: &str) -> Result<String, String> {
    let parsed = validate_url(value, &["https"])?;
    if parsed.path() != "/" {
        return Err("オリジンにパスを指定できません。".to_string());
    }
    Ok(parsed.origin().ascii_serialization())
}

fn parse_gpu(mut gpu: GpuConfig, require_wake_fields: bool) -> Result<GpuConfig, String> {
    let mac_ok = gpu.mac.split(':').count() == 6
        && gpu
            .mac
            .split(':')
            .all(|p| p.len() == 2 && p.bytes().all(|b| b.is_ascii_hexdigit()));
    let bcast_ok = gpu.broadcast.parse::<Ipv4Addr>().is_ok();
    if !mac_ok
        || !bcast_ok
        || gpu.model.is_empty()
        || gpu.api_base.is_empty()
        || (require_wake_fields && (gpu.health_url.is_none() || gpu.key_file.is_none()))
    {
        return Err("固定 GPU 設定が不足しています。".to_string());
    }
    let api = validate_url(&gpu.api_base, &["http", "https"])?;
    gpu.api_base = api.as_str().trim_end_matches('/').to_string();
    if let Some(ref h) = gpu.health_url {
        gpu.health_url = Some(validate_url(h, &["http", "https"])?.to_string());
    }
    if let Some(ref a) = gpu.agent_url {
        gpu.agent_url = Some(
            validate_url(a, &["http", "https"])?
                .as_str()
                .trim_end_matches('/')
                .to_string(),
        );
    }
    if !(1000..=900_000).contains(&gpu.deadline_ms) {
        return Err("GPU 起動の待機時間が無効です。".to_string());
    }
fn is_valid_ssh_target(ssh: &str) -> bool {
    ssh.split_once('@')
        .map(|(user, host)| {
            let ub = user.as_bytes();
            let hb = host.as_bytes();
            !ub.is_empty()
                && (ub[0].is_ascii_alphabetic() || ub[0] == b'_')
                && ub.iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
                && !hb.is_empty()
                && hb[0].is_ascii_alphanumeric()
                && hb[hb.len() - 1].is_ascii_alphanumeric()
                && hb.iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
        })
        .unwrap_or(false)
}

    if let Some(ref ssh) = gpu.shutdown_ssh_target {
        if !is_valid_ssh_target(ssh) {
            return Err("GPU の電源停止用 SSH 接続先は user@hostname 形式で指定してください。".to_string());
        }
    }
    if let Some(ref ssh) = gpu.fallback_shutdown_ssh_target {
        if !is_valid_ssh_target(ssh) {
            return Err("GPU の代替電源停止用 SSH 接続先は user@hostname 形式で指定してください。".to_string());
        }
    }
    for ssh in &gpu.wol_ssh_targets {
        if !is_valid_ssh_target(ssh) {
            return Err("WoL 中継用 SSH 接続先は user@hostname 形式で指定してください。".to_string());
        }
    }
    Ok(gpu)
}

pub fn load_config(path: impl AsRef<Path>) -> Result<Config, String> {
    let raw_text = fs::read_to_string(path.as_ref())
        .map_err(|e| format!("設定ファイルを読み込めません: {e}"))?;
    let clean = raw_text.strip_prefix('\u{feff}').unwrap_or(&raw_text);
    let raw: RawConfig =
        serde_json::from_str(clean).map_err(|e| format!("設定 JSON が無効です: {e}"))?;

    let role = match raw.role.as_deref().unwrap_or("dev") {
        "dev" => Role::Dev,
        "wake" => Role::Wake,
        _ => return Err("role が無効です。".to_string()),
    };
    let port = raw.port.unwrap_or(match role {
        Role::Dev => 43120,
        Role::Wake => 43121,
    });
    if port < 1024 {
        return Err("port が無効です。".to_string());
    }

    let base_data = if let Some(dir) = raw.data_dir {
        PathBuf::from(dir)
    } else {
        let root = std::env::var("LOCALAPPDATA")
            .or_else(|_| std::env::var("HOME"))
            .unwrap_or_else(|_| ".".to_string());
        PathBuf::from(root).join("RemoteLLM").join(role.as_str())
    };
    let data = if base_data.is_absolute() {
        base_data
    } else {
        std::env::current_dir().unwrap_or_default().join(base_data)
    };

    let max_concurrent = raw.max_concurrent.unwrap_or(2);
    if !(1..=8).contains(&max_concurrent) {
        return Err("maxConcurrent は 1〜8 です。".to_string());
    }

    let mut config = Config {
        role: role.clone(),
        port,
        data,
        local_origin: format!("http://127.0.0.1:{port}"),
        public_origin: raw.public_origin.as_deref().map(validate_origin).transpose()?,
        wake_origin: raw.wake_origin.as_deref().map(validate_origin).transpose()?,
        dev_origin: raw.dev_origin.as_deref().map(validate_origin).transpose()?,
        push_subject: raw
            .push_subject
            .unwrap_or_else(|| "https://remote-llm.invalid".to_string()),
        max_concurrent,
        lan_access: raw.lan_access,
        remote_project_root: None,
        pi: None,
        gpu: None,
    };

    if role == Role::Dev {
        if let Some(root) = raw.remote_project_root {
            let p = PathBuf::from(&root);
            if !p.is_absolute() {
                return Err("remoteProjectRoot には既存の親フォルダの絶対パスを指定してください。".to_string());
            }
            config.remote_project_root = Some(p);
        }
        let mut pi = raw
            .pi
            .ok_or_else(|| "Pi の実行モード、実行ファイル、プロバイダー、モデルを指定してください。".to_string())?;
        if (pi.mode != "native" && pi.mode != "wsl")
            || pi.executable.is_empty()
            || pi.provider.is_empty()
            || pi.model.is_empty()
            || (pi.mode == "wsl" && !pi.executable.starts_with('/'))
        {
            return Err("Pi の実行モード、実行ファイル、プロバイダー、モデルを指定してください。".to_string());
        }
        pi.base_url = validate_url(&pi.base_url, &["http", "https"])?.to_string();
        config.pi = Some(pi);
        if let Some(gpu) = raw.gpu {
            config.gpu = Some(parse_gpu(gpu, false)?);
        }
    } else {
        let gpu = raw
            .gpu
            .ok_or_else(|| "固定 GPU 設定が不足しています。".to_string())?;
        config.gpu = Some(parse_gpu(gpu, true)?);
    }

    Ok(config)
}
