import React, { useState } from 'react';
import { lexer, type Token, type Tokens } from 'marked';
import { Check, Copy } from 'lucide-react';

interface MarkdownViewProps {
  text: string;
  onNotice?: (msg: string) => void;
}

function CodeBlock({ lang, code, onNotice }: { lang: string; code: string; onNotice?: (msg: string) => void }) {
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
}

function renderTokens(tokens: Token[] | undefined, prefix: string, onNotice?: (msg: string) => void): React.ReactNode {
  if (!tokens?.length) return null;
  return tokens.map((token, idx) => {
    const key = `${prefix}-${idx}`;
    switch (token.type) {
      case 'paragraph':
        return <p key={key}>{renderTokens(token.tokens, key, onNotice)}</p>;
      case 'strong':
        return <strong key={key}>{renderTokens(token.tokens, key, onNotice)}</strong>;
      case 'em':
        return <em key={key}>{renderTokens(token.tokens, key, onNotice)}</em>;
      case 'del':
        return <s key={key}>{renderTokens(token.tokens, key, onNotice)}</s>;
      case 'blockquote':
        return <blockquote key={key}>{renderTokens(token.tokens, key, onNotice)}</blockquote>;
      case 'codespan':
        return <code key={key}>{token.text}</code>;
      case 'br':
        return <br key={key} />;
      case 'hr':
        return <hr key={key} />;
      case 'heading': {
        const level = Math.min(6, Math.max(1, token.depth + 1));
        const Tag = `h${level}` as 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
        return <Tag key={key}>{renderTokens(token.tokens, key, onNotice)}</Tag>;
      }
      case 'code':
        return <CodeBlock key={key} lang={token.lang ?? ''} code={token.text} onNotice={onNotice} />;
      case 'list': {
        const listToken = token as Tokens.List;
        const ListTag = listToken.ordered ? 'ol' : 'ul';
        return (
          <ListTag key={key} start={listToken.ordered && typeof listToken.start === 'number' ? listToken.start : undefined}>
            {listToken.items.map((item, i) => (
              <li key={`${key}-li-${i}`}>{renderTokens(item.tokens, `${key}-li-${i}`, onNotice)}</li>
            ))}
          </ListTag>
        );
      }
      case 'table': {
        const tableToken = token as Tokens.Table;
        return (
          <div key={key} className="ag-table-scroll">
            <table>
              <thead>
                <tr>
                  {tableToken.header.map((cell, ci) => (
                    <th key={`${key}-h-${ci}`}>{renderTokens(cell.tokens, `${key}-h-${ci}`, onNotice)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tableToken.rows.map((row, ri) => (
                  <tr key={`${key}-r-${ri}`}>
                    {row.map((cell, ci) => (
                      <td key={`${key}-c-${ri}-${ci}`}>{renderTokens(cell.tokens, `${key}-c-${ri}-${ci}`, onNotice)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case 'link':
        return <span key={key} className="ag-link-text">{renderTokens(token.tokens, key, onNotice)}</span>;
      case 'space':
        return null;
      default:
        if ('tokens' in token && Array.isArray(token.tokens)) {
          return <React.Fragment key={key}>{renderTokens(token.tokens, key, onNotice)}</React.Fragment>;
        }
        return <React.Fragment key={key}>{('text' in token ? token.text : undefined) ?? token.raw ?? ''}</React.Fragment>;
    }
  });
}

export function MarkdownView({ text, onNotice }: MarkdownViewProps) {
  let parsed: Token[] | null = null;
  try {
    parsed = lexer(text);
  } catch {
    parsed = null;
  }
  if (!parsed) {
    return <div className="ag-markdown">{text}</div>;
  }
  return <div className="ag-markdown">{renderTokens(parsed, 'md', onNotice)}</div>;
}
