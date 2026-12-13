import { useCallback, useEffect, useRef } from 'react';
import { ApiError, api, apiConditional, takeLauncherCode } from '../api';
import type { HomeResponse, SessionSummary } from '../types';

interface UseHomePollingOptions {
  activeSessionRef: React.RefObject<SessionSummary | null>;
  onHome: (data: HomeResponse) => void;
  onSignedOut: () => void;
  onConnected: (value: boolean) => void;
  onNotice: (msg: string) => void;
  onSessionRemoved: () => void;
  onSessionUpdated: (session: SessionSummary) => void;
  onInitialSession: (session: SessionSummary) => void;
}

export function useHomePolling({
  activeSessionRef,
  onHome,
  onSignedOut,
  onConnected,
  onNotice,
  onSessionRemoved,
  onSessionUpdated,
  onInitialSession,
}: UseHomePollingOptions) {
  const etagRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);

  const refreshHome = useCallback(async (force = false) => {
    if (inFlightRef.current && !force) return null;
    inFlightRef.current = true;
    try {
      const res = await apiConditional<HomeResponse>('/api/home', force ? null : etagRef.current);
      etagRef.current = res.etag;
      onConnected(true);
      if (res.notModified) return null;

      const data = res.data;
      onHome(data);
      if (data.role === 'dev') {
        const cur = activeSessionRef.current;
        if (cur) {
          const updated = data.sessions.find(s => s.id === cur.id);
          if (!updated) onSessionRemoved();
          else if (updated.updated >= cur.updated) onSessionUpdated(updated);
        }
      }
      return data;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        etagRef.current = null;
        onSignedOut();
        onConnected(true);
      } else {
        onConnected(false);
        if (err instanceof ApiError && err.status) onNotice(err.message);
      }
      return null;
    } finally {
      inFlightRef.current = false;
    }
  }, [activeSessionRef, onConnected, onHome, onNotice, onSessionRemoved, onSessionUpdated, onSignedOut]);

  useEffect(() => {
    let alive = true;
    const init = async () => {
      const launchCode = takeLauncherCode();
      const first = await refreshHome(true);
      if (!alive) return;
      if (launchCode && !first?.manage) {
        try {
          await api('/api/pair', { code: launchCode });
          await refreshHome(true);
        } catch (err) {
          onNotice(`${err instanceof Error ? err.message : '登録失敗'} RemoteLLM.exe から開き直してください。`);
        }
      }
      const requested = new URL(location.href).searchParams.get('session');
      if (requested && first?.role === 'dev') {
        const found = first.sessions.find(s => s.id === requested);
        if (found) onInitialSession(found);
        else onNotice('このセッションを開く権限がありません。');
      }
    };
    void init();

    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshHome();
    }, 2500);
    const onVisible = () => {
      if (!document.hidden) void refreshHome();
    };
    const onFocus = () => void refreshHome();
    const onOnline = () => void refreshHome(true);
    const onOffline = () => onConnected(false);

    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [onConnected, onInitialSession, onNotice, refreshHome]);

  return { refreshHome };
}
