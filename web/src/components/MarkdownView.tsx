import React, { memo, useMemo, useState } from 'react';
import { Check, Copy } from 'lucide-react';

interface MarkdownViewProps {
  text: string;
  onNotice?: (msg: string) => void;
}

const CodeBlock = memo(function CodeBlock({
  lang,
  code,
  onNotice,
}: {
  lang: string;
  code: string;
  onNotice?: (msg: string) => void;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(code).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      },
      () => onNotice?.('クリップボードを利用できません。'),
    );
  };

  return (
    <div className="ag-codeblock">
      <div className="ag-codeblock-head">
        <span className="ag-codeblock-lang">{lang || 'text'}</span>
        <button type="button" className="ag-icon-btn" onClick={handleCopy} title="コピー" aria-label="コードをコピー">
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
});

const INLINE_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|_[^_\n]+_|\[([^\]]+)\]\([^)]+\))/g;

function renderInline(text: string, prefix: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let last = 0;
  let idx = 0;
  // Each recursive render needs an independent match cursor.
  for (const m of text.matchAll(INLINE_RE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    const key = `${prefix}-i${idx++}`;
    if (tok.startsWith('`')) {
      out.push(<code key={key}>{tok.slice(1, -1)}</code>);
    } else if (tok.startsWith('**') || tok.startsWith('__')) {
      out.push(<strong key={key}>{renderInline(tok.slice(2, -2), key)}</strong>);
    } else if (tok.startsWith('~~')) {
      out.push(<s key={key}>{renderInline(tok.slice(2, -2), key)}</s>);
    } else if (tok.startsWith('*') || tok.startsWith('_')) {
      out.push(<em key={key}>{renderInline(tok.slice(1, -1), key)}</em>);
    } else if (tok.startsWith('[')) {
      out.push(
        <span key={key} className="ag-link-text">
          {renderInline(m[2] ?? '', key)}
        </span>,
      );
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map(c => c.trim());
}

const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;

function parseBlocks(text: string, onNotice?: (msg: string) => void): React.ReactNode[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const nodes: React.ReactNode[] = [];
  let i = 0;
  let k = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = line.match(/^(`{3,}|~{3,})\s*([^\s`~]*)/);
    if (fence) {
      const marker = fence[1][0];
      const len = fence[1].length;
      const lang = fence[2] ?? '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^${marker}{${len},}\\s*$`).test(lines[i])) {
        codeLines.push(lines[i++]);
      }
      if (i < lines.length) i++;
      nodes.push(<CodeBlock key={`b-${k++}`} lang={lang} code={codeLines.join('\n')} onNotice={onNotice} />);
      continue;
    }

    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      nodes.push(<hr key={`b-${k++}`} />);
      i++;
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = Math.min(6, Math.max(2, heading[1].length + 1));
      const Tag = `h${level}` as 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      const key = `b-${k++}`;
      nodes.push(<Tag key={key}>{renderInline(heading[2].trim(), key)}</Tag>);
      i++;
      continue;
    }

    if (line.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].startsWith('>')) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      nodes.push(<blockquote key={`b-${k++}`}>{parseBlocks(quoteLines.join('\n'), onNotice)}</blockquote>);
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1])) {
      const header = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitTableRow(lines[i++]));
      }
      const key = `b-${k++}`;
      nodes.push(
        <div key={key} className="ag-table-scroll">
          <table>
            <thead>
              <tr>
                {header.map((cell, ci) => (
                  <th key={`${key}-h-${ci}`}>{renderInline(cell, `${key}-h-${ci}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={`${key}-r-${ri}`}>
                  {row.map((cell, ci) => (
                    <td key={`${key}-c-${ri}-${ci}`}>{renderInline(cell, `${key}-c-${ri}-${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    const ulMatch = line.match(/^\s*[-*+]\s+(.*)$/);
    const olMatch = !ulMatch ? line.match(/^\s*(\d+)\.\s+(.*)$/) : null;
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const start = olMatch ? Number(olMatch[1]) : undefined;
      const items: string[] = [];
      const itemRe = ordered ? /^\s*\d+\.\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
      while (i < lines.length) {
        const m = lines[i].match(itemRe);
        if (!m) break;
        items.push(m[1]);
        i++;
      }
      const key = `b-${k++}`;
      const ListTag = ordered ? 'ol' : 'ul';
      nodes.push(
        <ListTag key={key} start={ordered && start !== 1 ? start : undefined}>
          {items.map((item, idx) => (
            <li key={`${key}-li-${idx}`}>{renderInline(item, `${key}-li-${idx}`)}</li>
          ))}
        </ListTag>,
      );
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(`{3,}|~{3,})/.test(lines[i]) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !lines[i].startsWith('>') &&
      !/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i]) &&
      !/^\s*(?:[-*_]\s*){3,}$/.test(lines[i])
    ) {
      paraLines.push(lines[i++]);
    }
    const key = `b-${k++}`;
    nodes.push(
      <p key={key}>
        {paraLines.map((pl, idx) => (
          <React.Fragment key={`${key}-l-${idx}`}>
            {idx > 0 && <br />}
            {renderInline(pl, `${key}-l-${idx}`)}
          </React.Fragment>
        ))}
      </p>,
    );
  }

  return nodes;
}

export const MarkdownView = memo(function MarkdownView({ text, onNotice }: MarkdownViewProps) {
  const rendered = useMemo(() => parseBlocks(text, onNotice), [text, onNotice]);
  return <div className="ag-markdown">{rendered}</div>;
});
