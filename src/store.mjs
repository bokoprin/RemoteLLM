import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const activeStates = new Set(['queued', 'running', 'waiting', 'stopping']);
export const stamp = () => new Date().toISOString();
export const hash = value => createHash('sha256').update(value).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
export const json = value => JSON.stringify(value);
export const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CREDENTIAL_RE = /^[\w-]{43}$/;
const PAGE_SIZE = 40;

const SCHEMA_SQL = `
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
    web_search INTEGER NOT NULL DEFAULT 0, system_prompt TEXT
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
`;

const SESSION_MIGRATIONS = [
  ['provider', 'ALTER TABLE sessions ADD COLUMN provider TEXT'],
  ['model', 'ALTER TABLE sessions ADD COLUMN model TEXT'],
  ['auto_title', 'ALTER TABLE sessions ADD COLUMN auto_title INTEGER NOT NULL DEFAULT 0'],
  ['stats', 'ALTER TABLE sessions ADD COLUMN stats TEXT'],
  ['kind', "ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'coding'"],
  ['pinned', 'ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0'],
  ['web_search', 'ALTER TABLE sessions ADD COLUMN web_search INTEGER NOT NULL DEFAULT 0'],
  ['system_prompt', 'ALTER TABLE sessions ADD COLUMN system_prompt TEXT'],
];

export class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Store {
  constructor(directory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, 'state.sqlite'));
    this._stmts = new Map();
    this._waiters = new Map();
    this._txDepth = 0;
    this._pendingSessions = new Set();
    this.homeVersion = 1;

    this.db.exec(SCHEMA_SQL);
    const cols = new Set(this.all('PRAGMA table_info(sessions)').map(c => c.name));
    for (const [col, sql] of SESSION_MIGRATIONS) {
      if (!cols.has(col)) this.db.exec(sql);
    }
  }

  _stmt(sql) {
    let entry = this._stmts.get(sql);
    if (!entry) {
      entry = {
        stmt: this.db.prepare(sql),
        affectsAccess: /^\s*(?:UPDATE|DELETE)\s+(?:FROM\s+)?(?:devices|projects)\b/i.test(sql),
      };
      this._stmts.set(sql, entry);
    }
    return entry;
  }

  get(sql, ...args) { return this._stmt(sql).stmt.get(...args); }
  all(sql, ...args) { return this._stmt(sql).stmt.all(...args); }
  run(sql, ...args) {
    const entry = this._stmt(sql);
    const res = entry.stmt.run(...args);
    this.homeVersion++;
    if (entry.affectsAccess && res.changes > 0) this.notifyAllSessions();
    return res;
  }

  bumpVersion() {
    this.homeVersion++;
  }

  notifySession(sessionId) {
    if (this._txDepth > 0) {
      this._pendingSessions.add(sessionId);
      return;
    }
    this._flushSessionWaiters(sessionId);
  }

  notifyAllSessions() {
    for (const sessionId of this._waiters.keys()) {
      this._flushSessionWaiters(sessionId);
    }
  }

  _flushSessionWaiters(sessionId) {
    const set = this._waiters.get(sessionId);
    if (!set || set.size === 0) return;
    this._waiters.delete(sessionId);
    for (const wake of set) wake();
  }

  waitForSession(sessionId, timeoutMs, signal) {
    return new Promise(resolve => {
      if (signal?.aborted) {
        resolve(false);
        return;
      }
      let settled = false;
      const done = notified => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const set = this._waiters.get(sessionId);
        if (set) {
          set.delete(onNotify);
          if (set.size === 0) this._waiters.delete(sessionId);
        }
        resolve(notified);
      };
      const onNotify = () => done(true);
      const onAbort = () => done(false);
      let set = this._waiters.get(sessionId);
      if (!set) {
        set = new Set();
        this._waiters.set(sessionId, set);
      }
      set.add(onNotify);
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
    });
  }

  transaction(work) {
    const outer = this._txDepth === 0;
    if (outer) this.db.exec('BEGIN IMMEDIATE');
    this._txDepth++;
    try {
      const result = work();
      this._txDepth--;
      if (outer) {
        this.db.exec('COMMIT');
        this.homeVersion++;
        if (this._pendingSessions.size > 0) {
          const sessions = [...this._pendingSessions];
          this._pendingSessions.clear();
          for (const sid of sessions) this._flushSessionWaiters(sid);
        }
      }
      return result;
    } catch (error) {
      this._txDepth--;
      if (outer) {
        this._pendingSessions.clear();
        this.db.exec('ROLLBACK');
      }
      throw error;
    }
  }

  setting(key, fallback) {
    const row = this.get('SELECT value FROM settings WHERE key=?', key);
    return row ? JSON.parse(row.value) : fallback;
  }

  save(key, value) {
    this.run('INSERT OR REPLACE INTO settings VALUES (?,?)', key, json(value));
    this.homeVersion++;
  }

  event(session, kind, body) {
    const time = stamp();
    this.run('INSERT INTO events(session,time,kind,body) VALUES (?,?,?,?)', session, time, kind, json(body));
    this.run('UPDATE sessions SET updated=? WHERE id=?', time, session);
    this.homeVersion++;
    this.notifySession(session);
  }

  state(session, state, reason = '', unresolved = 0) {
    const time = stamp();
    this.run('UPDATE sessions SET state=?,unresolved=?,updated=? WHERE id=?', state, unresolved, time, session);
    this.run('INSERT INTO events(session,time,kind,body) VALUES (?,?,?,?)', session, time, 'state', json({ state, reason }));
    this.homeVersion++;
    this.notifySession(session);
  }

  events(session, before, after) {
    const backward = before !== null || after === null;
    const raw = backward
      ? this.all('SELECT seq,time,kind,body FROM events WHERE session=? AND seq<? ORDER BY seq DESC LIMIT ?',
        session, before || Number.MAX_SAFE_INTEGER, PAGE_SIZE + 1)
      : this.all('SELECT seq,time,kind,body FROM events WHERE session=? AND seq>? ORDER BY seq LIMIT ?',
        session, after, PAGE_SIZE + 1);

    const hasExtra = raw.length > PAGE_SIZE;
    const sliced = hasExtra ? raw.slice(0, PAGE_SIZE) : raw;
    if (backward) sliced.reverse();

    const parsed = new Array(sliced.length);
    for (let i = 0; i < sliced.length; i++) {
      const row = sliced[i];
      parsed[i] = { seq: row.seq, time: row.time, kind: row.kind, body: JSON.parse(row.body) };
    }

    if (parsed.length === 0) {
      return { events: parsed, older: false, more: false };
    }

    const older = backward
      ? hasExtra
      : Boolean(this.get('SELECT 1 FROM events WHERE session=? AND seq<? LIMIT 1', session, parsed[0].seq));
    const more = backward
      ? (before !== null && Boolean(this.get('SELECT 1 FROM events WHERE session=? AND seq>? LIMIT 1', session, parsed[parsed.length - 1].seq)))
      : hasExtra;

    return { events: parsed, older, more };
  }

  audit(device, action, target, request, outcome) {
    this.run('INSERT INTO audit(time,device,action,target,request,outcome) VALUES (?,?,?,?,?,?)',
      stamp(), device, action, target, request, outcome);
  }

  issue(name, scopes) {
    const id = randomUUID();
    const code = token();
    this.run('INSERT INTO devices(id,name,scopes,code,expires) VALUES (?,?,?,?,?)',
      id, name, json(scopes), hash(code), Date.now() + 10 * 60_000);
    this.audit('local', 'device.issue', id, null, 'issued');
    return { id, code };
  }

  issueLauncher() {
    const code = token();
    const now = Date.now();
    this.transaction(() => {
      this.run('DELETE FROM launcher_codes WHERE expires<=?', now);
      this.run('INSERT INTO launcher_codes VALUES (?,?)', hash(code), now + 120_000);
    });
    return code;
  }

  redeem(code, credential, local = false) {
    return this.transaction(() => {
      const key = hash(code);
      const now = Date.now();
      const expires = now + 30 * 86400_000;
      const device = this.get('SELECT id,scopes FROM devices WHERE code=? AND expires>? AND revoked=0', key, now);
      if (!device) {
        const used = local && this.run('DELETE FROM launcher_codes WHERE code=? AND expires>?', key, now).changes;
        if (!used) throw new Problem(401, '登録コードが無効または期限切れです。');
        const id = randomUUID();
        const scopes = { manage: true, control: true, projects: '*' };
        this.run('INSERT INTO devices(id,name,scopes,expires,credential) VALUES (?,?,?,?,?)', id, 'Windows PC', json(scopes), expires, hash(credential));
        this.audit(id, 'device.redeem', null, null, 'launcher');
        return scopes;
      }
      const scopes = JSON.parse(device.scopes);
      if (scopes.manage && !local) throw new Problem(403, '管理端末は PC のローカル画面から登録してください。');
      this.run('UPDATE devices SET credential=?,code=NULL,expires=? WHERE id=?', hash(credential), expires, device.id);
      this.audit(device.id, 'device.redeem', null, null, 'accepted');
      return scopes;
    });
  }

  authenticate(credential) {
    if (!credential || !CREDENTIAL_RE.test(credential)) return null;
    const row = this.get('SELECT id,name,scopes FROM devices WHERE credential=? AND revoked=0 AND expires>?', hash(credential), Date.now());
    return row ? { id: row.id, name: row.name, scopes: JSON.parse(row.scopes) } : null;
  }

  visible(device, project) {
    return device.scopes.projects === '*' || device.scopes.projects?.includes(project);
  }

  session(device, id) {
    const row = this.get(`SELECT s.*,p.path,p.root,p.name AS project_name,p.removed AS project_removed
      FROM sessions s LEFT JOIN projects p ON s.project=p.id WHERE s.id=?`, id);
    if (!row) throw new Problem(404, 'セッションが見つかりません。');
    if (row.kind === 'chat') return row;
    if (!row.path || row.project_removed !== 0 || !this.visible(device, row.project)) {
      throw new Problem(404, 'セッションが見つかりません。');
    }
    return row;
  }

  request(device, id, action, payload, apply) {
    if (!idPattern.test(id ?? '')) throw new Problem(400, '要求IDが無効です。');
    const fingerprint = hash(json(payload));
    return this.transaction(() => {
      const previous = this.get('SELECT * FROM requests WHERE id=?', id);
      if (previous) {
        if (previous.device !== device.id || previous.action !== action || previous.fingerprint !== fingerprint) {
          throw new Problem(409, '要求IDは別の操作に使用済みです。');
        }
        return { ...JSON.parse(previous.result), duplicate: true };
      }
      const result = apply();
      this.run('INSERT INTO requests VALUES (?,?,?,?,?)', id, device.id, action, fingerprint, json(result));
      this.audit(device.id, action, result.target ?? null, id, 'accepted');
      return result;
    });
  }

  result(id, value) {
    const previous = this.get('SELECT result FROM requests WHERE id=?', id);
    if (previous) this.run('UPDATE requests SET result=? WHERE id=?', json({ ...JSON.parse(previous.result), ...value }), id);
  }
}
