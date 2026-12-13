import { memo, useState } from 'react';
import { Check, Copy, Image as ImageIcon } from 'lucide-react';
import { formatRelativeTime } from '../api';
import type { TimelineItem } from '../timeline';
import { ActivityGroup } from './ActivityGroup';
import { MarkdownView } from './MarkdownView';

const MessageCopyButton = memo(function MessageCopyButton({
  text,
  onNotice,
}: {
  text: string;
  onNotice: (msg: string) => void;
}) {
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
});

const TimelineRow = memo(function TimelineRow({
  item,
  onNotice,
  onExpandEarlier,
  loadingEarlier,
}: {
  item: TimelineItem;
  onNotice: (msg: string) => void;
  onExpandEarlier?: () => void;
  loadingEarlier: boolean;
}) {
  if (item.kind === 'user') {
    return (
      <div className="ag-user-row">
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
    return item.active ? null : (
      <ActivityGroup
        group={item}
        onNotice={onNotice}
        onExpandEarlier={onExpandEarlier}
        loadingEarlier={loadingEarlier}
      />
    );
  }
  return (
    <article className="ag-assistant-turn">
      {item.streaming ? (
        <div className="ag-stream-text">{item.text}</div>
      ) : (
        <MarkdownView text={item.text} onNotice={onNotice} />
      )}
      {!item.streaming && (
        <div className="ag-turn-footer">
          <MessageCopyButton text={item.text} onNotice={onNotice} />
          <span className="ag-turn-time">{formatRelativeTime(item.time)}</span>
        </div>
      )}
    </article>
  );
});

export const ChatTimeline = memo(function ChatTimeline({
  historyScrollRef,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  timeline,
  firstActivityKey,
  onNotice,
}: {
  historyScrollRef: React.RefObject<HTMLDivElement | null>;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: (throughWorkStart?: boolean) => void;
  timeline: TimelineItem[];
  firstActivityKey: string | undefined;
  onNotice: (msg: string) => void;
}) {
  return (
    <div ref={historyScrollRef} className="ag-history" tabIndex={0} aria-label="会話・実行履歴">
      <div className="ag-history-inner">
        {hasOlder && (
          <button
            type="button"
            className="ag-older-btn"
            disabled={loadingOlder}
            onClick={() => onLoadOlder(false)}
          >
            {loadingOlder ? '読み込み中...' : '以前の履歴を読む'}
          </button>
        )}

        {timeline.map(item => {
          const canExpand =
            item.kind === 'activity' &&
            hasOlder &&
            !item.startedAt &&
            firstActivityKey === item.key;
          return (
            <TimelineRow
              key={item.key}
              item={item}
              onNotice={onNotice}
              onExpandEarlier={canExpand ? () => onLoadOlder(true) : undefined}
              loadingEarlier={loadingOlder}
            />
          );
        })}
      </div>
    </div>
  );
});
