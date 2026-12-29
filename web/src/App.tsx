import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileDiff,
  FolderOpen,
  FolderTree,
  Layers,
  MoreVertical,
  PanelLeft,
  Power,
  SlidersHorizontal,
} from 'lucide-react';
import { BUSY_STATES, SESSION_STATES, api, deriveTitle, mutate } from './api';
import type { DispatchMode, HomeResponse, SessionKind, SessionSummary } from './types';
import { Sidebar } from './components/Sidebar';
import { ActivityGroup } from './components/ActivityGroup';
import { ChatTimeline } from './components/ChatTimeline';
import { buildTimeline } from './timeline';
import { MOBILE_SIDEBAR, useSidebarSwipe } from './useSidebarSwipe';
import type { RightPanelTab } from './components/RightPanel';
import { Composer } from './components/Composer';
import { ApprovalCard } from './components/ApprovalCard';
import { useImageAttachments } from './hooks/useImageAttachments';
import { useHomePolling } from './hooks/useHomePolling';
import { useSessionHistory } from './hooks/useSessionHistory';

const RightPanel = lazy(() => import('./components/RightPanel').then(m => ({ default: m.RightPanel })));
const ProjectExplorer = lazy(() => import('./components/ProjectExplorer').then(m => ({ default: m.ProjectExplorer })));
const PairView = lazy(() => import('./components/AuthPowerViews').then(m => ({ default: m.PairView })));
const PowerView = lazy(() => import('./components/AuthPowerViews').then(m => ({ default: m.PowerView })));
const ManageProjectModal = lazy(() => import('./components/Modals').then(m => ({ default: m.ManageProjectModal })));
const SessionSettingsModal = lazy(() => import('./components/Modals').then(m => ({ default: m.SessionSettingsModal })));
const PresetModal = lazy(() => import('./components/Modals').then(m => ({ default: m.PresetModal })));
const ModelsModal = lazy(() => import('./components/Modals').then(m => ({ default: m.ModelsModal })));
const GpuPowerModal = lazy(() => import('./components/Modals').then(m => ({ default: m.GpuPowerModal })));
const DeviceSettingsModal = lazy(() => import('./components/Modals').then(m => ({ default: m.DeviceSettingsModal })));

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

  const [navHistory, setNavHistory] = useState<(string | null)[]>([null]);
  const [navIndex, setNavIndex] = useState(0);

  const [draft, setDraft] = useState('');
  const [welcomeDraft, setWelcomeDraft] = useState('');
  const [selectedModel, setSelectedModel] = useState<{ provider: string; id: string } | null>(null);
  const [welcomeWebSearch, setWelcomeWebSearch] = useState(true);
  const [welcomeAutoReview, setWelcomeAutoReview] = useState(false);
  const [welcomeSystemPrompt, setWelcomeSystemPrompt] = useState('');
  const [dispatchMode, setDispatchMode] = useState<DispatchMode>('start');
  const [mutating, setMutating] = useState(false);

  const [manageOpen, setManageOpen] = useState(false);
  const [sessionModalOpen, setSessionModalOpen] = useState(false);
  const [presetModalOpen, setPresetModalOpen] = useState(false);
  const [modelsModalOpen, setModelsModalOpen] = useState(false);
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

  const { images, addImages, removeImage, clearImages } = useImageAttachments(showNotice);

  const handleSignedOut = useCallback(() => {
    setSignedOut(true);
    setHome(null);
    setActiveSession(null);
  }, []);

  const handleHomeData = useCallback((data: HomeResponse) => {
    setHome(data);
    setSignedOut(false);
    if (data.role === 'dev') {
      setSelectedModel(prev => {
        if (prev && data.models?.some(m => m.provider === prev.provider && m.id === prev.id)) {
          return prev;
        }
        return data.models?.[0] ? { provider: data.models[0].provider, id: data.models[0].id } : null;
      });
      setActiveProjectId(prev => {
        if (prev && data.projects.some(p => p.id === prev)) return prev;
        return data.projects[0]?.id ?? null;
      });
    }
  }, []);

  const handleSessionUpdate = useCallback((session: SessionSummary) => {
    setActiveSession(prev => (!prev || session.updated >= prev.updated ? session : prev));
  }, []);

  const handleInitialSession = useCallback((found: SessionSummary) => {
    setActiveSession(found);
    setActiveProjectId(found.project);
    if (found.archived) setShowArchived(true);
  }, []);

  const sessionId = activeSession?.id ?? null;
  const handleSessionMissing = useCallback(
    (msg: string) => {
      setActiveSession(null);
      syncSessionUrl(null);
      if (msg) showNotice(msg);
    },
    [showNotice, syncSessionUrl],
  );

  const { events, hasOlder, loadingOlder, loadOlder, resetHistory } = useSessionHistory({
    sessionId,
    activeSessionRef,
    historyScrollRef,
    onConnected: setConnected,
    onSessionUpdate: handleSessionUpdate,
    onSignedOut: handleSignedOut,
    onMissing: handleSessionMissing,
    onNotice: showNotice,
  });

  const handleSessionRemoved = useCallback(() => {
    setActiveSession(null);
    resetHistory();
    syncSessionUrl(null);
  }, [resetHistory, syncSessionUrl]);

  const { refreshHome } = useHomePolling({
    activeSessionRef,
    onHome: handleHomeData,
    onSignedOut: () => {
      handleSignedOut();
      resetHistory();
    },
    onConnected: setConnected,
    onNotice: showNotice,
    onSessionRemoved: handleSessionRemoved,
    onSessionUpdated: setActiveSession,
    onInitialSession: handleInitialSession,
  });

  const sendMutation = useCallback(
    <T = Record<string, unknown>>(path: string, data: Record<string, unknown>) =>
      mutate<T>(
        path,
        data,
        () => showNotice('同じ要求はすでに受け付けられています。'),
        () => setConnected(false),
      ),
    [showNotice],
  );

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
      resetHistory();
      if (targetSession) {
        setMode(targetSession.kind);
        localStorage.setItem('ag-mode', targetSession.kind);
        if (targetSession.project) setActiveProjectId(targetSession.project);
        setActiveSession(targetSession);
        if (targetSession.kind === 'chat' && (rightTab === 'files' || rightTab === 'review')) setRightTab(null);
        if (targetSession.archived) setShowArchived(true);
        syncSessionUrl(targetSession.id);
      } else {
        if (projectOverride) setActiveProjectId(projectOverride);
        setActiveSession(null);
        if (rightTab === 'review' || rightTab === 'context') setRightTab(null);
        syncSessionUrl(null);
      }
      if (window.matchMedia(MOBILE_SIDEBAR).matches) setSidebarOpen(false);
    },
    [clearImages, navHistory, navIndex, resetHistory, rightTab, syncSessionUrl],
  );

  const stepHistory = useCallback(
    (delta: number) => {
      const nextIdx = navIndex + delta;
      if (nextIdx < 0 || nextIdx >= navHistory.length || !home) return;
      setNavIndex(nextIdx);
      const id = navHistory[nextIdx];
      clearImages();
      resetHistory();
      if (!id) {
        setActiveSession(null);
        if (rightTab === 'review' || rightTab === 'context') setRightTab(null);
        syncSessionUrl(null);
      } else {
        const found = home.sessions.find(s => s.id === id);
        if (found) {
          setActiveProjectId(found.project);
          setActiveSession(found);
          syncSessionUrl(found.id);
        }
      }
    },
    [clearImages, home, navHistory, navIndex, resetHistory, rightTab, syncSessionUrl],
  );

  const runAction = useCallback(
    async (fn: () => Promise<void>) => {
      if (mutating) return;
      setMutating(true);
      try {
        await fn();
      } catch (err) {
        showNotice(err instanceof Error ? err.message : '操作に失敗しました。');
      } finally {
        setMutating(false);
      }
    },
    [mutating, showNotice],
  );

  const openProject = useCallback(
    (projectId: string) => {
      setManageOpen(false);
      navigateTo(null, projectId);
    },
    [navigateTo],
  );

  const registerFolder = useCallback(
    async (route: string, data: Record<string, unknown>) => {
      const result = await sendMutation<{ target: string }>(route, data);
      openProject(result.target);
      await refreshHome(true);
    },
    [openProject, refreshHome, sendMutation],
  );

  const state = activeSession?.state ?? null;
  const timeline = useMemo(() => buildTimeline(events, state), [events, state]);
  const firstActivity = useMemo(() => timeline.find(item => item.kind === 'activity'), [timeline]);
  const liveActivity = useMemo(() => timeline.find(item => item.kind === 'activity' && item.active), [timeline]);
  const isStreaming = useMemo(() => timeline.some(item => item.kind === 'assistant' && item.streaming), [timeline]);

  const handleLoadOlder = useCallback(
    (throughWorkStart = false) => {
      void loadOlder(throughWorkStart);
    },
    [loadOlder],
  );

  if (signedOut) {
    return (
      <>
        {notice && (
          <div className="ag-toast" role="alert">
            {notice}
          </div>
        )}
        <Suspense fallback={<div className="ag-center-screen"><p className="ag-muted">読み込み中...</p></div>}>
          <PairView
            onPair={async code => {
              await runAction(async () => {
                await api('/api/pair', { code });
                await refreshHome(true);
              });
            }}
          />
        </Suspense>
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
        <Suspense fallback={<div className="ag-center-screen"><p className="ag-muted">読み込み中...</p></div>}>
          <PowerView
            home={home}
            connected={connected}
            onStartPower={() =>
              runAction(async () => {
                await sendMutation('/api/power/start', { confirm: true });
                await refreshHome(true);
              })
            }
            onOpenSettings={() => setSettingsOpen(true)}
          />
          {modelsModalOpen && (
          <ModelsModal
            open
            models={models}
            onClose={() => setModelsModalOpen(false)}
            onAdd={async spec => {
              await api('/api/models', { action: 'add', ...spec });
              await refreshHome(true);
              showNotice(`モデル「${spec.name}」を追加しました。`);
            }}
            onRemove={async (provider, id) => {
              await api('/api/models', { action: 'remove', provider, id });
              await refreshHome(true);
              showNotice('モデルを削除しました。');
            }}
          />
        )}

        {gpuModalOpen && (
            <GpuPowerModal
              open={gpuModalOpen}
              power={home.power}
              canControl={home.control}
              canShutdown={Boolean(home.gpuCanShutdown)}
              onClose={() => setGpuModalOpen(false)}
              onRefresh={async () => {
                await runAction(async () => {
                  await api('/api/power/refresh', {});
                  await refreshHome(true);
                });
              }}
              onStart={async () => {
                await runAction(async () => {
                  await sendMutation('/api/power/start', { confirm: true });
                  await refreshHome(true);
                });
              }}
              onStop={async () => {
                await runAction(async () => {
                  await sendMutation('/api/power/stop', { confirm: true });
                  await refreshHome(true);
                });
              }}
            />
          )}
          {settingsOpen && (
            <DeviceSettingsModal
              open={settingsOpen}
              home={home}
              onClose={() => setSettingsOpen(false)}
              onRefresh={async () => {
                await refreshHome(true);
              }}
              onSignout={async () => {
                await api('/api/signout', {});
                localStorage.removeItem('last-request');
                setSettingsOpen(false);
                handleSignedOut();
              }}
              onNotice={showNotice}
            />
          )}
        </Suspense>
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
            await sendMutation(`/api/session/${s.id}/metadata`, {
              title: s.title,
              archived: s.archived,
              pinned: !s.pinned,
            });
            await refreshHome(true);
          });
        }}
        onDeleteSession={s => {
          if (!confirm(`「${s.title}」を削除しますか？`)) return;
          void runAction(async () => {
            await sendMutation(`/api/session/${s.id}/delete`, {});
            if (activeSession?.id === s.id) navigateTo(null);
            await refreshHome(true);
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
            {home.power && (() => {
              const phase = home.power.phase;
              const powerCls =
                phase === 'ready'
                  ? 'is-power-ready'
                  : ['accepted', 'wol_sent', 'boot_wait', 'preparing', 'stopping'].includes(phase)
                    ? 'is-power-booting'
                    : ['failed', 'auth_failed', 'model_missing', 'inference_failed', 'timeout', 'interrupted'].includes(phase)
                      ? 'is-power-error'
                      : 'is-power-off';
              const powerLabel =
                phase === 'ready'
                  ? 'GPU サーバー: 推論可能'
                  : phase === 'stopping'
                    ? 'GPU サーバー: 停止処理中'
                    : powerCls === 'is-power-booting'
                      ? 'GPU サーバー: 起動中 / 準備中'
                      : powerCls === 'is-power-error'
                        ? 'GPU サーバー: エラー'
                        : 'GPU サーバー: 電源 OFF / 未到達';
              return (
                <button
                  type="button"
                  className={`ag-icon-btn ag-power-btn ${powerCls}`}
                  onClick={() => setGpuModalOpen(true)}
                  title={`${powerLabel}（クリックで詳細・操作）`}
                  aria-label={powerLabel}
                >
                  <Power size={15} />
                </button>
              );
            })()}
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
                      onManageModels={() => setModelsModalOpen(true)}
                      webSearch={welcomeWebSearch}
                      onToggleWebSearch={() => setWelcomeWebSearch(v => !v)}
                      autoReview={welcomeAutoReview}
                      onToggleAutoReview={mode === 'coding' ? () => setWelcomeAutoReview(v => !v) : undefined}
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
                          const created = await sendMutation<{ target: string }>('/api/session', {
                            kind: mode,
                            ...(mode === 'coding' && activeProject ? { project: activeProject.id } : {}),
                            title: titleText,
                            autoTitle: true,
                            webSearch: welcomeWebSearch,
                            autoReview: mode === 'coding' ? welcomeAutoReview : false,
                            systemPrompt: welcomeSystemPrompt,
                            ...(models.length ? { provider: welcomeProvider, model: welcomeModelId } : {}),
                          });
                          await sendMutation(`/api/session/${created.target}/instruction`, {
                            text: text.trim() || '添付画像を確認してください。',
                            mode: 'start',
                            run: null,
                            ...(payloadImages.length ? { images: payloadImages } : {}),
                          });
                          setWelcomeDraft('');
                          clearImages();
                          const updatedHome = await refreshHome(true);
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
                <ChatTimeline
                  historyScrollRef={historyScrollRef}
                  hasOlder={hasOlder}
                  loadingOlder={loadingOlder}
                  onLoadOlder={handleLoadOlder}
                  timeline={timeline}
                  firstActivityKey={firstActivity?.key}
                  onNotice={showNotice}
                />

                {liveActivity?.kind === 'activity' && (
                  <div className="ag-current-work" aria-label="現在の作業">
                    <ActivityGroup
                      key={activeSession.run ?? liveActivity.key}
                      group={liveActivity}
                      metrics={activeSession.metrics}
                      streaming={isStreaming}
                      onNotice={showNotice}
                      onExpandEarlier={
                        hasOlder && !liveActivity.startedAt && firstActivity?.key === liveActivity.key
                          ? () => handleLoadOlder(true)
                          : undefined
                      }
                      loadingEarlier={loadingOlder}
                    />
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
                            await sendMutation(`/api/session/${activeSession.id}/recover`, { confirm: true });
                            await refreshHome(true);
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
                          await sendMutation(`/api/session/${activeSession.id}/answer`, {
                            dialog: activeSession.pending!.id,
                            ...payload,
                          });
                          await refreshHome(true);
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
                        await sendMutation(`/api/session/${activeSession.id}/metadata`, {
                          title: activeSession.title,
                          archived: activeSession.archived,
                          webSearch: !activeSession.webSearch,
                        });
                        await refreshHome(true);
                      });
                    }}
                    autoReview={activeSession.autoReview}
                    autoReviewLocked={activeBusy || !connected || !home.control || mutating}
                    onToggleAutoReview={
                      activeSession.kind !== 'chat'
                        ? () => {
                            void runAction(async () => {
                              await sendMutation(`/api/session/${activeSession.id}/metadata`, {
                                title: activeSession.title,
                                archived: activeSession.archived,
                                autoReview: !activeSession.autoReview,
                              });
                              await refreshHome(true);
                            });
                          }
                        : undefined
                    }
                    hasSystemPrompt={Boolean(activeSession.systemPrompt?.trim())}
                    onOpenPresets={() => setPresetModalOpen(true)}
                    onManageModels={home.control ? () => setModelsModalOpen(true) : undefined}
                    onChangeModel={(provider, model) => {
                      void runAction(async () => {
                        await sendMutation(`/api/session/${activeSession.id}/metadata`, {
                          title: activeSession.title,
                          archived: activeSession.archived,
                          provider,
                          model,
                        });
                        await refreshHome(true);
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
                        await sendMutation(`/api/session/${activeSession.id}/stop`, { run: activeSession.run });
                        await refreshHome(true);
                      });
                    }}
                    onSubmit={() => {
                      const text = draft;
                      if (!text.trim() && images.length === 0) return;
                      const payloadImages = images.map(({ mimeType, data }) => ({ mimeType, data }));
                      void runAction(async () => {
                        await sendMutation(`/api/session/${activeSession.id}/instruction`, {
                          text: text.trim() || '添付画像を確認してください。',
                          mode: dispatchMode,
                          run: activeSession.run,
                          ...(payloadImages.length ? { images: payloadImages } : {}),
                        });
                        setDraft('');
                        clearImages();
                        await refreshHome(true);
                      });
                    }}
                  />
                </div>
              </>
            )}
          </section>

          {rightTab && (
            <Suspense fallback={null}>
              <RightPanel
                tab={rightTab}
                onChangeTab={setRightTab}
                projectId={activeSession?.project ?? activeProjectId}
                session={activeSession}
                canControl={home.control}
                onCompact={async () => {
                  if (!activeSession) return;
                  await runAction(async () => {
                    await sendMutation(`/api/session/${activeSession.id}/compact`, {});
                    await refreshHome(true);
                  });
                }}
                onInsertReference={insertReference}
                onClose={() => setRightTab(null)}
              />
            </Suspense>
          )}
        </div>
      </main>

      <Suspense fallback={null}>
        {manageOpen && !home.manage && home.projectCreationRoot && (
          <ProjectExplorer
            root={home.projectCreationRoot}
            onClose={() => setManageOpen(false)}
            onOpen={openProject}
            onRegister={folder => registerFolder('/api/project/register-folder', { folder })}
            onCreate={(folder, name) => registerFolder('/api/project/create', { folder, name })}
          />
        )}

        {manageOpen && home.manage && (
          <ManageProjectModal
            open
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
                await sendMutation('/api/project/remove', { project: projectId, confirm: true });
                setManageOpen(false);
                navigateTo(null);
                await refreshHome(true);
              });
            }}
          />
        )}

        {sessionModalOpen && (
          <SessionSettingsModal
            open
            session={activeSession}
            onClose={() => setSessionModalOpen(false)}
            onSave={async (title, archived, pinned, systemPrompt) => {
              if (!activeSession) return;
              await runAction(async () => {
                await sendMutation(`/api/session/${activeSession.id}/metadata`, {
                  title,
                  archived,
                  pinned,
                  systemPrompt,
                });
                setSessionModalOpen(false);
                await refreshHome(true);
              });
            }}
            onDelete={async () => {
              if (!activeSession) return;
              await runAction(async () => {
                await sendMutation(`/api/session/${activeSession.id}/delete`, {});
                setSessionModalOpen(false);
                navigateTo(null);
                await refreshHome(true);
              });
            }}
          />
        )}

        {presetModalOpen && (
          <PresetModal
            open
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
                await sendMutation(`/api/session/${activeSession.id}/metadata`, {
                  title: activeSession.title,
                  archived: activeSession.archived,
                  systemPrompt: prompt,
                });
                await refreshHome(true);
              });
            }}
            onSavePresets={async next => {
              await runAction(async () => {
                await sendMutation('/api/presets', { presets: next });
                await refreshHome(true);
              });
            }}
          />
        )}

        {modelsModalOpen && (
          <ModelsModal
            open
            models={models}
            onClose={() => setModelsModalOpen(false)}
            onAdd={async spec => {
              await api('/api/models', { action: 'add', ...spec });
              await refreshHome(true);
              showNotice(`モデル「${spec.name}」を追加しました。`);
            }}
            onRemove={async (provider, id) => {
              await api('/api/models', { action: 'remove', provider, id });
              await refreshHome(true);
              showNotice('モデルを削除しました。');
            }}
          />
        )}

        {gpuModalOpen && (
          <GpuPowerModal
            open
            power={home.power}
            canControl={home.control}
            canShutdown={Boolean(home.gpuCanShutdown)}
            onClose={() => setGpuModalOpen(false)}
            onRefresh={async () => {
              await runAction(async () => {
                await api('/api/power/refresh', {});
                await refreshHome(true);
              });
            }}
            onStart={async () => {
              await runAction(async () => {
                await sendMutation('/api/power/start', { confirm: true });
                await refreshHome(true);
              });
            }}
            onStop={async () => {
              await runAction(async () => {
                await sendMutation('/api/power/stop', { confirm: true });
                await refreshHome(true);
              });
            }}
          />
        )}

        {settingsOpen && (
          <DeviceSettingsModal
            open
            home={home}
            onClose={() => setSettingsOpen(false)}
            onRefresh={async () => {
              await refreshHome(true);
            }}
            onSignout={async () => {
              await api('/api/signout', {});
              localStorage.removeItem('last-request');
              setSettingsOpen(false);
              handleSignedOut();
            }}
            onNotice={showNotice}
          />
        )}
      </Suspense>
    </div>
  );
}
