use crate::error::Problem;
use crate::store::{Device, DeviceScopes, SessionRow, Store};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::SecretKey;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

const PUSH_HOSTS: &[&str] = &[
    "fcm.googleapis.com",
    "updates.push.services.mozilla.com",
    "web.push.apple.com",
    "notify.windows.com",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VapidKeys {
    pub public_key: String,
    pub private_key: String,
}

fn generate_vapid_keys() -> VapidKeys {
    let secret = SecretKey::random(&mut rand::thread_rng());
    let public = secret.public_key().to_encoded_point(false);
    VapidKeys {
        public_key: URL_SAFE_NO_PAD.encode(public.as_bytes()),
        private_key: URL_SAFE_NO_PAD.encode(secret.to_bytes()),
    }
}

fn build_vapid_jwt(keys: &VapidKeys, audience: &str, subject: &str) -> Option<String> {
    let priv_bytes = URL_SAFE_NO_PAD.decode(&keys.private_key).ok()?;
    let signing_key = SigningKey::from_slice(&priv_bytes).ok()?;
    let exp = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() + 12 * 3600;
    let header_b64 = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = json!({ "aud": audience, "exp": exp, "sub": subject });
    let claims_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).ok()?);
    let signing_input = format!("{header_b64}.{claims_b64}");
    let sig: Signature = signing_key.sign(signing_input.as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(sig.to_bytes());
    Some(format!("{signing_input}.{sig_b64}"))
}

fn validate_subscription(sub: &Value) -> Result<Value, Problem> {
    let endpoint_str = sub
        .get("endpoint")
        .and_then(|v| v.as_str())
        .ok_or_else(|| Problem::bad_request("このプッシュ通知の購読情報には対応していません。"))?;
    let endpoint = Url::parse(endpoint_str)
        .map_err(|_| Problem::bad_request("このプッシュ通知の購読情報には対応していません。"))?;
    let host = endpoint.host_str().unwrap_or("");
    let host_ok = PUSH_HOSTS
        .iter()
        .any(|h| host == *h || host.ends_with(&format!(".{h}")));
    if endpoint.scheme() != "https"
        || endpoint.port().is_some()
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.fragment().is_some()
        || endpoint.as_str().len() > 2048
        || !host_ok
    {
        return Err(Problem::bad_request("このプッシュ通知の購読情報には対応していません。"));
    }
    let keys = sub
        .get("keys")
        .and_then(|v| v.as_object())
        .ok_or_else(|| Problem::bad_request("このプッシュ通知の購読情報には対応していません。"))?;
    let p256dh = keys.get("p256dh").and_then(|v| v.as_str()).unwrap_or("");
    let auth = keys.get("auth").and_then(|v| v.as_str()).unwrap_or("");
    let valid_b64 = |s: &str, len: usize| {
        s.len() == len
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    };
    if !valid_b64(p256dh, 87) || !valid_b64(auth, 22) {
        return Err(Problem::bad_request("このプッシュ通知の購読情報には対応していません。"));
    }
    Ok(json!({
        "endpoint": endpoint.as_str(),
        "keys": { "p256dh": p256dh, "auth": auth }
    }))
}

pub struct Push {
    store: Arc<Store>,
    subject: String,
    keys: VapidKeys,
    client: reqwest::Client,
}

impl Push {
    pub fn new(store: Arc<Store>, subject: String) -> Self {
        let keys: VapidKeys = store
            .setting("vapid")
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_else(|| {
                let fresh = generate_vapid_keys();
                store.save_setting("vapid", &serde_json::to_value(&fresh).unwrap());
                fresh
            });
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(8))
            .build()
            .unwrap_or_default();
        Self {
            store,
            subject,
            keys,
            client,
        }
    }

    pub fn status(&self, device: &Device) -> Value {
        let row: Option<(Option<String>, Option<String>)> = self.store.with_conn(|conn| {
            conn.prepare_cached("SELECT push,push_error FROM devices WHERE id=? AND revoked=0")
                .unwrap()
                .query_row(params![&device.id], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()
                .unwrap_or(None)
        });
        let (push, error) = row.unwrap_or((None, None));
        json!({
            "subscribed": push.is_some(),
            "error": error,
            "publicKey": self.keys.public_key,
        })
    }

    pub fn subscribe(&self, device: &Device, data: Option<&Value>) -> Result<Value, Problem> {
        let subscription = match data {
            Some(v) if !v.is_null() => Some(serde_json::to_string(&validate_subscription(v)?).unwrap()),
            _ => None,
        };
        self.store.with_conn(|conn| {
            let _ = conn
                .prepare_cached("UPDATE devices SET push=?,push_error=NULL WHERE id=? AND revoked=0")
                .unwrap()
                .execute(params![subscription, &device.id]);
        });
        self.store.bump_version();
        self.store.audit(
            &device.id,
            "push.subscription",
            None,
            None,
            if subscription.is_some() { "enabled" } else { "disabled" },
        );
        Ok(self.status(device))
    }

    pub async fn notify(&self, session: &SessionRow, _state: &str) {
        let rows: Vec<(String, String, String)> = self.store.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached("SELECT id,scopes,push FROM devices WHERE revoked=0 AND push IS NOT NULL")
                .unwrap();
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .unwrap()
                .flatten()
                .collect()
        });
        for (dev_id, scopes_raw, push_raw) in rows {
            let Ok(scopes) = serde_json::from_str::<DeviceScopes>(&scopes_raw) else {
                continue;
            };
            if session.kind != "chat" && !scopes.visible(&session.project) {
                continue;
            }
            let Ok(sub) = serde_json::from_str::<Value>(&push_raw) else {
                continue;
            };
            let Some(endpoint_str) = sub.get("endpoint").and_then(|v| v.as_str()) else {
                continue;
            };
            let Ok(endpoint) = Url::parse(endpoint_str) else {
                continue;
            };
            let audience = endpoint.origin().ascii_serialization();
            let Some(jwt) = build_vapid_jwt(&self.keys, &audience, &self.subject) else {
                continue;
            };
            let auth_header = format!("vapid t={jwt}, k={}", self.keys.public_key);
            match self
                .client
                .post(endpoint_str)
                .header("Authorization", auth_header)
                .header("TTL", "3600")
                .header("Content-Length", "0")
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => {
                    self.store.with_conn(|conn| {
                        let _ = conn
                            .prepare_cached("UPDATE devices SET push_error=NULL WHERE id=? AND push=?")
                            .unwrap()
                            .execute(params![&dev_id, &push_raw]);
                    });
                }
                Ok(resp) => {
                    let code = resp.status().as_u16();
                    let expired = code == 404 || code == 410;
                    let reason = if expired {
                        "購読の期限が切れました。".to_string()
                    } else {
                        format!("通知を送信できませんでした（{code}）。")
                    };
                    let next_push = if expired { None } else { Some(push_raw.as_str()) };
                    self.store.with_conn(|conn| {
                        let _ = conn
                            .prepare_cached("UPDATE devices SET push_error=?,push=? WHERE id=? AND push=?")
                            .unwrap()
                            .execute(params![&reason, next_push, &dev_id, &push_raw]);
                    });
                    self.store.audit(&dev_id, "push.send", Some(&session.id), None, "failed");
                }
                Err(_) => {
                    self.store.with_conn(|conn| {
                        let _ = conn
                            .prepare_cached("UPDATE devices SET push_error=? WHERE id=? AND push=?")
                            .unwrap()
                            .execute(params!["通知を送信できませんでした（通信エラー）。", &dev_id, &push_raw]);
                    });
                    self.store.audit(&dev_id, "push.send", Some(&session.id), None, "failed");
                }
            }
        }
    }
}
