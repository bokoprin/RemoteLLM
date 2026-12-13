import { useCallback, useEffect, useState } from 'react';
import { ApiError, api } from '../api';
import { startsWork } from '../timeline';
import type { HistoryResponse, SessionEvent, SessionSummary } from '../types';

interface UseSessionHistoryOptions {
  sessionId: string | null;
  activeSessionRef: React.RefObject<SessionSummary | null>;
  historyScrollRef: React.RefObject<HTMLDivElement | null>;
  onConnected: (value: boolean) => void;
  onSessionUpdate: (session: SessionSummary) => void;
  onSignedOut: () => void;
  onMissing: (message: string) => void;
  onNotice: (message: string) => void;
}

export function useSessionHistory({
  sessionId,
  activeSessionRef,
  historyScrollRef,
  onConnected,
  onSessionUpdate,
  onSignedOut,
  onMissing,
  onNotice,
}: UseSessionHistoryOptions) {
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const resetHistory = useCallback(() => {
    setEvents([]);
    setHasOlder(false);
  }, []);

  useEffect(() => {
    if (!sessionId) return;
    const ctrl = new AbortController();
    let sse: EventSource | null = null;

    const appendIncoming = (res: HistoryResponse, isInitial: boolean) => {
      onConnected(true);
      onSessionUpdate(res.session);

      const el = historyScrollRef.current;
      const shouldFollow = isInitial || !el || el.scrollHeight - el.scrollTop - el.clientHeight < 110;

      if (isInitial) {
        setEvents(res.events);
        setHasOlder(res.older);
      } else if (res.events.length > 0) {
        setEvents(prev => {
          const lastSeq = prev.length ? prev[prev.length - 1].seq : -1;
          const firstNew = res.events[0].seq;
          if (firstNew > lastSeq) return [...prev, ...res.events];
          const next = res.events.filter(e => e.seq > lastSeq);
          return next.length ? [...prev, ...next] : prev;
        });
      }

      if (shouldFollow && (res.events.length > 0 || !el)) {
        requestAnimationFrame(() => {
          const box = historyScrollRef.current;
          if (box) box.scrollTop = box.scrollHeight;
        });
      }
    };

    const runLongPoll = async (startSeq: number) => {
      let latestSeq = startSeq;
      while (!ctrl.signal.aborted) {
        try {
          const res = await api<HistoryResponse>(
            `/api/session/${sessionId}/history?after=${latestSeq}&wait`,
            undefined,
            ctrl.signal,
          );
          if (ctrl.signal.aborted) return;
          appendIncoming(res, false);
          if (res.events.length > 0) latestSeq = res.events[res.events.length - 1].seq;
        } catch (err) {
          if (ctrl.signal.aborted) return;
          if (err instanceof ApiError && err.status === 401) {
            onSignedOut();
            return;
          }
          if (err instanceof ApiError && err.status === 404) {
            setEvents([]);
            onMissing(err.message);
            return;
          }
          if (!(err instanceof ApiError && err.status)) onConnected(false);
          await new Promise(r => setTimeout(r, 1500));
        }
      }
    };

    const run = async () => {
      let latestSeq = 0;
      try {
        const initialRes = await api<HistoryResponse>(
          `/api/session/${sessionId}/history`,
          undefined,
          ctrl.signal,
        );
        if (ctrl.signal.aborted) return;
        appendIncoming(initialRes, true);
        if (initialRes.events.length > 0) {
          latestSeq = initialRes.events[initialRes.events.length - 1].seq;
        }
      } catch (err) {
        if (ctrl.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          onSignedOut();
          return;
        }
        if (err instanceof ApiError && err.status === 404) {
          setEvents([]);
          onMissing(err.message);
          return;
        }
        void runLongPoll(0);
        return;
      }

      if (typeof EventSource !== 'undefined') {
        let fellBack = false;
        const source = new EventSource(`/api/session/${sessionId}/stream?after=${latestSeq}`);
        sse = source;
        source.onmessage = ev => {
          if (ctrl.signal.aborted) return;
          try {
            const payload = JSON.parse(ev.data) as HistoryResponse;
            appendIncoming(payload, false);
            if (payload.events.length > 0) {
              latestSeq = payload.events[payload.events.length - 1].seq;
            }
          } catch { /* Ignore malformed frame. */ }
        };
        source.onerror = () => {
          if (ctrl.signal.aborted || fellBack) return;
          fellBack = true;
          source.close();
          sse = null;
          void runLongPoll(latestSeq);
        };
        return;
      }

      void runLongPoll(latestSeq);
    };

    void run();
    return () => {
      ctrl.abort();
      sse?.close();
    };
  }, [historyScrollRef, onConnected, onMissing, onSessionUpdate, onSignedOut, sessionId]);

  const loadOlder = useCallback(
    async (throughWorkStart = false) => {
      const current = activeSessionRef.current;
      if (!current || !events.length || loadingOlder) return;
      const session = current.id;
      let before = events[0].seq;
      setLoadingOlder(true);
      try {
        const box = historyScrollRef.current;
        const pages: SessionEvent[][] = [];
        let older: boolean;
        do {
          const result = await api<HistoryResponse>(`/api/session/${session}/history?before=${before}`);
          if (activeSessionRef.current?.id !== session) return;
          if (!result.events.length) {
            older = false;
            break;
          }
          let boundary = throughWorkStart ? result.events.map(startsWork).lastIndexOf(true) : -1;
          if (
            boundary > 0 &&
            result.events[boundary].kind === 'state' &&
            result.events[boundary - 1].kind === 'instruction' &&
            startsWork(result.events[boundary - 1])
          ) {
            boundary--;
          }
          pages.push(boundary > 0 ? result.events.slice(boundary) : result.events);
          older = result.older || boundary > 0;
          if (!throughWorkStart || boundary >= 0) break;
          before = result.events[0].seq;
        } while (older);
        const prevHeight = box?.scrollHeight ?? 0;
        const earlier = pages.reverse().flat();
        setEvents(prev => [...earlier, ...prev]);
        setHasOlder(older);
        requestAnimationFrame(() => {
          if (box) box.scrollTop += box.scrollHeight - prevHeight;
        });
      } catch (err) {
        onNotice(err instanceof Error ? err.message : '履歴の読み込みに失敗しました。');
      } finally {
        setLoadingOlder(false);
      }
    },
    [activeSessionRef, events, historyScrollRef, loadingOlder, onNotice],
  );

  return { events, hasOlder, loadingOlder, loadOlder, resetHistory };
}
