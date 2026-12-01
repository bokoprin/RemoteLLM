import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  FileDiff,
  FolderOpen,
  FolderTree,
  Image as ImageIcon,
  Layers,
  MoreVertical,
  PanelLeft,
  Power,
  SlidersHorizontal,
} from 'lucide-react';
import {
  ApiError,
  BUSY_STATES,
  DISPATCH_TIMING,
  SESSION_STATES,
  api,
  deriveTitle,
  formatRelativeTime,
  mutate,
  takeLauncherCode,
} from './api';
import type {
  DispatchMode,
  HistoryResponse,
  HomeResponse,
  ImageAttachment,
  SessionEvent,
  SessionKind,
  SessionSummary,
} from './types';
import { Sidebar } from './components/Sidebar';
import { MarkdownView } from './components/MarkdownView';
import { ActivityGroup } from './components/ActivityGroup';
import { buildTimeline, startsWork } from './timeline';
import { MOBILE_SIDEBAR, useSidebarSwipe } from './useSidebarSwipe';
import { RightPanel, type RightPanelTab } from './components/RightPanel';
import { Composer } from './components/Composer';
import { ApprovalCard } from './components/ApprovalCard';
import { DeviceSettingsModal, GpuPowerModal, ManageProjectModal, PresetModal, SessionSettingsModal } from './components/Modals';
import { ProjectExplorer } from './components/ProjectExplorer';
import { PairView, PowerView } from './components/AuthPowerViews';

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('画像の読み込みに失敗しました。'));
    reader.readAsDataURL(file);
  });
}

function MessageCopyButton({ text, onNotice }: { text: string; onNotice: (msg: string) => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="ag-icon-btn"
      title="コピー"
      aria-label="メッセージをコピー"
      onClick={() => {
        navigator.clipboard.writeText(text).then(
          () => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
          },
          () => onNotice('クリップボードを利用できません。'),
        );
      }}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

export function App() {
  const [home, setHome] = useState<HomeResponse | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [connected, setConnected] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const [mode, setMode] = useState<SessionKind>(() => (localStorage.getItem('ag-mode') === 'chat' ? 'chat' : 'coding'));
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const shellRef = useRef<HTMLDivElement | null>(null);
  useSidebarSwipe(shellRef, home?.role === 'dev', sidebarOpen, setSidebarOpen);
  const [rightTab, setRightTab] = useState<RightPanelTab | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<SessionSummary | null>(null);
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const [navHistory, setNavHistory] = useState<(string | null)[]>([null]);
  const [navIndex, setNavIndex] = useState(0);

  const [draft, setDraft] = useState('');
  const [welcomeDraft, setWelcomeDraft] = useState('');
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [selectedModel, setSelectedModel] = useState<{ provider: string; id: string } | null>(null);
  const [welcomeWebSearch, setWelcomeWebSearch] = useState(false);
  const [welcomeSystemPrompt, setWelcomeSystemPrompt] = useState('');
  const [dispatchMode, setDispatchMode] = useState<DispatchMode>('start');
  const [mutating, setMutating] = useState(false);

  const [manageOpen, setManageOpen] = useState(false);
  const [sessionModalOpen, setSessionModalOpen] = useState(false);
  const [presetModalOpen, setPresetModalOpen] = useState(false);
  const [gpuModalOpen, setGpuModalOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const historyScrollRef = useRef<HTMLDivElement | null>(null);
  const welcomeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const chatInputRef = useRef<HTMLTextAreaElement | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const activeSessionRef = useRef<SessionSummary | null>(null);
  activeSessionRef.current = activeSession;

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(null), 8500);
  }, []);

  const syncSessionUrl = useCallback((id: string | null) => {
    const url = new URL(location.href);
    if (id) url.searchParams.set('session', id);
    else url.searchParams.delete('session');
    history.replaceState(null, '', url);
  }, []);

  const clearImages = useCallback(() => {
    setImages(prev => {
      for (const img of prev) URL.revokeObjectURL(img.previewUrl);
      return [];
    });
  }, []);

  const addImages = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      for (const file of list) {
        if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
          showNotice('PNG / JPEG / WebP / GIF 画像のみ添付できます。');
          continue;
        }
        if (file.size > 6_000_000) {
          showNotice('1 枚あたり 6 MB 以下の画像を選択してください。');
          continue;
        }
        try {
          const data = await readFileAsBase64(file);
          const previewUrl = URL.createObjectURL(file);
          setImages(prev => {
            if (prev.length >= 4) {
              URL.revokeObjectURL(previewUrl);
              showNotice('画像は一度に 4 枚まで添付できます。');
              return prev;
            }
            return [
              ...prev,
              {
                id: crypto.randomUUID(),
                name: file.name || 'image.png',
                mimeType: file.type,
                data,
                previewUrl,
              },
            ];
          });
        } catch (err) {
          showNotice(err instanceof Error ? err.message : '画像の読み込みに失敗しました。');
        }
      }
    },
    [showNotice],
  );

  const removeImage = useCallback((id: string) => {
    setImages(prev => {
      const target = prev.find(i => i.id === id);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter(i => i.id !== id);
    });
  }, []);

  const refreshHome = useCallback(async () => {
    try {
      const data = await api<HomeResponse>('/api/home');
      setHome(data);
      setSignedOut(false);
      setConnected(true);

      if (data.role === 'dev') {
        setSelectedModel(prev => prev ?? (data.models?.[0] ? { provider: data.models[0].provider, id: data.models[0].id } : null));
        setActiveProjectId(prev => {
          if (prev && data.projects.some(p => p.id === prev)) return prev;
          return data.projects[0]?.id ?? null;
        });

        const cur = activeSessionRef.current;
        if (cur) {
          const updated = data.sessions.find(s => s.id === cur.id);
          if (!updated) {
            setActiveSession(null);
            setEvents([]);
            syncSessionUrl(null);
          } else if (updated.updated >= cur.updated) {
            setActiveSession(updated);
          }
        }
      }
      return data;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setSignedOut(true);
        setHome(null);
        setActiveSession(null);
        setEvents([]);
        setConnected(true);
      } else {
        setConnected(false);
        if (err instanceof ApiError && err.status) showNotice(err.message);
      }
      return null;
    }
  }, [showNotice, syncSessionUrl]);

  useEffect(() => {
    let alive = true;
    const init = async () => {
      const launchCode = takeLauncherCode();
      const first = await refreshHome();
      if (!alive) return;
      if (launchCode && !first?.manage) {
        try {
          await api('/api/pair', { code: launchCode });
          await refreshHome();
        } catch (err) {
          showNotice(`${err instanceof Error ? err.message : '登録失敗'} RemoteLLM.exe から開き直してください。`);
        }
      }
      const requested = new URL(location.href).searchParams.get('session');
      if (requested && first?.role === 'dev') {
        const found = first.sessions.find(s => s.id === requested);
        if (found) {
          setActiveSession(found);
          setActiveProjectId(found.project);
          if (found.archived) setShowArchived(true);
        } else {
          showNotice('このセッションを開く権限がありません。');
        }
      }
    };
    void init();

    const timer = window.setInterval(() => {
      void refreshHome();
    }, 2000);
    const onFocus = () => void refreshHome();
    const onOnline = () => void refreshHome();
    const onOffline = () => setConnected(false);

    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [refreshHome, showNotice]);

  const sessionId = activeSession?.id ?? null;
  useEffect(() => {
    if (!sessionId) return;
    const ctrl = new AbortController();
    let initial = true;
    let latestSeq = 0;

    const run = async () => {
      while (!ctrl.signal.aborted) {
        try {
          const suffix = initial ? '' : `?after=${latestSeq}&wait`;
          const res = await api<HistoryResponse>(`/api/session/${sessionId}/history${suffix}`, undefined, ctrl.signal);
          if (ctrl.signal.aborted) return;
          setConnected(true);
          setActiveSession(prev => (!prev || res.session.updated >= prev.updated ? res.session : prev));

          const el = historyScrollRef.current;
          const shouldFollow = initial || !el || el.scrollHeight - el.scrollTop - el.clientHeight < 110;

          if (initial) {
            setEvents(res.events);
            setHasOlder(res.older);
          } else if (res.events.length > 0) {
            setEvents(prev => {
              const seen = new Set(prev.map(e => e.seq));
              const next = res.events.filter(e => !seen.has(e.seq));
              return next.length ? [...prev, ...next] : prev;
            });
          }

          if (res.events.length > 0) {
            latestSeq = res.events[res.events.length - 1].seq;
          }
          initial = false;

          if (shouldFollow) {
            requestAnimationFrame(() => {
              const box = historyScrollRef.current;
              if (box) box.scrollTop = box.scrollHeight;
            });
          }
        } catch (err) {
          if (ctrl.signal.aborted) return;
          if (err instanceof ApiError && err.status === 401) {
            setSignedOut(true);
            setHome(null);
            setActiveSession(null);
            return;
          }
          if (err instanceof ApiError && err.status === 404) {
            setActiveSession(null);
            setEvents([]);
            syncSessionUrl(null);
            showNotice(err.message);
            return;
          }
          if (!(err instanceof ApiError && err.status)) setConnected(false);
          await new Promise(r => setTimeout(r, 1500));
        }
      }
    };

    void run();
    return () => ctrl.abort();
  }, [sessionId, showNotice, syncSessionUrl]);

  const availableModes = useMemo<DispatchMode[]>(() => {
    if (!activeSession) return ['start'];
    if (BUSY_STATES.has(activeSession.state)) {
      return activeSession.canQueue ? ['steer', 'follow_up'] : [];
    }
    return ['start'];
  }, [activeSession]);

  useEffect(() => {
    if (!availableModes.includes(dispatchMode)) {
      setDispatchMode(availableModes[0] ?? 'start');
    }
  }, [availableModes, dispatchMode]);

  const navigateTo = useCallback(
    (targetSession: SessionSummary | null, projectOverride?: string) => {
      const nextId = targetSession?.id ?? null;
      setNavHistory(prev => {
        const sliced = prev.slice(0, navIndex + 1);
        if (sliced[sliced.length - 1] === nextId) return sliced;
        return [...sliced, nextId];
      });
      setNavIndex(prev => {
        const sliced = navHistory.slice(0, prev + 1);
        return sliced[sliced.length - 1] === nextId ? prev : sliced.length;
      });
      clearImages();
      if (targetSession) {
        setMode(targetSession.kind);
        localStorage.setItem('ag-mode', targetSession.kind);
        if (targetSession.project) setActiveProjectId(targetSession.project);
        setActiveSession(targetSession);
        setEvents([]);
        setHasOlder(false);
        if (targetSession.kind === 'chat' && (rightTab === 'files' || rightTab === 'review')) setRightTab(null);
        if (targetSession.archived) setShowArchived(true);
        syncSessionUrl(targetSession.id);
      } else {
        if (projectOverride) setActiveProjectId(projectOverride);
        setActiveSession(null);
        setEvents([]);
        setHasOlder(false);
        if (rightTab === 'review' || rightTab === 'context') setRightTab(null);
        syncSessionUrl(null);
      }
      if (window.matchMedia(MOBILE_SIDEBAR).matches) setSidebarOpen(false);
    },
    [clearImages, navHistory, navIndex, rightTab, syncSessionUrl],
  );

  const stepHistory = (delta: number) => {
    const nextIdx = navIndex + delta;
    if (nextIdx < 0 || nextIdx >= navHistory.length || !home) return;
    setNavIndex(nextIdx);
    const id = navHistory[nextIdx];
    clearImages();
    if (!id) {
      setActiveSession(null);
      setEvents([]);
      if (rightTab === 'review' || rightTab === 'context') setRightTab(null);
      syncSessionUrl(null);
    } else {
      const found = home.sessions.find(s => s.id === id);
      if (found) {
        setActiveProjectId(found.project);
        setActiveSession(found);
        setEvents([]);
        syncSessionUrl(found.id);
      }
    }
  };

  const runAction = async (fn: () => Promise<void>) => {
    if (mutating) return;
    setMutating(true);
    try {
      await fn();
    } catch (err) {
      showNotice(err instanceof Error ? err.message : '操作に失敗しました。');
    } finally {
      setMutating(false);
    }
  };

  const openProject = (projectId: string) => {
    setManageOpen(false);
    navigateTo(null, projectId);
  };

  const registerFolder = async (route: string, data: Record<string, unknown>) => {
    const result = await mutate<{ target: string }>(
      route, data,
      () => showNotice('同じ要求はすでに受け付けられています。'),
      () => setConnected(false),
    );
    openProject(result.target);
    await refreshHome();
  };

  const handleLoadOlder = async (throughWorkStart = false) => {
    if (!activeSession || !events.length || loadingOlder) return;
    const session = activeSession.id;
    let before = events[0].seq;
    setLoadingOlder(true);
    try {
      const box = historyScrollRef.current;
      const pages: SessionEvent[][] = [];
      let older: boolean;
      do {
        const result = await api<HistoryResponse>(`/api/session/${session}/history?before=${before}`);
        if (activeSessionRef.current?.id !== session) return;
        if (!result.events.length) { older = false; break; }
        let boundary = throughWorkStart
          ? result.events.map(startsWork).lastIndexOf(true) : -1;
        if (boundary > 0 && result.events[boundary].kind === 'state' &&
            result.events[boundary - 1].kind === 'instruction' && startsWork(result.events[boundary - 1])) boundary--;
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
      showNotice(err instanceof Error ? err.message : '履歴の読み込みに失敗しました。');
    } finally {
      setLoadingOlder(false);
    }
  };

  const state = activeSession?.state ?? null;
  const timeline = useMemo(() => buildTimeline(events, state), [events, state]);
  const firstActivity = timeline.find(item => item.kind === 'activity');
  const liveActivity = timeline.find(item => item.kind === 'activity' && item.active);
  const expandEarlier = (key: string, startedAt: string | null) => hasOlder && !startedAt && firstActivity?.key === key
    ? () => { void handleLoadOlder(true); } : undefined;

  if (signedOut) {
    return (
      <>
        {notice && (
          <div className="ag-toast" role="alert">
            {notice}
          </div>
        )}
        <PairView
          onPair={async code => {
            await runAction(async () => {
              await api('/api/pair', { code });
              await refreshHome();
            });
          }}
        />
      </>
    );
  }

  if (!home) {
    return (
      <div className="ag-center-screen">
        <p className="ag-muted">RemoteLLM を読み込み中...</p>
      </div>
    );
  }

  if (home.role === 'wake') {
    return (
      <>
        {notice && (
          <div className="ag-toast" role="alert">
            {notice}
          </div>
        )}
        <PowerView
          home={home}
          connected={connected}
          onStartPower={() =>
            runAction(async () => {
              await mutate(
                '/api/power/start',
                { confirm: true },
                () => showNotice('同じ要求はすでに受け付けられています。'),
                () => setConnected(false),
              );
              await refreshHome();
            })
          }
          onOpenSettings={() => setSettingsOpen(true)}
        />
        <GpuPowerModal
        open={gpuModalOpen}
        power={home.power}
        canControl={home.control}
        canShutdown={Boolean(home.gpuCanShutdown)}
        onClose={() => setGpuModalOpen(false)}
        onRefresh={async () => {
          await runAction(async () => {
            await api('/api/power/refresh', {});
            await refreshHome();
          });
        }}
        onStart={async () => {
          await runAction(async () => {
            await mutate(
              '/api/power/start',
              { confirm: true },
              () => showNotice('同じ要求はすでに受け付けられています。'),
              () => setConnected(false),
            );
            await refreshHome();
          });
        }}
        onStop={async () => {
          await runAction(async () => {
            await mutate(
              '/api/power/stop',
              { confirm: true },
              () => showNotice('同じ要求はすでに受け付けられています。'),
              () => setConnected(false),
            );
            await refreshHome();
          });
        }}
      />

      <DeviceSettingsModal
          open={settingsOpen}
          home={home}
          onClose={() => setSettingsOpen(false)}
          onRefresh={async () => {
            await refreshHome();
          }}
          onSignout={async () => {
            await api('/api/signout', {});
            localStorage.removeItem('last-request');
            setSettingsOpen(false);
            setSignedOut(true);
            setHome(null);
          }}
          onNotice={showNotice}
        />
      </>
    );
  }

  const models = home.models ?? [];
  const activeProject = home.projects.find(p => p.id === activeProjectId) ?? null;
  const activeBusy = Boolean(activeSession && BUSY_STATES.has(activeSession.state));
  const sendDisabled =
    !connected ||
    !home.control ||
    mutating ||
    !activeSession ||
    activeSession.archived ||
    (activeSession.unresolved && !activeBusy) ||
    availableModes.length === 0;

  const welcomeProvider = selectedModel?.provider ?? models[0]?.provider ?? 'default';
  const welcomeModelId = selectedModel?.id ?? models[0]?.id ?? 'Pi Default';

  const insertReference = (refText: string) => {
    if (activeSession) {
      setDraft(prev => prev + refText);
      requestAnimationFrame(() => chatInputRef.current?.focus());
    } else {
      setWelcomeDraft(prev => prev + refText);
      requestAnimationFrame(() => welcomeInputRef.current?.focus());
    }
  };

  return (
    <div className="ag-shell" ref={shellRef}>
      {notice && (
        <div className="ag-toast" role="alert">
          {notice}
        </div>
      )}

      {sidebarOpen && (
        <div
          className="ag-sidebar-backdrop"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}

      <Sidebar
        home={home}
        mode={mode}
        onChangeMode={nextMode => {
          setMode(nextMode);
          localStorage.setItem('ag-mode', nextMode);
          if (nextMode === 'chat') setRightTab(prev => (prev === 'context' ? prev : null));
          navigateTo(null);
          requestAnimationFrame(() => welcomeInputRef.current?.focus());
        }}
        open={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen(v => !v)}
        canBack={navIndex > 0}
        canForward={navIndex < navHistory.length - 1}
        onBack={() => stepHistory(-1)}
        onForward={() => stepHistory(1)}
        activeProjectId={activeProjectId}
        activeSessionId={activeSession?.id ?? null}
        showArchived={showArchived}
        onToggleArchived={() => setShowArchived(v => !v)}
        onSelectProject={id => setActiveProjectId(id)}
        onNewConversation={projId => {
          navigateTo(null, projId);
          requestAnimationFrame(() => welcomeInputRef.current?.focus());
        }}
        onSelectSession={s => navigateTo(s)}
        onTogglePin={s => {
          void runAction(async () => {
            await mutate(
              `/api/session/${s.id}/metadata`,
              { title: s.title, archived: s.archived, pinned: !s.pinned },
              () => showNotice('同じ要求はすでに受け付けられています。'),
              () => setConnected(false),
            );
            await refreshHome();
          });
        }}
        onDeleteSession={s => {
          if (!confirm(`「${s.title}」を削除しますか？`)) return;
          void runAction(async () => {
            await mutate(
              `/api/session/${s.id}/delete`,
              {},
              () => showNotice('同じ要求はすでに受け付けられています。'),
              () => setConnected(false),
            );
            if (activeSession?.id === s.id) navigateTo(null);
            await refreshHome();
          });
        }}
        onOpenManage={() => setManageOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenGpuPower={() => setGpuModalOpen(true)}
        connected={connected}
      />

      <main className="ag-main">
        <header className="ag-header">
          <div className="ag-header-left">
            {!sidebarOpen && (
              <button
                type="button"
                className="ag-icon-btn"
                onClick={() => setSidebarOpen(true)}
                title="サイドバーを開く"
                aria-label="サイドバーを開く"
              >
                <PanelLeft size={16} />
              </button>
            )}
            <div className="ag-breadcrumb">
              <span className="ag-crumb-project">
                {activeSession
                  ? activeSession.kind === 'chat'
                    ? 'Chat'
                    : (home.projects.find(p => p.id === activeSession.project)?.name ?? 'Coding')
                  : mode === 'chat'
                    ? 'Chat'
                    : (activeProject?.name ?? 'Coding')}
              </span>
              <span className="ag-crumb-sep">/</span>
              <h1 className="ag-crumb-title">
                {activeSession ? activeSession.title : mode === 'chat' ? 'New Chat' : 'New Conversation'}
              </h1>
              {activeSession && (
                <span className={`ag-state-pill state-${activeSession.state}`} role="status">
                  {SESSION_STATES[activeSession.state] ?? activeSession.state}
                </span>
              )}
            </div>
          </div>

          <div className="ag-header-right">
            {(activeSession ? activeSession.kind === 'coding' : mode === 'coding') && (activeProject || activeSession) && (
              <button
                type="button"
                className={`ag-icon-btn${rightTab === 'files' ? ' is-active' : ''}`}
                onClick={() => setRightTab(prev => (prev === 'files' ? null : 'files'))}
                title="プロジェクト内ファイル"
                aria-label="プロジェクト内ファイル"
              >
                <FolderTree size={16} />
              </button>
            )}
            {activeSession && (
              <>
                <button
                  type="button"
                  className={`ag-icon-btn${rightTab === 'context' ? ' is-active' : ''}`}
                  onClick={() => setRightTab(prev => (prev === 'context' ? null : 'context'))}
                  title="コンテキスト使用量"
                  aria-label="コンテキスト使用量"
                >
                  <Layers size={16} />
                </button>
                {activeSession.kind === 'coding' && (
                  <button
                    type="button"
                    className={`ag-icon-btn${rightTab === 'review' ? ' is-active' : ''}`}
                    onClick={() => setRightTab(prev => (prev === 'review' ? null : 'review'))}
                    title="変更レビューを開閉"
                    aria-label="変更レビュー"
                  >
                    <FileDiff size={16} />
                  </button>
                )}
                <button
                  type="button"
                  className="ag-icon-btn"
                  onClick={() => setSessionModalOpen(true)}
                  disabled={!connected || !home.control}
                  title="セッション設定"
                  aria-label="セッション設定"
                >
                  <MoreVertical size={16} />
                </button>
              </>
            )}
            {home.power && (
              <button
                type="button"
                className="ag-icon-btn"
                onClick={() => setGpuModalOpen(true)}
                title="GPU サーバー電源・状態"
                aria-label="GPU サーバー電源・状態"
              >
                <Power size={15} />
              </button>
            )}
            <button
              type="button"
              className="ag-icon-btn"
              onClick={() => setSettingsOpen(true)}
              title="端末設定"
              aria-label="端末設定"
            >
              <SlidersHorizontal size={15} />
            </button>
          </div>
        </header>

        <div className="ag-workspace-body">
          <section className="ag-chat-column">
            {!activeSession ? (
              <div className="ag-welcome">
                <div className="ag-welcome-inner">
                  {mode === 'coding' && (
                    <div className="ag-welcome-hero">
                      <div className="ag-welcome-pill">
                        <FolderOpen size={14} />
                        <span>{activeProject ? `${activeProject.name} · ${activeProject.path}` : 'プロジェクト未登録'}</span>
                      </div>
                      {!activeProject && home.manage && (
                        <button type="button" className="ag-btn-primary" onClick={() => setManageOpen(true)}>
                          プロジェクトを追加・作成
                        </button>
                      )}
                    </div>
                  )}

                  {(mode === 'chat' || activeProject) && home.control && (
                    <Composer
                      textareaRef={welcomeInputRef}
                      value={welcomeDraft}
                      onChange={setWelcomeDraft}
                      images={images}
                      onAddImages={files => void addImages(files)}
                      onRemoveImage={removeImage}
                      disabled={!connected || mutating}
                      models={models}
                      selectedProvider={welcomeProvider}
                      selectedModelId={welcomeModelId}
                      onChangeModel={(provider, id) => setSelectedModel({ provider, id })}
                      webSearch={welcomeWebSearch}
                      onToggleWebSearch={() => setWelcomeWebSearch(v => !v)}
                      hasSystemPrompt={Boolean(welcomeSystemPrompt.trim())}
                      onOpenPresets={() => setPresetModalOpen(true)}
                      placeholder={mode === 'chat' ? 'メッセージを入力...' : '作業内容を指示...'}
                      onSubmit={() => {
                        const text = welcomeDraft;
                        if (!text.trim() && images.length === 0) return;
                        if (mode === 'coding' && !activeProject) return;
                        const payloadImages = images.map(({ mimeType, data }) => ({ mimeType, data }));
                        const titleText = text.trim() ? deriveTitle(text) : '画像についての質問';
                        void runAction(async () => {
                          const created = await mutate<{ target: string }>(
                            '/api/session',
                            {
                              kind: mode,
                              ...(mode === 'coding' && activeProject ? { project: activeProject.id } : {}),
                              title: titleText,
                              autoTitle: true,
                              webSearch: welcomeWebSearch,
                              systemPrompt: welcomeSystemPrompt,
                              ...(models.length ? { provider: welcomeProvider, model: welcomeModelId } : {}),
                            },
                            () => showNotice('同じ要求はすでに受け付けられています。'),
                            () => setConnected(false),
                          );
                          await mutate(
                            `/api/session/${created.target}/instruction`,
                            {
                              text: text.trim() || '添付画像を確認してください。',
                              mode: 'start',
                              run: null,
                              ...(payloadImages.length ? { images: payloadImages } : {}),
                            },
                            () => showNotice('同じ要求はすでに受け付けられています。'),
                            () => setConnected(false),
                          );
                          setWelcomeDraft('');
                          clearImages();
                          const updatedHome = await refreshHome();
                          const createdSession = updatedHome?.sessions.find(s => s.id === created.target);
                          if (createdSession) navigateTo(createdSession);
                        });
                      }}
                    />
                  )}
                </div>
              </div>
            ) : (
              <>
                <div ref={historyScrollRef} className="ag-history" tabIndex={0} aria-label="会話・実行履歴">
                  <div className="ag-history-inner">
                    {hasOlder && (
                      <button
                        type="button"
                        className="ag-older-btn"
                        disabled={loadingOlder}
                        onClick={() => void handleLoadOlder()}
                      >
                        {loadingOlder ? '読み込み中...' : '以前の履歴を読む'}
                      </button>
                    )}

                    {timeline.map(item => {
                      if (item.kind === 'user') {
                        return (
                          <div key={item.key} className="ag-user-row">
                            <div className="ag-user-bubble">
                              {item.imageCount > 0 && (
                                <div className="ag-user-img-badge">
                                  <ImageIcon size={12} />
                                  <span>画像 {item.imageCount}枚添付</span>
                                </div>
                              )}
                              <div>{item.text}</div>
                            </div>
                          </div>
                        );
                      }
                      if (item.kind === 'activity') {
                        return item.active ? null : <ActivityGroup key={item.key} group={item} onNotice={showNotice}
                          onExpandEarlier={expandEarlier(item.key, item.startedAt)} loadingEarlier={loadingOlder} />;
                      }
                      return (
                        <article key={item.key} className="ag-assistant-turn">
                          {item.streaming ? (
                            <div className="ag-stream-text">{item.text}</div>
                          ) : (
                            <MarkdownView text={item.text} onNotice={showNotice} />
                          )}
                          {!item.streaming && (
                            <div className="ag-turn-footer">
                              <MessageCopyButton text={item.text} onNotice={showNotice} />
                              <span className="ag-turn-time">{formatRelativeTime(item.time)}</span>
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </div>

                {liveActivity?.kind === 'activity' && (
                  <div className="ag-current-work" aria-label="現在の作業">
                    <ActivityGroup key={activeSession.run ?? liveActivity.key} group={liveActivity}
                      metrics={activeSession.metrics}
                      streaming={timeline.some(item => item.kind === 'assistant' && item.streaming)} onNotice={showNotice}
                      onExpandEarlier={expandEarlier(liveActivity.key, liveActivity.startedAt)} loadingEarlier={loadingOlder} />
                  </div>
                )}
                {activeSession.unresolved && !activeBusy && (
                  <div className="ag-current-work ag-cleanup-status">
                    <span>
                      {activeSession.cleanupPending
                        ? '子プロセスの終了を待っています。確認後に次の指示を送れます。'
                        : '残存プロセスの確認が済むまで再開できません。'}
                    </span>
                    {!activeSession.cleanupPending && home.control && (
                      <button
                        type="button"
                        className="ag-btn-secondary ag-recover-btn"
                        disabled={!connected || mutating}
                        onClick={() => {
                          if (!confirm('残存プロセスが無いことを確認してセッションのロックを解除しますか？')) return;
                          void runAction(async () => {
                            await mutate(
                              `/api/session/${activeSession.id}/recover`,
                              { confirm: true },
                              () => showNotice('同じ要求はすでに受け付けられています。'),
                              () => setConnected(false),
                            );
                            await refreshHome();
                          });
                        }}
                      >
                        ロック解除
                      </button>
                    )}
                  </div>
                )}
                {activeSession.pending && (
                  <div className="ag-approval-wrap">
                    <ApprovalCard
                      dialog={activeSession.pending}
                      canControl={home.control}
                      busy={mutating}
                      onRespond={payload =>
                        runAction(async () => {
                          await mutate(
                            `/api/session/${activeSession.id}/answer`,
                            { dialog: activeSession.pending!.id, ...payload },
                            () => showNotice('同じ要求はすでに受け付けられています。'),
                            () => setConnected(false),
                          );
                          await refreshHome();
                        })
                      }
                    />
                  </div>
                )}

                <div className="ag-composer-wrap">
                  <Composer
                    textareaRef={chatInputRef}
                    value={draft}
                    onChange={setDraft}
                    images={images}
                    onAddImages={files => void addImages(files)}
                    onRemoveImage={removeImage}
                    disabled={sendDisabled}
                    canStop={activeBusy && home.control}
                    stopDisabled={!connected || mutating || activeSession.state === 'stopping'}
                    models={models}
                    selectedProvider={activeSession.provider}
                    selectedModelId={activeSession.model}
                    modelLocked={activeBusy || !connected || !home.control || mutating}
                    webSearch={activeSession.webSearch}
                    webSearchLocked={activeBusy || !connected || !home.control || mutating}
                    onToggleWebSearch={() => {
                      void runAction(async () => {
                        await mutate(
                          `/api/session/${activeSession.id}/metadata`,
                          {
                            title: activeSession.title,
                            archived: activeSession.archived,
                            webSearch: !activeSession.webSearch,
                          },
                          () => showNotice('同じ要求はすでに受け付けられています。'),
                          () => setConnected(false),
                        );
                        await refreshHome();
                      });
                    }}
                    hasSystemPrompt={Boolean(activeSession.systemPrompt?.trim())}
                    onOpenPresets={() => setPresetModalOpen(true)}
                    onChangeModel={(provider, model) => {
                      void runAction(async () => {
                        await mutate(
                          `/api/session/${activeSession.id}/metadata`,
                          {
                            title: activeSession.title,
                            archived: activeSession.archived,
                            provider,
                            model,
                          },
                          () => showNotice('同じ要求はすでに受け付けられています。'),
                          () => setConnected(false),
                        );
                        await refreshHome();
                      });
                    }}
                    dispatchMode={dispatchMode}
                    availableModes={availableModes}
                    onChangeDispatchMode={setDispatchMode}
                    stats={activeSession.stats}
                    onOpenContext={() => setRightTab(prev => (prev === 'context' ? null : 'context'))}
                    placeholder={activeSession.kind === 'chat' ? 'メッセージを入力...' : '作業内容を指示...'}
                    onStop={() => {
                      void runAction(async () => {
                        await mutate(
                          `/api/session/${activeSession.id}/stop`,
                          { run: activeSession.run },
                          () => showNotice('同じ要求はすでに受け付けられています。'),
                          () => setConnected(false),
                        );
                        await refreshHome();
                      });
                    }}
                    onSubmit={() => {
                      const text = draft;
                      if (!text.trim() && images.length === 0) return;
                      const payloadImages = images.map(({ mimeType, data }) => ({ mimeType, data }));
                      void runAction(async () => {
                        await mutate(
                          `/api/session/${activeSession.id}/instruction`,
                          {
                            text: text.trim() || '添付画像を確認してください。',
                            mode: dispatchMode,
                            run: activeSession.run,
                            ...(payloadImages.length ? { images: payloadImages } : {}),
                          },
                          () => showNotice('同じ要求はすでに受け付けられています。'),
                          () => setConnected(false),
                        );
                        setDraft('');
                        clearImages();
                        await refreshHome();
                      });
                    }}
                  />
                </div>
              </>
            )}
          </section>

          {rightTab && (
            <RightPanel
              tab={rightTab}
              onChangeTab={setRightTab}
              projectId={activeSession?.project ?? activeProjectId}
              session={activeSession}
              canControl={home.control}
              onCompact={async () => {
                if (!activeSession) return;
                await runAction(async () => {
                  await mutate(
                    `/api/session/${activeSession.id}/compact`,
                    {},
                    () => showNotice('同じ要求はすでに受け付けられています。'),
                    () => setConnected(false),
                  );
                  await refreshHome();
                });
              }}
              onInsertReference={insertReference}
              onClose={() => setRightTab(null)}
            />
          )}
        </div>
      </main>

      {manageOpen && !home.manage && home.projectCreationRoot && (
        <ProjectExplorer
          root={home.projectCreationRoot}
          onClose={() => setManageOpen(false)}
          onOpen={openProject}
          onRegister={folder => registerFolder('/api/project/register-folder', { folder })}
          onCreate={(folder, name) => registerFolder('/api/project/create', { folder, name })}
        />
      )}

      <ManageProjectModal
        open={manageOpen && home.manage}
        activeProjectId={activeProjectId}
        onClose={() => setManageOpen(false)}
        onRegister={async (path, name, create) => {
          await runAction(async () => {
            await registerFolder('/api/project/register', { path, name, create });
            requestAnimationFrame(() => welcomeInputRef.current?.focus());
          });
        }}
        onRemove={async projectId => {
          await runAction(async () => {
            await mutate(
              '/api/project/remove',
              { project: projectId, confirm: true },
              () => showNotice('同じ要求はすでに受け付けられています。'),
              () => setConnected(false),
            );
            setManageOpen(false);
            navigateTo(null);
            await refreshHome();
          });
        }}
      />

      <SessionSettingsModal
        open={sessionModalOpen}
        session={activeSession}
        onClose={() => setSessionModalOpen(false)}
        onSave={async (title, archived, pinned, systemPrompt) => {
          if (!activeSession) return;
          await runAction(async () => {
            await mutate(
              `/api/session/${activeSession.id}/metadata`,
              { title, archived, pinned, systemPrompt },
              () => showNotice('同じ要求はすでに受け付けられています。'),
              () => setConnected(false),
            );
            setSessionModalOpen(false);
            await refreshHome();
          });
        }}
        onDelete={async () => {
          if (!activeSession) return;
          await runAction(async () => {
            await mutate(
              `/api/session/${activeSession.id}/delete`,
              {},
              () => showNotice('同じ要求はすでに受け付けられています。'),
              () => setConnected(false),
            );
            setSessionModalOpen(false);
            navigateTo(null);
            await refreshHome();
          });
        }}
      />

      <PresetModal
        open={presetModalOpen}
        presets={home.presets ?? []}
        currentPrompt={activeSession ? (activeSession.systemPrompt ?? '') : welcomeSystemPrompt}
        locked={Boolean(activeSession && activeBusy)}
        onClose={() => setPresetModalOpen(false)}
        onApplyPrompt={async prompt => {
          if (!activeSession) {
            setWelcomeSystemPrompt(prompt);
            return;
          }
          await runAction(async () => {
            await mutate(
              `/api/session/${activeSession.id}/metadata`,
              {
                title: activeSession.title,
                archived: activeSession.archived,
                systemPrompt: prompt,
              },
              () => showNotice('同じ要求はすでに受け付けられています。'),
              () => setConnected(false),
            );
            await refreshHome();
          });
        }}
        onSavePresets={async next => {
          await runAction(async () => {
            await mutate(
              '/api/presets',
              { presets: next },
              () => showNotice('同じ要求はすでに受け付けられています。'),
              () => setConnected(false),
            );
            await refreshHome();
          });
        }}
      />

      <GpuPowerModal
        open={gpuModalOpen}
        power={home.power}
        canControl={home.control}
        canShutdown={Boolean(home.gpuCanShutdown)}
        onClose={() => setGpuModalOpen(false)}
        onRefresh={async () => {
          await runAction(async () => {
            await api('/api/power/refresh', {});
            await refreshHome();
          });
        }}
        onStart={async () => {
          await runAction(async () => {
            await mutate(
              '/api/power/start',
              { confirm: true },
              () => showNotice('同じ要求はすでに受け付けられています。'),
              () => setConnected(false),
            );
            await refreshHome();
          });
        }}
        onStop={async () => {
          await runAction(async () => {
            await mutate(
              '/api/power/stop',
              { confirm: true },
              () => showNotice('同じ要求はすでに受け付けられています。'),
              () => setConnected(false),
            );
            await refreshHome();
          });
        }}
      />

      <DeviceSettingsModal
        open={settingsOpen}
        home={home}
        onClose={() => setSettingsOpen(false)}
        onRefresh={async () => {
          await refreshHome();
        }}
        onSignout={async () => {
          await api('/api/signout', {});
          localStorage.removeItem('last-request');
          setSettingsOpen(false);
          setSignedOut(true);
          setHome(null);
          setActiveSession(null);
        }}
        onNotice={showNotice}
      />
    </div>
  );
}
