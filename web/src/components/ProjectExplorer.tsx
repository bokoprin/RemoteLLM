import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Folder, FolderOpen, FolderPlus, Search, X } from 'lucide-react';
import { api } from '../api';

type RegisteredProject = { id: string; name: string };
type FolderListing = {
  root: string;
  folders: { name: string; project: RegisteredProject | null }[];
  project: RegisteredProject | null;
  canCreate: boolean;
  canRegister: boolean;
  insideWorktree: boolean;
};

export function ProjectExplorer({ root, onClose, onOpen, onRegister, onCreate }: {
  root: string;
  onClose: () => void;
  onOpen: (id: string) => void;
  onRegister: (folder: string) => Promise<void>;
  onCreate: (folder: string, name: string) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const breadcrumbs = useRef<HTMLElement>(null);
  const [folder, setFolder] = useState('');
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    const viewport = window.visualViewport;
    const fitViewport = () => {
      if (!viewport) return;
      element.style.setProperty('--ag-explorer-height', `${viewport.height}px`);
      element.style.setProperty('--ag-explorer-top', `${viewport.offsetTop}px`);
    };
    fitViewport();
    viewport?.addEventListener('resize', fitViewport);
    viewport?.addEventListener('scroll', fitViewport);
    return () => {
      viewport?.removeEventListener('resize', fitViewport);
      viewport?.removeEventListener('scroll', fitViewport);
      element.close();
    };
  }, []);

  useEffect(() => {
    if (breadcrumbs.current) breadcrumbs.current.scrollLeft = breadcrumbs.current.scrollWidth;
  }, [folder]);

  useEffect(() => {
    const request = new AbortController();
    void api<FolderListing>(`/api/project/folders?${new URLSearchParams({ folder })}`, undefined, request.signal)
      .then(data => { if (!request.signal.aborted) setListing(data); })
      .catch(error => {
        if (!request.signal.aborted) setLoadError(error instanceof Error ? error.message : 'フォルダを読み込めませんでした。');
      });
    return () => request.abort();
  }, [folder, refresh]);

  const segments = folder ? folder.split('/') : [];
  const queryText = query.trim().toLocaleLowerCase('ja');
  const folders = listing?.folders.filter(entry => entry.name.toLocaleLowerCase('ja').includes(queryText)) ?? [];
  const project = listing?.project;

  function browse(next: string) {
    if (next === folder || busy) return;
    setFolder(next);
    setListing(null);
    setLoadError('');
    setActionError('');
    setCreating(false);
    setName('');
    setQuery('');
  }

  async function submit(action: () => Promise<void>) {
    setBusy(true);
    setActionError('');
    try {
      await action();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'フォルダの登録に失敗しました。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} className="ag-modal ag-project-explorer" aria-labelledby="project-explorer-title"
      onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
      <header className="ag-explorer-header">
        <div className="ag-modal-head">
          <h2 id="project-explorer-title">プロジェクトフォルダ</h2>
          <button type="button" className="ag-icon-btn" onClick={onClose} aria-label="閉じる" disabled={busy}>
            <X size={18} />
          </button>
        </div>
        <nav ref={breadcrumbs} className="ag-explorer-path" aria-label="フォルダの場所">
          <button type="button" className="ag-explorer-root" onClick={() => browse('')}
            title={listing?.root ?? root} aria-current={folder ? undefined : 'location'} disabled={busy}>
            {listing?.root ?? root}
          </button>
          {segments.map((segment, index) => {
            const path = segments.slice(0, index + 1).join('/');
            return <span key={path}>
              <ChevronRight size={14} aria-hidden="true" />
              <button type="button" onClick={() => browse(path)} aria-current={path === folder ? 'location' : undefined} disabled={busy}>
                {segment}
              </button>
            </span>;
          })}
        </nav>
        <label className="ag-explorer-filter">
          <Search size={16} aria-hidden="true" />
          <input type="search" placeholder="フォルダ名で絞り込む" aria-label="フォルダ名で絞り込む"
            value={query} onChange={event => setQuery(event.target.value)} />
        </label>
      </header>

      <div key={folder} className="ag-explorer-body" aria-busy={!listing && !loadError}>
        {loadError ? (
          <div className="ag-explorer-message">
            <p role="alert">{loadError}</p>
            <button type="button" className="ag-btn-secondary" onClick={() => {
              setLoadError('');
              setRefresh(value => value + 1);
            }}>
              再読み込み
            </button>
          </div>
        ) : !listing ? (
          <p className="ag-explorer-message" role="status">フォルダを読み込み中…</p>
        ) : folders.length ? (
          <ul className="ag-explorer-folders" aria-label="フォルダ一覧">
            {folders.map(entry => (
              <li key={entry.name}>
                <button type="button" disabled={busy} onClick={() => browse(folder ? `${folder}/${entry.name}` : entry.name)}>
                  <Folder size={19} className="ag-explorer-folder-icon" aria-hidden="true" />
                  <span className="ag-explorer-folder-name">{entry.name}</span>
                  <span className={entry.project ? 'ag-explorer-registered' : 'ag-explorer-unregistered'}>
                    {entry.project ? '登録済み' : '未登録'}
                  </span>
                  <ChevronRight size={15} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="ag-explorer-message">{queryText ? '一致するフォルダがありません。' : 'この場所にサブフォルダはありません。'}</p>
        )}
      </div>

      {listing && (
        <footer className="ag-explorer-footer">
          {actionError && <p className="ag-explorer-error" role="alert">{actionError}</p>}
          {creating ? (
            <form className="ag-modal-form" onSubmit={event => {
              event.preventDefault();
              if (!busy && name.trim()) void submit(() => onCreate(folder, name.trim()));
            }}>
              <label htmlFor="project-explorer-name">新しいフォルダ名</label>
              <input id="project-explorer-name" value={name} onChange={event => setName(event.target.value)}
                required maxLength={80} spellCheck={false} disabled={busy} autoFocus />
              <div className="ag-explorer-actions">
                <button type="button" className="ag-btn-secondary" disabled={busy} onClick={() => {
                  setCreating(false);
                  setName('');
                  setActionError('');
                }}>
                  キャンセル
                </button>
                <button type="submit" className="ag-btn-primary" disabled={busy || !name.trim()}>作成して登録</button>
              </div>
            </form>
          ) : (
            <>
              {listing.insideWorktree && !project && (
                <p className="ag-explorer-hint">Git のプロジェクトは、作業ツリーのルートフォルダで登録できます。</p>
              )}
              {(listing.canCreate || listing.canRegister || project) && <div className="ag-explorer-actions">
                {listing.canCreate && (
                  <button type="button" className="ag-btn-secondary" disabled={busy} onClick={() => {
                    setActionError('');
                    setCreating(true);
                  }}>
                    <FolderPlus size={17} aria-hidden="true" /> 新規フォルダ
                  </button>
                )}
                {project ? (
                  <button type="button" className="ag-btn-primary" onClick={() => onOpen(project.id)}>
                    <FolderOpen size={17} aria-hidden="true" /> プロジェクトを開く
                  </button>
                ) : listing.canRegister && (
                  <button type="button" className="ag-btn-primary" disabled={busy} onClick={() => void submit(() => onRegister(folder))}>
                    このフォルダを登録
                  </button>
                )}
              </div>}
            </>
          )}
        </footer>
      )}
    </dialog>
  );
}
