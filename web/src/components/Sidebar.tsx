import { memo, useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Folder,
  FolderOpen,
  FolderPlus,
  ListFilter,
  MessageSquare,
  PanelLeft,
  Pin,
  PinOff,
  Plus,
  Power,
  Search,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import { BUSY_STATES, POWER_STATES, SESSION_STATES, formatRelativeTime } from '../api';
import type { HomeResponse, SessionKind, SessionSummary } from '../types';

interface SidebarProps {
  home: HomeResponse;
  mode: SessionKind;
  onChangeMode: (mode: SessionKind) => void;
  open: boolean;
  onToggleSidebar: () => void;
  canBack: boolean;
  canForward: boolean;
  onBack: () => void;
  onForward: () => void;
  activeProjectId: string | null;
  activeSessionId: string | null;
  showArchived: boolean;
  onToggleArchived: () => void;
  onSelectProject: (projectId: string) => void;
  onNewConversation: (projectId?: string) => void;
  onSelectSession: (session: SessionSummary) => void;
  onTogglePin: (session: SessionSummary) => void;
  onDeleteSession: (session: SessionSummary) => void;
  onOpenManage: () => void;
  onOpenSettings: () => void;
  onOpenGpuPower?: () => void;
  connected: boolean;
}

const COLLAPSED_STORAGE_KEY = 'ag-project-collapsed';
const RECENT_PROJECT_STORAGE_KEY = 'ag-recent-project';

function loadRecentProject(): string | null {
  try {
    const raw = localStorage.getItem(RECENT_PROJECT_STORAGE_KEY);
    return raw ? raw : null;
  } catch {
    return null;
  }
}

function loadCollapsedProjects(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(COLLAPSED_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'boolean') result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

export const Sidebar = memo(function Sidebar({
  home,
  mode,
  onChangeMode,
  open,
  onToggleSidebar,
  canBack,
  canForward,
  onBack,
  onForward,
  activeProjectId,
  activeSessionId,
  showArchived,
  onToggleArchived,
  onSelectProject,
  onNewConversation,
  onSelectSession,
  onTogglePin,
  onDeleteSession,
  onOpenManage,
  onOpenSettings,
  onOpenGpuPower,
  connected,
}: SidebarProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(loadCollapsedProjects);
  const [recentProjectId, setRecentProjectId] = useState<string | null>(() => activeProjectId ?? loadRecentProject());

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(collapsed));
    } catch {
      // Ignore storage quota or private-mode failures.
    }
  }, [collapsed]);

  useEffect(() => {
    if (activeProjectId) setRecentProjectId(activeProjectId);
  }, [activeProjectId]);

  useEffect(() => {
    try {
      if (recentProjectId) localStorage.setItem(RECENT_PROJECT_STORAGE_KEY, recentProjectId);
      else localStorage.removeItem(RECENT_PROJECT_STORAGE_KEY);
    } catch {
      // Ignore storage quota or private-mode failures.
    }
  }, [recentProjectId]);

  const normalizedQuery = query.trim().toLowerCase();
  const canAddProject = home.manage || Boolean(home.projectCreationRoot);
  const projectAction = home.manage ? 'プロジェクトを追加・管理' : 'プロジェクトフォルダを開く';
  const hasExpandedProject = home.projects.some(proj => !collapsed[proj.id]);

  const markRecentProject = (projectId: string | null | undefined) => {
    if (projectId) setRecentProjectId(projectId);
  };

  const toggleProject = (id: string) => {
    setCollapsed(prev => ({ ...prev, [id]: !prev[id] }));
  };

  const toggleAllProjects = () => {
    const shouldCollapse = hasExpandedProject;
    setCollapsed(prev => {
      const next = { ...prev };
      for (const proj of home.projects) next[proj.id] = shouldCollapse;
      return next;
    });
  };

  const renderThreadRow = (session: SessionSummary, showActions = true) => {
    const isBusy = BUSY_STATES.has(session.state);
    const isActive = session.id === activeSessionId;
    return (
      <div key={session.id} className={`ag-thread-row${isActive ? ' is-active' : ''}`}>
        <button
          type="button"
          className="ag-thread-item"
          aria-current={isActive ? 'true' : undefined}
          onClick={() => {
            markRecentProject(session.project);
            onSelectSession(session);
          }}
        >
          <span className="ag-thread-title-wrap">
            {isBusy && <span className="ag-thread-pulse" title={SESSION_STATES[session.state]} />}
            {!isBusy && session.pinned && <Pin size={12} className="ag-thread-pin-icon" />}
            <span className="ag-thread-title">{session.title}</span>
          </span>
          <span className="ag-thread-time">{formatRelativeTime(session.updated)}</span>
        </button>
        {showActions && home.control && (
          <div className="ag-thread-actions">
            <button
              type="button"
              className="ag-icon-btn ag-thread-action-btn"
              onClick={e => {
                e.stopPropagation();
                onTogglePin(session);
              }}
              title={session.pinned ? 'ピン留め解除' : 'ピン留め'}
              aria-label={session.pinned ? 'ピン留め解除' : 'ピン留め'}
            >
              {session.pinned ? <PinOff size={12} /> : <Pin size={12} />}
            </button>
            {!isBusy && !session.unresolved && (
              <button
                type="button"
                className="ag-icon-btn ag-thread-action-btn is-del"
                onClick={e => {
                  e.stopPropagation();
                  onDeleteSession(session);
                }}
                title="削除"
                aria-label="会話を削除"
              >
                <Trash2 size={12} />
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  const chatSessions = home.sessions.filter(
    s =>
      s.kind === 'chat' &&
      (showArchived || !s.archived) &&
      (!normalizedQuery || s.title.toLowerCase().includes(normalizedQuery)),
  );
  const pinnedChats = chatSessions.filter(s => s.pinned);
  const regularChats = chatSessions.filter(s => !s.pinned);

  return (
    <aside className={`ag-sidebar${open ? ' is-open' : ' is-collapsed'}`} aria-label="ナビゲーション" inert={!open}>
      <div className="ag-sidebar-top">
        <div className="ag-sidebar-brand-row">
          <div className="ag-mode-switcher">
            <button
              type="button"
              className="ag-mode-trigger"
              onClick={() => setModeMenuOpen(v => !v)}
              aria-expanded={modeMenuOpen}
            >
              <img src="/icon-192.png" alt="" className="ag-brand-icon" />
              <span>{mode === 'chat' ? 'Chat' : 'Coding'}</span>
              <ChevronDown size={14} />
              <span
                className={`ag-conn-dot${connected ? ' is-online' : ''}`}
                title={connected ? '接続中' : 'ホストに接続できません'}
              />
            </button>

            {modeMenuOpen && (
              <div className="ag-mode-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className={`ag-mode-option${mode === 'chat' ? ' is-selected' : ''}`}
                  onClick={() => {
                    setModeMenuOpen(false);
                    onChangeMode('chat');
                  }}
                >
                  <div>
                    <div className="ag-mode-opt-title">Chat</div>
                    <div className="ag-mode-opt-sub">作成、学習、探索</div>
                  </div>
                  {mode === 'chat' && <Check size={15} />}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={`ag-mode-option${mode === 'coding' ? ' is-selected' : ''}`}
                  onClick={() => {
                    setModeMenuOpen(false);
                    onChangeMode('coding');
                  }}
                >
                  <div>
                    <div className="ag-mode-opt-title">Coding</div>
                    <div className="ag-mode-opt-sub">ビルド、デバッグ、リリース</div>
                  </div>
                  {mode === 'coding' && <Check size={15} />}
                </button>
              </div>
            )}
          </div>

          <div className="ag-nav-controls">
            <button
              type="button"
              className="ag-icon-btn"
              onClick={onToggleSidebar}
              title="サイドバーを閉じる"
              aria-label="サイドバーを閉じる"
            >
              <PanelLeft size={16} />
            </button>
            <button
              type="button"
              className="ag-icon-btn"
              onClick={onBack}
              disabled={!canBack}
              title="戻る"
              aria-label="戻る"
            >
              <ArrowLeft size={15} />
            </button>
            <button
              type="button"
              className="ag-icon-btn"
              onClick={onForward}
              disabled={!canForward}
              title="進む"
              aria-label="進む"
            >
              <ArrowRight size={15} />
            </button>
            <button
              type="button"
              className={`ag-icon-btn${searchOpen ? ' is-active' : ''}`}
              onClick={() => {
                setSearchOpen(v => !v);
                if (searchOpen) setQuery('');
              }}
              title="会話を検索"
              aria-label="会話を検索"
            >
              <Search size={15} />
            </button>
          </div>
        </div>

        {searchOpen && (
          <div className="ag-search-box">
            <Search size={13} className="ag-search-icon" />
            <input
              type="text"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="会話を検索..."
              aria-label="プロジェクトや会話を検索"
              autoFocus
            />
            {query && (
              <button
                type="button"
                className="ag-icon-btn"
                onClick={() => setQuery('')}
                aria-label="検索をクリア"
              >
                <X size={13} />
              </button>
            )}
          </div>
        )}

        <button
          type="button"
          className="ag-new-conv-btn"
          onClick={() => onNewConversation(mode === 'coding' ? (activeProjectId ?? home.projects[0]?.id) : undefined)}
          disabled={!home.control || (mode === 'coding' && !home.projects.length)}
        >
          <Plus size={16} />
          <span>{mode === 'chat' ? 'New Chat' : 'New Conversation'}</span>
        </button>
      </div>

      <div className="ag-sidebar-scroll">
        {mode === 'chat' ? (
          <>
            <div className="ag-section-head">
              <span className="ag-section-label">Chats</span>
              <div className="ag-section-actions">
                <button
                  type="button"
                  className={`ag-icon-btn${showArchived ? ' is-active' : ''}`}
                  onClick={onToggleArchived}
                  title={showArchived ? 'アーカイブを隠す' : 'アーカイブを表示'}
                  aria-label="アーカイブ表示切替"
                >
                  <ListFilter size={14} />
                </button>
              </div>
            </div>

            {chatSessions.length === 0 ? (
              <div className="ag-empty-projects">
                <p>チャット履歴はまだありません。</p>
              </div>
            ) : (
              <div className="ag-chat-list">
                {pinnedChats.length > 0 && (
                  <div className="ag-chat-group">
                    <div className="ag-chat-group-label">ピン留め</div>
                    {pinnedChats.map(s => renderThreadRow(s))}
                  </div>
                )}
                {regularChats.length > 0 && (
                  <div className="ag-chat-group">
                    {pinnedChats.length > 0 && <div className="ag-chat-group-label">最近のチャット</div>}
                    {regularChats.map(s => renderThreadRow(s))}
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            <div className="ag-section-head">
              <span className="ag-section-label">Projects</span>
              <div className="ag-section-actions">
                <button
                  type="button"
                  className="ag-icon-btn"
                  onClick={toggleAllProjects}
                  disabled={home.projects.length === 0 || Boolean(normalizedQuery)}
                  title={hasExpandedProject ? 'すべてのフォルダを閉じる' : 'すべてのフォルダを開く'}
                  aria-label={hasExpandedProject ? 'すべてのフォルダを閉じる' : 'すべてのフォルダを開く'}
                >
                  {hasExpandedProject ? <ChevronsDownUp size={14} /> : <ChevronsUpDown size={14} />}
                </button>
                <button
                  type="button"
                  className={`ag-icon-btn${showArchived ? ' is-active' : ''}`}
                  onClick={onToggleArchived}
                  title={showArchived ? 'アーカイブを隠す' : 'アーカイブを表示'}
                  aria-label="アーカイブ表示切替"
                >
                  <ListFilter size={14} />
                </button>
                {canAddProject && (
                  <button
                    type="button"
                    className="ag-icon-btn"
                    onClick={onOpenManage}
                    title={projectAction}
                    aria-label={projectAction}
                  >
                    <FolderPlus size={14} />
                  </button>
                )}
              </div>
            </div>

            {home.projects.length === 0 ? (
              <div className="ag-empty-projects">
                <p>プロジェクトがまだ登録されていません。</p>
                {canAddProject && (
                  <button type="button" className="ag-btn-secondary" onClick={onOpenManage}>
                    {projectAction}
                  </button>
                )}
              </div>
            ) : (
              <div className="ag-project-tree">
                {home.projects.map(proj => {
                  const projSessions = home.sessions.filter(
                    s =>
                      s.kind !== 'chat' &&
                      s.project === proj.id &&
                      (showArchived || !s.archived) &&
                      (!normalizedQuery ||
                        s.title.toLowerCase().includes(normalizedQuery) ||
                        proj.name.toLowerCase().includes(normalizedQuery)),
                  );
                  if (
                    normalizedQuery &&
                    !proj.name.toLowerCase().includes(normalizedQuery) &&
                    projSessions.length === 0
                  ) {
                    return null;
                  }
                  const isCollapsed = Boolean(collapsed[proj.id]) && !normalizedQuery;
                  const isSelectedProj = proj.id === activeProjectId;
                  const isRecentProj = proj.id === recentProjectId;

                  return (
                    <div key={proj.id} className="ag-project-node">
                      <div
                        className={`ag-project-row${isSelectedProj && !activeSessionId ? ' is-selected' : ''}${
                          isRecentProj ? ' is-recent' : ''
                        }`}
                      >
                        <button
                          type="button"
                          className="ag-project-toggle"
                          onClick={() => {
                            toggleProject(proj.id);
                            onSelectProject(proj.id);
                            markRecentProject(proj.id);
                          }}
                          title={proj.path}
                        >
                          {isCollapsed ? (
                            <ChevronRight size={13} className="ag-chevron" />
                          ) : (
                            <ChevronDown size={13} className="ag-chevron" />
                          )}
                          {isCollapsed ? <Folder size={15} /> : <FolderOpen size={15} />}
                          <span className="ag-project-name">{proj.name}</span>
                        </button>
                        {home.control && (
                          <button
                            type="button"
                            className="ag-icon-btn ag-project-add"
                            onClick={() => {
                              markRecentProject(proj.id);
                              onNewConversation(proj.id);
                            }}
                            title={`${proj.name} で新規会話`}
                            aria-label={`${proj.name} で新規会話`}
                          >
                            <Plus size={14} />
                          </button>
                        )}
                      </div>

                      {!isCollapsed && (
                        <div className="ag-thread-list">
                          {projSessions.map(s => renderThreadRow(s))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

      <div className="ag-sidebar-footer">
        {home.power && onOpenGpuPower && (
          <button type="button" className="ag-settings-btn" onClick={onOpenGpuPower}>
            <Power size={15} />
            <span className="ag-gpu-label">GPU: {POWER_STATES[home.power.phase] ?? home.power.phase}</span>
            <span
              className={`ag-gpu-dot${
                home.power.phase === 'ready'
                  ? ' is-ok'
                  : ['failed', 'auth_failed', 'timeout', 'inference_failed', 'unreachable'].includes(home.power.phase)
                    ? ' is-err'
                    : ' is-warn'
              }`}
            />
          </button>
        )}
        {(home.wakeOrigin || home.devOrigin) && (
          <div className="ag-footer-links">
            {home.wakeOrigin && (
              <a className="ag-footer-link" href={home.wakeOrigin}>
                GPU 電源
              </a>
            )}
            {home.devOrigin && (
              <a className="ag-footer-link" href={home.devOrigin}>
                開発画面
              </a>
            )}
          </div>
        )}
        <button type="button" className="ag-settings-btn" onClick={onOpenSettings}>
          <Settings size={16} />
          <span>Settings</span>
        </button>
      </div>
    </aside>
  );
});
