import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { findMatches, type FindMatch } from './editorFind';

interface EditorFindBarProps {
  content: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** 打开时的预填词（当前选区）；没有就空 */
  initialQuery?: string;
  onClose: () => void;
}

/**
 * 编辑器内查找条（P1）。
 *
 * textarea 没有页内查找 API，也不支持给子串加样式；这里做的是：
 * 统计全部匹配、当前第几处、用 textarea 选区定位当前匹配，并在工具条里
 * 显示当前匹配的上下文。全部匹配的高亮受 textarea 原生限制，P1 先不做伪
 * contenteditable/覆盖层，避免破坏输入法、选区和撤销。
 */
export function EditorFindBar({
  content,
  textareaRef,
  initialQuery = '',
  onClose,
}: EditorFindBarProps) {
  const [query, setQuery] = useState(initialQuery);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const matches = useMemo(() => findMatches(content, query), [content, query]);
  const activeMatch: FindMatch | null = matches[activeIndex] ?? null;

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  // 匹配列表变化（正文或查询变了）时把当前项夹在范围内
  useEffect(() => {
    if (matches.length === 0) {
      setActiveIndex(0);
      return;
    }
    setActiveIndex((current) => Math.min(current, matches.length - 1));
  }, [matches.length]);

  // 把当前匹配放回 textarea 选区；焦点留在查找框，方便继续输入/按 Enter
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea || !activeMatch) return;
    textarea.setSelectionRange(activeMatch.start, activeMatch.end);
    textarea.focus({ preventScroll: true });
    inputRef.current?.focus({ preventScroll: true });
  }, [activeMatch, textareaRef]);

  function move(delta: number) {
    if (matches.length === 0) return;
    setActiveIndex((current) => (current + delta + matches.length) % matches.length);
  }

  function close() {
    onClose();
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.focus();
      textarea.setSelectionRange(textarea.selectionStart, textarea.selectionEnd);
    }
  }

  const snippetStart = activeMatch ? Math.max(0, activeMatch.start - 14) : 0;
  const snippetEnd = activeMatch ? Math.min(content.length, activeMatch.end + 14) : 0;
  const before = activeMatch ? content.slice(snippetStart, activeMatch.start) : '';
  const hit = activeMatch ? content.slice(activeMatch.start, activeMatch.end) : '';
  const after = activeMatch ? content.slice(activeMatch.end, snippetEnd) : '';

  return (
    <div
      role="search"
      aria-label="编辑器内查找"
      data-testid="editor-find"
      className="reading-column flex flex-wrap items-center gap-2 border-b border-ink-100 bg-paper-sunken px-3 py-2 text-xs lg:px-1"
    >
      <input
        ref={inputRef}
        aria-label="查找内容"
        placeholder="查找正文"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            move(event.shiftKey ? -1 : 1);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            close();
          }
        }}
        className="min-w-[8rem] flex-1 rounded-lg border border-ink-100 bg-paper px-2.5 py-1.5 text-xs text-ink-900 focus:border-ink-500 focus:outline-none"
      />
      <span aria-live="polite" className={matches.length === 0 ? 'text-ink-300' : 'text-ink-500'}>
        {query.trim()
          ? `${matches.length === 0 ? 0 : activeIndex + 1} / ${matches.length}`
          : '0 / 0'}
      </span>
      <button
        type="button"
        aria-label="上一处"
        disabled={matches.length === 0}
        onClick={() => move(-1)}
        className="rounded-md px-2 py-1 text-ink-500 disabled:opacity-40"
      >
        ↑
      </button>
      <button
        type="button"
        aria-label="下一处"
        disabled={matches.length === 0}
        onClick={() => move(1)}
        className="rounded-md px-2 py-1 text-ink-500 disabled:opacity-40"
      >
        ↓
      </button>
      <button
        type="button"
        aria-label="关闭查找"
        onClick={close}
        className="rounded-md px-2 py-1 text-ink-500"
      >
        ×
      </button>
      {activeMatch ? (
        <span className="min-w-0 basis-full truncate text-[0.6875rem] text-ink-500">
          {snippetStart > 0 ? '…' : ''}
          {before}
          <mark className="rounded bg-accent-soft px-0.5 text-ink-900">{hit}</mark>
          {after}
          {snippetEnd < content.length ? '…' : ''}
        </span>
      ) : query.trim() ? (
        <span className="basis-full text-[0.6875rem] text-ink-500">没有找到匹配内容。</span>
      ) : (
        <span className="basis-full text-[0.6875rem] text-ink-300">
          输入关键词；Enter 下一处，Shift+Enter 上一处，Esc 关闭。
        </span>
      )}
    </div>
  );
}
