export const BUSY_STATES = new Set(['queued', 'running', 'waiting', 'stopping']);

export const SESSION_STATES: Record<string, string> = {
  idle: '未実行',
  queued: '待機',
  running: '実行中',
  waiting: '入力待ち',
  stopping: '停止処理中',
  complete: '完了',
  stopped: '停止済み',
  failed: '失敗',
  interrupted: '中断 / 不明',
};

export const POWER_STATES: Record<string, string> = {
  unknown: '未確認',
  accepted: '要求を受付',
  wol_sent: 'WoL 送信済み',
  boot_wait: '起動待ち',
  stopping: '停止処理中',
  unreachable: '到達を確認できません',
  preparing: '推論サービス準備中',
  ready: '推論可能',
  auth_failed: '認証失敗',
  model_missing: '指定モデルなし',
  inference_failed: '推論失敗',
  timeout: 'タイムアウト',
  failed: '失敗',
  interrupted: '中断',
};

export const DISPATCH_TIMING: Record<string, string> = {
  start: 'すぐに開始または空き枠を待機',
  steer: '現在のツール処理後、次のモデル呼び出し前',
  follow_up: '現在の指示が終わった後',
};

export const DELIVERIES: Record<string, string> = {
  queued: '受付・待機中',
  sending: '送信中',
  accepted: '受付済み',
  handled: 'Pi の入力処理で受付済み',
  failed: '送信失敗',
  unknown: '送信結果不明',
  cancelled: '取り消し',
  written: 'Pi の入力経路に書き込み済み',
  coalesced: '起動処理に合流',
};

export class ApiError extends Error {
  status?: number;
  constructor(message: string, status?: number, cause?: unknown) {
    super(message, { cause });
    this.status = status;
  }
}

export async function api<T>(route: string, data?: unknown, signal?: AbortSignal): Promise<T> {
  const deadline = new AbortController();
  const abort = () => deadline.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 17_000);
  let response: Response;
  let result: unknown;
  try {
    response = await fetch(route, {
      method: data === undefined ? 'GET' : 'POST',
      headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
      cache: 'no-store',
      signal: deadline.signal,
    });
    result = await response.json();
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('ホストとの通信が途切れました。', undefined, error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
  if (!response.ok) {
    const errObj = result as { error?: string };
    throw new ApiError(errObj.error ?? 'エラーが発生しました。', response.status);
  }
  return result as T;
}

export async function apiConditional<T>(
  route: string,
  etag: string | null,
  signal?: AbortSignal,
): Promise<{ notModified: true; etag: string | null } | { notModified: false; data: T; etag: string | null }> {
  const deadline = new AbortController();
  const abort = () => deadline.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 17_000);
  let response: Response;
  try {
    response = await fetch(route, {
      method: 'GET',
      headers: etag ? { 'If-None-Match': etag } : {},
      cache: 'no-store',
      signal: deadline.signal,
    });
    if (response.status === 304) {
      return { notModified: true, etag: response.headers.get('etag') ?? etag };
    }
    const result = await response.json();
    if (!response.ok) {
      const errObj = result as { error?: string };
      throw new ApiError(errObj.error ?? 'エラーが発生しました。', response.status);
    }
    return { notModified: false, data: result as T, etag: response.headers.get('etag') };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (signal?.aborted) throw error;
    throw new ApiError('ホストとの通信が途切れました。', undefined, error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function mutate<T = Record<string, unknown>>(
  path: string,
  data: Record<string, unknown>,
  onDuplicate?: () => void,
  onLost?: () => void,
): Promise<T> {
  const request = crypto.randomUUID();
  localStorage.setItem('last-request', request);
  try {
    const result = await api<T>(path, { ...data, request });
    if ((result as { duplicate?: boolean }).duplicate) onDuplicate?.();
    return result;
  } catch (error) {
    if (error instanceof ApiError && !error.status) {
      onLost?.();
      throw new ApiError('送信結果を確認できません。端末設定で最後の送信結果を確認できます。');
    }
    throw error;
  }
}

export function takeLauncherCode(): string | null {
  if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1') return null;
  const fragment = new URLSearchParams(location.hash.slice(1));
  if (!fragment.has('launcher')) return null;
  const code = fragment.get('launcher') ?? '';
  const clean = new URL(location.href);
  clean.hash = '';
  history.replaceState(null, '', clean);
  return /^[\w-]{43}$/.test(code) ? code : null;
}

export function formatRelativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 60_000) return 'now';
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.floor(hr / 24);
  return `${day}d`;
}

export function deriveTitle(text: string): string {
  const first = text.trim().split(/\r?\n/)[0].trim();
  return first.length > 48 ? `${first.slice(0, 48)}…` : first || '新しいスレッド';
}
