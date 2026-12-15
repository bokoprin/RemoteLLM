use crate::error::Problem;
use axum::http::HeaderMap;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

pub const COOKIE_NAME: &str = "remotellm_device";

pub fn sha256_hex(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

pub fn random_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn is_valid_token(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_uuid(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok()
}

pub fn launch_signature(secret: &str, parts: &[&str]) -> String {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key");
    for (i, part) in parts.iter().enumerate() {
        if i > 0 {
            mac.update(b"\n");
        }
        mac.update(part.as_bytes());
    }
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

pub fn matching_signature(actual: Option<&str>, expected: &str) -> bool {
    let Some(actual) = actual else { return false };
    if !is_valid_token(actual) || !is_valid_token(expected) {
        return false;
    }
    actual.as_bytes().ct_eq(expected.as_bytes()).into()
}

pub fn constant_time_bearer(header: Option<&str>, secret: &str) -> bool {
    let actual_hash = Sha256::digest(header.unwrap_or("").as_bytes());
    let expected_hash = Sha256::digest(format!("Bearer {secret}").as_bytes());
    (&actual_hash[..]).ct_eq(&expected_hash[..]).into()
}

pub fn parse_credential(headers: &HeaderMap) -> Option<String> {
    let cookie = headers.get("cookie")?.to_str().ok()?;
    let prefix = format!("{COOKIE_NAME}=");
    for part in cookie.split(';') {
        let trimmed = part.trim();
        if let Some(val) = trimmed.strip_prefix(&prefix) {
            return Some(val.to_string());
        }
    }
    None
}

pub fn clean_text(value: Option<&str>, limit: usize) -> Result<String, Problem> {
    let Some(v) = value else {
        return Err(Problem::bad_request("入力文字数または内容が無効です。"));
    };
    // Browser input limits and the JavaScript API count UTF-16 code units.
    if v.encode_utf16().count() > limit || v.contains('\0') {
        return Err(Problem::bad_request("入力文字数または内容が無効です。"));
    }
    let trimmed = v.trim();
    if trimmed.is_empty() {
        return Err(Problem::bad_request("入力文字数または内容が無効です。"));
    }
    Ok(trimmed.to_string())
}

pub struct RateLimiter {
    max: u32,
    window: Duration,
    state: Mutex<(Instant, u32)>,
}

impl RateLimiter {
    pub fn new(max: u32, window: Duration) -> Self {
        Self {
            max,
            window,
            state: Mutex::new((Instant::now(), 0)),
        }
    }

    pub fn allow(&self) -> bool {
        let mut guard = self.state.lock();
        let now = Instant::now();
        if now.duration_since(guard.0) > self.window {
            *guard = (now, 0);
        }
        guard.1 += 1;
        guard.1 <= self.max
    }
}
