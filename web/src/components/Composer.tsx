import React, { memo, useRef } from 'react';
import { ArrowUp, CheckCircle2, Cpu, Globe, ImagePlus, Plus, SlidersHorizontal, Sparkles, Square, X } from 'lucide-react';
import { DISPATCH_TIMING } from '../api';
import type { DispatchMode, ImageAttachment, ModelOption, SessionStats } from '../types';

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  images: ImageAttachment[];
  onAddImages: (files: FileList | File[]) => void;
  onRemoveImage: (id: string) => void;
  onSubmit: () => void;
  onStop?: () => void;
  disabled: boolean;
  canStop?: boolean;
  stopDisabled?: boolean;
  models: ModelOption[];
  selectedProvider: string;
  selectedModelId: string;
  onChangeModel?: (provider: string, modelId: string) => void;
  onManageModels?: () => void;
  modelLocked?: boolean;
  webSearch: boolean;
  onToggleWebSearch?: () => void;
  webSearchLocked?: boolean;
  autoReview?: boolean;
  onToggleAutoReview?: () => void;
  autoReviewLocked?: boolean;
  hasSystemPrompt?: boolean;
  onOpenPresets?: () => void;
  dispatchMode?: DispatchMode;
  availableModes?: DispatchMode[];
  onChangeDispatchMode?: (mode: DispatchMode) => void;
  stats?: SessionStats | null;
  onOpenContext?: () => void;
  note?: string;
  placeholder: string;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
}

export const Composer = memo(function Composer({
  value,
  onChange,
  images,
  onAddImages,
  onRemoveImage,
  onSubmit,
  onStop,
  disabled,
  canStop,
  stopDisabled,
  models,
  selectedProvider,
  selectedModelId,
  onChangeModel,
  onManageModels,
  modelLocked,
  webSearch,
  onToggleWebSearch,
  webSearchLocked,
  autoReview,
  onToggleAutoReview,
  autoReviewLocked,
  hasSystemPrompt,
  onOpenPresets,
  dispatchMode = 'start',
  availableModes = ['start'],
  onChangeDispatchMode,
  stats,
  onOpenContext,
  note,
  placeholder,
  textareaRef,
}: ComposerProps) {
  const ctxPct = stats?.contextUsage ? Math.min(100, Math.max(0, stats.contextUsage.percent)) : null;
  const ringR = 6.5;
  const ringC = 2 * Math.PI * ringR;
  const ringOffset = ctxPct !== null ? ringC * (1 - ctxPct / 100) : ringC;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const currentModel = models.find(m => m.provider === selectedProvider && m.id === selectedModelId);
  const supportsImage = currentModel?.supportsImage ?? true;
  const canSend = !disabled && (Boolean(value.trim()) || images.length > 0);
  const enterInsertsNewline =
    typeof window !== 'undefined' &&
    (window.matchMedia?.('(pointer: coarse)').matches ||
      window.matchMedia?.('(hover: none)').matches ||
      /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent));

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!enterInsertsNewline && e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (canSend) onSubmit();
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      onAddImages(files);
    }
  };

  return (
    <form
      className="ag-composer"
      onSubmit={e => {
        e.preventDefault();
        if (canSend) onSubmit();
      }}
    >
      {images.length > 0 && (
        <div className="ag-attach-strip" aria-label="添付画像">
          {images.map(img => (
            <div key={img.id} className="ag-attach-item">
              <img src={img.previewUrl} alt={img.name} className="ag-attach-thumb" />
              <span className="ag-attach-name">{img.name}</span>
              <button
                type="button"
                className="ag-attach-remove"
                onClick={() => onRemoveImage(img.id)}
                aria-label={`${img.name} を削除`}
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      <textarea
        ref={textareaRef}
        rows={2}
        maxLength={32_000}
        enterKeyHint={enterInsertsNewline ? 'enter' : 'send'}
        value={value}
        onChange={e => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        placeholder={placeholder}
        aria-label="指示を入力"
      />

      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        hidden
        onChange={e => {
          if (e.target.files?.length) onAddImages(e.target.files);
          e.target.value = '';
        }}
      />

      <div className="ag-composer-bar">
        <div className="ag-composer-left">
          <button
            type="button"
            className="ag-icon-btn"
            disabled={disabled || images.length >= 4}
            onClick={() => fileInputRef.current?.click()}
            title={supportsImage ? '画像を添付 (最大4枚 / 貼り付け可)' : '選択中のモデルは画像入力非対応の可能性があります'}
            aria-label="画像を添付"
          >
            {images.length > 0 ? <ImagePlus size={16} /> : <Plus size={16} />}
          </button>

          {onToggleWebSearch && (
            <button
              type="button"
              className={`ag-chip-toggle${webSearch ? ' is-on' : ''}`}
              disabled={webSearchLocked}
              onClick={onToggleWebSearch}
              title={webSearch ? 'Web 検索 ON (SearXNG)' : 'Web 検索 OFF'}
              aria-pressed={webSearch}
            >
              <Globe size={13} />
              <span>Web</span>
            </button>
          )}

          {onToggleAutoReview && (
            <button
              type="button"
              className={`ag-chip-toggle${autoReview ? ' is-on' : ''}`}
              disabled={autoReviewLocked}
              onClick={onToggleAutoReview}
              title={autoReview ? '完了前自動レビュー ON' : '完了前自動レビュー OFF'}
              aria-pressed={Boolean(autoReview)}
            >
              <CheckCircle2 size={13} />
              <span>レビュー</span>
            </button>
          )}

          {onOpenPresets && (
            <button
              type="button"
              className={`ag-icon-btn${hasSystemPrompt ? ' is-accent' : ''}`}
              onClick={onOpenPresets}
              title="システムプロンプト・プリセット"
              aria-label="システムプロンプト・プリセット"
            >
              <Sparkles size={15} />
            </button>
          )}

          {models.length > 0 && onChangeModel ? (
            <div className="ag-model-control">
              <label className="ag-model-select-wrap">
                <Cpu size={13} />
                <select
                  className="ag-model-select"
                  value={`${selectedProvider}::${selectedModelId}`}
                  disabled={modelLocked}
                  onChange={e => {
                    const idx = e.target.value.indexOf('::');
                    if (idx !== -1) {
                      onChangeModel(e.target.value.slice(0, idx), e.target.value.slice(idx + 2));
                    }
                  }}
                  aria-label="使用モデル"
                  title={modelLocked ? '実行中はモデルを変更できません' : '使用モデルを切り替え'}
                >
                  {models.map(m => (
                    <option key={`${m.provider}::${m.id}`} value={`${m.provider}::${m.id}`}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
              {onManageModels && (
                <button
                  type="button"
                  className="ag-icon-btn ag-model-manage-btn"
                  onClick={onManageModels}
                  title="モデルを追加・削除"
                  aria-label="モデルを追加・削除"
                >
                  <SlidersHorizontal size={13} />
                </button>
              )}
            </div>
          ) : (
            <div className="ag-model-control">
              <span className="ag-model-chip" title={selectedModelId}>
                <Cpu size={13} />
                <span>{currentModel?.name ?? selectedModelId}</span>
              </span>
              {onManageModels && (
                <button
                  type="button"
                  className="ag-icon-btn ag-model-manage-btn"
                  onClick={onManageModels}
                  title="モデルを追加・削除"
                  aria-label="モデルを追加・削除"
                >
                  <SlidersHorizontal size={13} />
                </button>
              )}
            </div>
          )}

          {onChangeDispatchMode && (
            <select
              className="ag-mode-select"
              value={dispatchMode}
              onChange={e => onChangeDispatchMode(e.target.value as DispatchMode)}
              aria-label="指示を適用するタイミング"
              title={note ?? DISPATCH_TIMING[dispatchMode]}
            >
              <option value="start" disabled={!availableModes.includes('start')}>
                新しい実行
              </option>
              <option value="steer" disabled={!availableModes.includes('steer')}>
                実行中の追加指示
              </option>
              <option value="follow_up" disabled={!availableModes.includes('follow_up')}>
                実行後の次の指示
              </option>
            </select>
          )}
          {note && <span className="ag-composer-note">{note}</span>}
        </div>
        <div className="ag-composer-right">
          {ctxPct !== null && onOpenContext && (
            <button
              type="button"
              className="ag-ctx-ring-btn"
              onClick={onOpenContext}
              title={`コンテキスト使用率 ${ctxPct.toFixed(1)}%（クリックで詳細）`}
              aria-label={`コンテキスト使用率 ${ctxPct.toFixed(1)}%`}
            >
              <svg className="ag-ctx-ring" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
                <circle className="ag-ctx-ring-bg" cx="9" cy="9" r={ringR} fill="none" strokeWidth="2.2" />
                <circle
                  className={`ag-ctx-ring-fg${ctxPct >= 80 ? ' is-warn' : ''}`}
                  cx="9"
                  cy="9"
                  r={ringR}
                  fill="none"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeDasharray={ringC}
                  strokeDashoffset={ringOffset}
                  transform="rotate(-90 9 9)"
                />
              </svg>
              <span>{ctxPct.toFixed(1)}%</span>
            </button>
          )}
          {canStop && onStop && (
            <button
              type="button"
              className="ag-stop-btn"
              onClick={onStop}
              disabled={stopDisabled}
              title="実行を停止"
              aria-label="停止"
            >
              <Square size={12} fill="currentColor" />
              <span>停止</span>
            </button>
          )}
          <button
            type="submit"
            className="ag-send-btn"
            disabled={!canSend}
            title={enterInsertsNewline ? '送信' : '送信 (Enter)'}
            aria-label="送信"
          >
            <ArrowUp size={16} />
          </button>
        </div>
      </div>
    </form>
  );
});
