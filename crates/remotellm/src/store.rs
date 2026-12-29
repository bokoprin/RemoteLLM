use crate::auth::{is_valid_token, is_valid_uuid, random_token, sha256_hex};
use crate::error::Problem;
pub use crate::time::{now_ms, stamp};
use parking_lot::{Mutex, RwLock};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;
use uuid::Uuid;

pub const ACTIVE_STATES: &[&str] = &["queued", "running", "waiting", "stopping"];
const PAGE_SIZE: i64 = 40;

pub fn is_active_state(s: &str) -> bool {
    ACTIVE_STATES.contains(&s)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceScopes {
    #[serde(default)]
    pub manage: bool,
    #[serde(default)]
    pub control: bool,
    #[serde(default)]
    pub wake: bool,
    #[serde(default)]
    pub projects: Option<Value>,
}

impl DeviceScopes {
    pub fn visible(&self, project_id: &str) -> bool {
        match &self.projects {
            Some(Value::String(s)) if s == "*" => true,
            Some(Value::Array(arr)) => arr.iter().any(|v| v.as_str() == Some(project_id)),
            _ => false,
        }
    }

    pub fn has_all_projects(&self) -> bool {
        matches!(&self.projects, Some(Value::String(s)) if s == "*")
    }
}

#[derive(Debug, Clone)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub scopes: DeviceScopes,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectRow {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(skip_serializing)]
    pub root: String,
    #[serde(skip_serializing)]
    pub removed: i64,
}

#[derive(Debug, Clone)]
pub struct SessionRow {
    pub id: String,
    pub project: String,
    pub title: String,
    pub state: String,
    pub updated: String,
    pub archived: bool,
    pub run: Option<String>,
    pub pi_id: Option<String>,
    pub unresolved: bool,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub auto_title: bool,
    pub stats: Option<String>,
    pub kind: String,
    pub pinned: bool,
    pub web_search: bool,
    pub auto_review: bool,
    pub system_prompt: String,
    pub path: Option<String>,
    pub root: Option<String>,
    pub project_removed: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventRow {
    pub seq: i64,
    pub time: String,
    pub kind: String,
    pub body: Value,
}

#[derive(Debug, Clone, Serialize)]
pub struct EventsPage {
    pub events: Vec<EventRow>,
    pub older: bool,
    pub more: bool,
}

const SCHEMA_SQL: &str = r#"
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA busy_timeout = 4000;
  PRAGMA temp_store = MEMORY;
  PRAGMA cache_size = -16000;
  PRAGMA mmap_size = 67108864;
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT UNIQUE NOT NULL,
    root TEXT NOT NULL, removed INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL,
    updated TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, run TEXT,
    pi_id TEXT, unresolved INTEGER NOT NULL DEFAULT 0,
    provider TEXT, model TEXT, auto_title INTEGER NOT NULL DEFAULT 0, stats TEXT,
    kind TEXT NOT NULL DEFAULT 'coding', pinned INTEGER NOT NULL DEFAULT 0,
    web_search INTEGER NOT NULL DEFAULT 0, system_prompt TEXT,
    auto_review INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL,
    time TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS events_session ON events(session,seq);
  CREATE INDEX IF NOT EXISTS sessions_list ON sessions(pinned DESC,updated DESC,id);
  CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY, device TEXT NOT NULL, action TEXT NOT NULL,
    fingerprint TEXT NOT NULL, result TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, scopes TEXT NOT NULL, code TEXT UNIQUE,
    expires INTEGER, credential TEXT UNIQUE, revoked INTEGER NOT NULL DEFAULT 0,
    push TEXT, push_error TEXT
  );
  CREATE TABLE IF NOT EXISTS launcher_codes (code TEXT PRIMARY KEY, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT NOT NULL, device TEXT NOT NULL,
    action TEXT NOT NULL, target TEXT, request TEXT, outcome TEXT NOT NULL
  );
"#;

struct TxGuard {
    conn: Connection,
    in_tx: bool,
    pending_notify: HashSet<String>,
}

pub struct Store {
    tx_lock: Mutex<()>,
    db: Mutex<TxGuard>,
    auth_cache: RwLock<HashMap<String, (Device, i64)>>,
    waiters: Mutex<HashMap<String, Arc<Notify>>>,
    home_version: AtomicU64,
}

impl Store {
    pub fn open(directory: impl AsRef<Path>) -> Result<Self, String> {
        let dir = directory.as_ref();
        fs::create_dir_all(dir).map_err(|e| format!("データディレクトリを作成できません: {e}"))?;
        let conn = Connection::open(dir.join("state.sqlite"))
            .map_err(|e| format!("SQLite を開けません: {e}"))?;
        conn.execute_batch(SCHEMA_SQL)
            .map_err(|e| format!("SQLite スキーマ初期化に失敗しました: {e}"))?;

        let mut stmt = conn
            .prepare("PRAGMA table_info(sessions)")
            .map_err(|e| e.to_string())?;
        let cols: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        drop(stmt);

        for (col, ddl) in [
            ("provider", "ALTER TABLE sessions ADD COLUMN provider TEXT"),
            ("model", "ALTER TABLE sessions ADD COLUMN model TEXT"),
            ("auto_title", "ALTER TABLE sessions ADD COLUMN auto_title INTEGER NOT NULL DEFAULT 0"),
            ("stats", "ALTER TABLE sessions ADD COLUMN stats TEXT"),
            ("kind", "ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'coding'"),
            ("pinned", "ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0"),
            ("web_search", "ALTER TABLE sessions ADD COLUMN web_search INTEGER NOT NULL DEFAULT 0"),
            ("auto_review", "ALTER TABLE sessions ADD COLUMN auto_review INTEGER NOT NULL DEFAULT 0"),
            ("system_prompt", "ALTER TABLE sessions ADD COLUMN system_prompt TEXT"),
        ] {
            if !cols.iter().any(|c| c == col) {
                conn.execute_batch(ddl).map_err(|e| e.to_string())?;
            }
        }

        Ok(Self {
            tx_lock: Mutex::new(()),
            db: Mutex::new(TxGuard {
                conn,
                in_tx: false,
                pending_notify: HashSet::new(),
            }),
            auth_cache: RwLock::new(HashMap::new()),
            waiters: Mutex::new(HashMap::new()),
            home_version: AtomicU64::new(1),
        })
    }

    pub fn home_version(&self) -> u64 {
        self.home_version.load(Ordering::Acquire)
    }

    pub fn bump_version(&self) {
        self.home_version.fetch_add(1, Ordering::Release);
    }

    pub fn session_notify(&self, session_id: &str) -> Arc<Notify> {
        let mut map = self.waiters.lock();
        map.entry(session_id.to_string())
            .or_insert_with(|| Arc::new(Notify::new()))
            .clone()
    }

    pub fn notify_session(&self, session_id: &str) {
        let notify = self.waiters.lock().get(session_id).cloned();
        if let Some(n) = notify {
            n.notify_waiters();
        }
    }

    pub fn notify_all_sessions(&self) {
        let list: Vec<Arc<Notify>> = self.waiters.lock().values().cloned().collect();
        for n in list {
            n.notify_waiters();
        }
    }

    pub async fn wait_for_session(&self, session_id: &str, timeout: Duration) -> bool {
        let notify = self.session_notify(session_id);
        let fut = notify.notified();
        tokio::time::timeout(timeout, fut).await.is_ok()
    }

    pub fn with_conn<F, T>(&self, f: F) -> T
    where
        F: FnOnce(&mut Connection) -> T,
    {
        let mut guard = self.db.lock();
        f(&mut guard.conn)
    }

    pub fn setting(&self, key: &str) -> Option<Value> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached("SELECT value FROM settings WHERE key=?")
                .ok()?;
            let raw: Option<String> = stmt.query_row([key], |r| r.get(0)).optional().ok()?;
            raw.and_then(|s| serde_json::from_str(&s).ok())
        })
    }

    pub fn save_setting(&self, key: &str, value: &Value) {
        let encoded = serde_json::to_string(value).unwrap_or_else(|_| "null".to_string());
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached("INSERT OR REPLACE INTO settings VALUES (?,?)")
                .unwrap();
            let _ = stmt.execute(params![key, encoded]);
        });
        self.bump_version();
    }

    pub fn append_event(&self, session: &str, kind: &str, body: &Value) {
        let time = stamp();
        let encoded = serde_json::to_string(body).unwrap_or_else(|_| "{}".to_string());
        let defer = {
            let mut guard = self.db.lock();
            let _ = guard
                .conn
                .prepare_cached("INSERT INTO events(session,time,kind,body) VALUES (?,?,?,?)")
                .unwrap()
                .execute(params![session, &time, kind, encoded]);
            let _ = guard
                .conn
                .prepare_cached("UPDATE sessions SET updated=? WHERE id=?")
                .unwrap()
                .execute(params![&time, session]);
            if guard.in_tx {
                guard.pending_notify.insert(session.to_string());
                true
            } else {
                false
            }
        };
        self.bump_version();
        if !defer {
            self.notify_session(session);
        }
    }

    pub fn set_state(&self, session: &str, state: &str, reason: &str, unresolved: bool) {
        let time = stamp();
        let encoded = serde_json::to_string(&json!({ "state": state, "reason": reason }))
            .unwrap_or_else(|_| "{}".to_string());
        let defer = {
            let mut guard = self.db.lock();
            let _ = guard
                .conn
                .prepare_cached("UPDATE sessions SET state=?,unresolved=?,updated=? WHERE id=?")
                .unwrap()
                .execute(params![state, i64::from(unresolved), &time, session]);
            let _ = guard
                .conn
                .prepare_cached("INSERT INTO events(session,time,kind,body) VALUES (?,?,?,?)")
                .unwrap()
                .execute(params![session, &time, "state", encoded]);
            if guard.in_tx {
                guard.pending_notify.insert(session.to_string());
                true
            } else {
                false
            }
        };
        self.bump_version();
        if !defer {
            self.notify_session(session);
        }
    }

    pub fn events(&self, session: &str, before: Option<i64>, after: Option<i64>) -> EventsPage {
        let backward = before.is_some() || after.is_none();
        self.with_conn(|conn| {
            let mut rows: Vec<EventRow> = if backward {
                let bound = before.unwrap_or(i64::MAX);
                let mut stmt = conn
                    .prepare_cached(
                        "SELECT seq,time,kind,body FROM events WHERE session=? AND seq<? ORDER BY seq DESC LIMIT ?",
                    )
                    .unwrap();
                stmt.query_map(params![session, bound, PAGE_SIZE + 1], |r| {
                    let body_str: String = r.get(3)?;
                    Ok(EventRow {
                        seq: r.get(0)?,
                        time: r.get(1)?,
                        kind: r.get(2)?,
                        body: serde_json::from_str(&body_str).unwrap_or(Value::Null),
                    })
                })
                .unwrap()
                .filter_map(|r| r.ok())
                .collect()
            } else {
                let bound = after.unwrap_or(0);
                let mut stmt = conn
                    .prepare_cached(
                        "SELECT seq,time,kind,body FROM events WHERE session=? AND seq>? ORDER BY seq LIMIT ?",
                    )
                    .unwrap();
                stmt.query_map(params![session, bound, PAGE_SIZE + 1], |r| {
                    let body_str: String = r.get(3)?;
                    Ok(EventRow {
                        seq: r.get(0)?,
                        time: r.get(1)?,
                        kind: r.get(2)?,
                        body: serde_json::from_str(&body_str).unwrap_or(Value::Null),
                    })
                })
                .unwrap()
                .filter_map(|r| r.ok())
                .collect()
            };

            let has_extra = rows.len() as i64 > PAGE_SIZE;
            if has_extra {
                rows.truncate(PAGE_SIZE as usize);
            }
            if backward {
                rows.reverse();
            }

            if rows.is_empty() {
                return EventsPage {
                    events: rows,
                    older: false,
                    more: false,
                };
            }

            let first_seq = rows[0].seq;
            let last_seq = rows[rows.len() - 1].seq;

            let older = if backward {
                has_extra
            } else {
                conn.prepare_cached("SELECT 1 FROM events WHERE session=? AND seq<? LIMIT 1")
                    .unwrap()
                    .query_row(params![session, first_seq], |_| Ok(1i64))
                    .optional()
                    .unwrap_or(None)
                    .is_some()
            };

            let more = if backward {
                before.is_some()
                    && conn
                        .prepare_cached("SELECT 1 FROM events WHERE session=? AND seq>? LIMIT 1")
                        .unwrap()
                        .query_row(params![session, last_seq], |_| Ok(1i64))
                        .optional()
                        .unwrap_or(None)
                        .is_some()
            } else {
                has_extra
            };

            EventsPage {
                events: rows,
                older,
                more,
            }
        })
    }

    pub fn audit(
        &self,
        device: &str,
        action: &str,
        target: Option<&str>,
        request: Option<&str>,
        outcome: &str,
    ) {
        let time = stamp();
        self.with_conn(|conn| {
            let _ = conn
                .prepare_cached(
                    "INSERT INTO audit(time,device,action,target,request,outcome) VALUES (?,?,?,?,?,?)",
                )
                .unwrap()
                .execute(params![time, device, action, target, request, outcome]);
        });
    }

    pub fn issue_device(&self, name: &str, scopes: &DeviceScopes) -> (String, String) {
        let id = Uuid::new_v4().to_string();
        let code = random_token();
        let scopes_json = serde_json::to_string(scopes).unwrap();
        let expires = now_ms() + 10 * 60_000;
        self.with_conn(|conn| {
            let _ = conn
                .prepare_cached("INSERT INTO devices(id,name,scopes,code,expires) VALUES (?,?,?,?,?)")
                .unwrap()
                .execute(params![&id, name, scopes_json, sha256_hex(&code), expires]);
        });
        self.audit("local", "device.issue", Some(&id), None, "issued");
        (id, code)
    }

    pub fn issue_launcher(&self) -> String {
        let _tx = self.tx_lock.lock();
        let code = random_token();
        let now = now_ms();
        self.with_conn(|conn| {
            let _ = conn.execute_batch("BEGIN IMMEDIATE");
            let _ = conn
                .prepare_cached("DELETE FROM launcher_codes WHERE expires<=?")
                .unwrap()
                .execute(params![now]);
            let _ = conn
                .prepare_cached("INSERT INTO launcher_codes VALUES (?,?)")
                .unwrap()
                .execute(params![sha256_hex(&code), now + 120_000]);
            let _ = conn.execute_batch("COMMIT");
        });
        code
    }

    pub fn redeem(&self, code: &str, credential: &str, local: bool) -> Result<DeviceScopes, Problem> {
        let _tx = self.tx_lock.lock();
        let key = sha256_hex(code);
        let cred_hash = sha256_hex(credential);
        let now = now_ms();
        let expires = now + 30 * 86_400_000;
        let res = self.with_conn(|conn| {
            let tx = conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(|_| Problem::internal("DB トランザクションを開始できません。"))?;
            let found: Option<(String, String)> = tx
                .prepare_cached(
                    "SELECT id,scopes FROM devices WHERE code=? AND expires>? AND revoked=0",
                )
                .unwrap()
                .query_row(params![&key, now], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()
                .unwrap_or(None);

            if let Some((dev_id, scopes_raw)) = found {
                let scopes: DeviceScopes = serde_json::from_str(&scopes_raw)
                    .map_err(|_| Problem::internal("権限データが破損しています。"))?;
                if scopes.manage && !local {
                    return Err(Problem::forbidden(
                        "管理端末は PC のローカル画面から登録してください。",
                    ));
                }
                tx.prepare_cached("UPDATE devices SET credential=?,code=NULL,expires=? WHERE id=?")
                    .unwrap()
                    .execute(params![&cred_hash, expires, &dev_id])
                    .map_err(|_| Problem::internal("端末登録の更新に失敗しました。"))?;
                tx.prepare_cached(
                    "INSERT INTO audit(time,device,action,target,request,outcome) VALUES (?,?,?,?,?,?)",
                )
                .unwrap()
                .execute(params![stamp(), &dev_id, "device.redeem", Option::<&str>::None, Option::<&str>::None, "accepted"])
                .ok();
                tx.commit().map_err(|_| Problem::internal("コミットに失敗しました。"))?;
                return Ok(scopes);
            }

            if !local {
                return Err(Problem::unauthorized("登録コードが無効または期限切れです。"));
            }
            let used = tx
                .prepare_cached("DELETE FROM launcher_codes WHERE code=? AND expires>?")
                .unwrap()
                .execute(params![&key, now])
                .unwrap_or(0);
            if used == 0 {
                return Err(Problem::unauthorized("登録コードが無効または期限切れです。"));
            }
            let id = Uuid::new_v4().to_string();
            let scopes = DeviceScopes {
                manage: true,
                control: true,
                wake: false,
                projects: Some(Value::String("*".to_string())),
            };
            let scopes_json = serde_json::to_string(&scopes).unwrap();
            tx.prepare_cached(
                "INSERT INTO devices(id,name,scopes,expires,credential) VALUES (?,?,?,?,?)",
            )
            .unwrap()
            .execute(params![&id, "Windows PC", scopes_json, expires, &cred_hash])
            .map_err(|_| Problem::internal("端末登録に失敗しました。"))?;
            tx.prepare_cached(
                "INSERT INTO audit(time,device,action,target,request,outcome) VALUES (?,?,?,?,?,?)",
            )
            .unwrap()
            .execute(params![stamp(), &id, "device.redeem", Option::<&str>::None, Option::<&str>::None, "launcher"])
            .ok();
            tx.commit().map_err(|_| Problem::internal("コミットに失敗しました。"))?;
            Ok(scopes)
        });
        if res.is_ok() {
            self.auth_cache.write().clear();
            self.bump_version();
        }
        res
    }

    pub fn authenticate(&self, credential: Option<&str>) -> Option<Device> {
        let cred = credential?;
        if !is_valid_token(cred) {
            return None;
        }
        let now = now_ms();
        if let Some((dev, exp)) = self.auth_cache.read().get(cred) {
            if *exp > now {
                return Some(dev.clone());
            }
        }
        let h = sha256_hex(cred);
        let found: Option<(Device, i64)> = self.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT id,name,scopes,expires FROM devices WHERE credential=? AND revoked=0 AND expires>?",
                )
                .ok()?;
            let row: Option<(String, String, String, i64)> = stmt
                .query_row(params![h, now], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                .optional()
                .ok()?;
            let (id, name, scopes_str, expires) = row?;
            let scopes: DeviceScopes = serde_json::from_str(&scopes_str).ok()?;
            Some((Device { id, name, scopes }, expires))
        });
        if let Some((dev, exp)) = found {
            let mut cache = self.auth_cache.write();
            if cache.len() >= 64 {
                cache.clear();
            }
            cache.insert(cred.to_string(), (dev.clone(), exp));
            Some(dev)
        } else {
            None
        }
    }

    pub fn revoke_device(&self, device_id: &str) -> usize {
        let changed = self.with_conn(|conn| {
            conn.prepare_cached(
                "UPDATE devices SET revoked=1,code=NULL,credential=NULL,push=NULL WHERE id=? AND revoked=0",
            )
            .unwrap()
            .execute(params![device_id])
            .unwrap_or(0)
        });
        if changed > 0 {
            self.auth_cache.write().retain(|_, (dev, _)| dev.id != device_id);
            self.bump_version();
            self.notify_all_sessions();
        }
        changed
    }

    pub fn get_session(&self, device: &Device, id: &str) -> Result<SessionRow, Problem> {
        let row = self.with_conn(|conn| {
            conn.prepare_cached(
                "SELECT s.id,s.project,s.title,s.state,s.updated,s.archived,s.run,s.pi_id,s.unresolved,\
                 s.provider,s.model,s.auto_title,s.stats,s.kind,s.pinned,s.web_search,s.system_prompt,\
                 p.path,p.root,p.removed,s.auto_review \
                 FROM sessions s LEFT JOIN projects p ON s.project=p.id WHERE s.id=?",
            )
            .unwrap()
            .query_row(params![id], |r| {
                Ok(SessionRow {
                    id: r.get(0)?,
                    project: r.get(1)?,
                    title: r.get(2)?,
                    state: r.get(3)?,
                    updated: r.get(4)?,
                    archived: r.get::<_, i64>(5)? != 0,
                    run: r.get(6)?,
                    pi_id: r.get(7)?,
                    unresolved: r.get::<_, i64>(8)? != 0,
                    provider: r.get(9)?,
                    model: r.get(10)?,
                    auto_title: r.get::<_, i64>(11)? != 0,
                    stats: r.get(12)?,
                    kind: r.get::<_, Option<String>>(13)?.unwrap_or_else(|| "coding".to_string()),
                    pinned: r.get::<_, i64>(14)? != 0,
                    web_search: r.get::<_, i64>(15)? != 0,
                    system_prompt: r.get::<_, Option<String>>(16)?.unwrap_or_default(),
                    path: r.get(17)?,
                    root: r.get(18)?,
                    project_removed: r.get(19)?,
                    auto_review: r.get::<_, i64>(20)? != 0,
                })
            })
            .optional()
            .unwrap_or(None)
        });

        let row = row.ok_or_else(|| Problem::not_found("セッションが見つかりません。"))?;
        if row.kind == "chat" {
            return Ok(row);
        }
        if row.path.is_none() || row.project_removed != Some(0) || !device.scopes.visible(&row.project) {
            return Err(Problem::not_found("セッションが見つかりません。"));
        }
        Ok(row)
    }

    pub fn list_projects(&self, device: &Device) -> Vec<ProjectRow> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached("SELECT id,name,path,root,removed FROM projects WHERE removed=0 ORDER BY name,id")
                .unwrap();
            stmt.query_map([], |r| {
                Ok(ProjectRow {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    path: r.get(2)?,
                    root: r.get(3)?,
                    removed: r.get(4)?,
                })
            })
            .unwrap()
            .filter_map(|r| r.ok())
            .filter(|p| device.scopes.visible(&p.id))
            .collect()
        })
    }

    pub fn list_sessions(&self, device: &Device) -> Vec<SessionRow> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT s.id,s.project,s.title,s.state,s.updated,s.archived,s.run,s.pi_id,s.unresolved,\
                     s.provider,s.model,s.auto_title,s.stats,s.kind,s.pinned,s.web_search,s.system_prompt,\
                     p.path,p.root,p.removed,s.auto_review \
                     FROM sessions s LEFT JOIN projects p ON p.id=s.project \
                     WHERE (s.kind='chat' OR (p.id IS NOT NULL AND p.removed=0)) \
                     ORDER BY s.pinned DESC,s.updated DESC,s.id",
                )
                .unwrap();
            stmt.query_map([], |r| {
                Ok(SessionRow {
                    id: r.get(0)?,
                    project: r.get(1)?,
                    title: r.get(2)?,
                    state: r.get(3)?,
                    updated: r.get(4)?,
                    archived: r.get::<_, i64>(5)? != 0,
                    run: r.get(6)?,
                    pi_id: r.get(7)?,
                    unresolved: r.get::<_, i64>(8)? != 0,
                    provider: r.get(9)?,
                    model: r.get(10)?,
                    auto_title: r.get::<_, i64>(11)? != 0,
                    stats: r.get(12)?,
                    kind: r.get::<_, Option<String>>(13)?.unwrap_or_else(|| "coding".to_string()),
                    pinned: r.get::<_, i64>(14)? != 0,
                    web_search: r.get::<_, i64>(15)? != 0,
                    system_prompt: r.get::<_, Option<String>>(16)?.unwrap_or_default(),
                    path: r.get(17)?,
                    root: r.get(18)?,
                    project_removed: r.get(19)?,
                    auto_review: r.get::<_, i64>(20)? != 0,
                })
            })
            .unwrap()
            .filter_map(|r| r.ok())
            .filter(|s| s.kind == "chat" || device.scopes.visible(&s.project))
            .collect()
        })
    }

    /// Executes an idempotent mutation inside a SINGLE atomic SQLite transaction (1 fsync total).
    pub fn idempotent_request<F>(
        &self,
        device: &Device,
        req_id: Option<&str>,
        action: &str,
        payload: &Value,
        apply: F,
    ) -> Result<Value, Problem>
    where
        F: FnOnce() -> Result<Value, Problem>,
    {
        let id = req_id.unwrap_or("");
        if !is_valid_uuid(id) {
            return Err(Problem::bad_request("要求IDが無効です。"));
        }
        let fingerprint = sha256_hex(&serde_json::to_string(payload).unwrap_or_default());

        // Serialize outer transactions so concurrent idempotent requests never collide on BEGIN.
        let _tx = self.tx_lock.lock();
        {
            let mut guard = self.db.lock();
            guard
                .conn
                .execute_batch("BEGIN IMMEDIATE")
                .map_err(|_| Problem::internal("DB トランザクションを開始できません。"))?;
            guard.in_tx = true;
            guard.pending_notify.clear();

            let existing: Option<(String, String, String, String)> = guard
                .conn
                .prepare_cached("SELECT device,action,fingerprint,result FROM requests WHERE id=?")
                .unwrap()
                .query_row(params![id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                .optional()
                .unwrap_or(None);

            if let Some((prev_dev, prev_action, prev_fp, prev_res)) = existing {
                guard.in_tx = false;
                let _ = guard.conn.execute_batch("ROLLBACK");
                if prev_dev != device.id || prev_action != action || prev_fp != fingerprint {
                    return Err(Problem::conflict("要求IDは別の操作に使用済みです。"));
                }
                let mut val: Value = serde_json::from_str(&prev_res).unwrap_or_else(|_| json!({}));
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("duplicate".to_string(), Value::Bool(true));
                }
                return Ok(val);
            }
        }

        let applied = apply();
        let to_notify: Vec<String>;
        match applied {
            Ok(result) => {
                let target = result.get("target").and_then(|v| v.as_str()).map(|s| s.to_string());
                let encoded = serde_json::to_string(&result).unwrap_or_else(|_| "{}".to_string());
                let time = stamp();
                let mut guard = self.db.lock();
                let _ = guard
                    .conn
                    .prepare_cached("INSERT INTO requests VALUES (?,?,?,?,?)")
                    .unwrap()
                    .execute(params![id, &device.id, action, &fingerprint, encoded]);
                let _ = guard
                    .conn
                    .prepare_cached(
                        "INSERT INTO audit(time,device,action,target,request,outcome) VALUES (?,?,?,?,?,?)",
                    )
                    .unwrap()
                    .execute(params![time, &device.id, action, target.as_deref(), Some(id), "accepted"]);
                guard.in_tx = false;
                let commit_res = guard.conn.execute_batch("COMMIT");
                to_notify = guard.pending_notify.drain().collect();
                drop(guard);
                if commit_res.is_err() {
                    return Err(Problem::internal("DB コミットに失敗しました。"));
                }
                self.bump_version();
                for sid in to_notify {
                    self.notify_session(&sid);
                }
                Ok(result)
            }
            Err(err) => {
                let mut guard = self.db.lock();
                guard.in_tx = false;
                guard.pending_notify.clear();
                let _ = guard.conn.execute_batch("ROLLBACK");
                Err(err)
            }
        }
    }

    pub fn update_request_result(&self, id: &str, patch: Value) {
        self.with_conn(|conn| {
            let existing: Option<String> = conn
                .prepare_cached("SELECT result FROM requests WHERE id=?")
                .unwrap()
                .query_row(params![id], |r| r.get(0))
                .optional()
                .unwrap_or(None);
            if let Some(raw) = existing {
                let mut val: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
                if let (Some(dst), Some(src)) = (val.as_object_mut(), patch.as_object()) {
                    for (k, v) in src {
                        dst.insert(k.clone(), v.clone());
                    }
                }
                let encoded = serde_json::to_string(&val).unwrap_or_else(|_| "{}".to_string());
                let _ = conn
                    .prepare_cached("UPDATE requests SET result=? WHERE id=?")
                    .unwrap()
                    .execute(params![encoded, id]);
            }
        });
    }

    pub fn get_request_result(&self, id: &str, device_id: &str) -> Option<Value> {
        if !is_valid_uuid(id) {
            return None;
        }
        self.with_conn(|conn| {
            let raw: Option<String> = conn
                .prepare_cached("SELECT result FROM requests WHERE id=? AND device=?")
                .unwrap()
                .query_row(params![id, device_id], |r| r.get(0))
                .optional()
                .ok()?;
            raw.and_then(|s| serde_json::from_str(&s).ok())
        })
    }
}
