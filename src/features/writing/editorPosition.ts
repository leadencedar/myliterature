/**
 * 编辑器位置（P1）：按章保存滚动位置与选区。
 *
 * 只存本机 localStorage，不进 IndexedDB/备份：这是「这台设备上回到上次位置」的
 * 使用偏好，不是作品数据。P0 只保证会话内；P1 才跨刷新恢复。
 */
export interface EditorPosition {
  /** 编辑器外层（标题/状态行所在滚动容器）的滚动位置 */
  scrollTop: number;
  /** textarea 自身滚动位置：长正文通常滚这里，不是外层 */
  textareaScrollTop: number;
  selectionStart: number;
  selectionEnd: number;
  updatedAt: number;
}

const STORAGE_PREFIX = 'myliterature.editor-position.';

export function editorPositionKey(chapterId: string): string {
  return `${STORAGE_PREFIX}${chapterId}`;
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** 读取时做一次收窄：localStorage 可能被手改/旧版本写坏，坏数据直接忽略 */
export function loadEditorPosition(chapterId: string): EditorPosition | null {
  try {
    const raw = localStorage.getItem(editorPositionKey(chapterId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    if (
      !finiteNonNegative(record.scrollTop) ||
      !finiteNonNegative(record.selectionStart) ||
      !finiteNonNegative(record.selectionEnd) ||
      !finiteNonNegative(record.updatedAt)
    ) {
      return null;
    }
    return {
      scrollTop: record.scrollTop,
      textareaScrollTop: finiteNonNegative(record.textareaScrollTop) ? record.textareaScrollTop : 0,
      selectionStart: Math.floor(record.selectionStart),
      selectionEnd: Math.floor(record.selectionEnd),
      updatedAt: record.updatedAt,
    };
  } catch {
    return null;
  }
}

export function saveEditorPosition(chapterId: string, position: EditorPosition): void {
  try {
    localStorage.setItem(editorPositionKey(chapterId), JSON.stringify(position));
  } catch {
    // 存储空间满/隐私模式：位置恢复是增强项，不能影响正文保存
  }
}

// ---------------------------------------------------------------- 上次打开的章节

const LAST_CHAPTER_KEY = 'myliterature.last-editor-chapter';

interface LastEditorChapter {
  novelId: string;
  chapterId: string;
  updatedAt: number;
}

/**
 * 只记「上次还在编辑器里的章节」：显式点返回会清掉，刷新/崩溃时保留。
 * 与位置分开存，因为恢复到哪章和恢复到章内哪里是两件事。
 */
export function saveLastEditorChapter(novelId: string, chapterId: string): void {
  try {
    const value: LastEditorChapter = { novelId, chapterId, updatedAt: Date.now() };
    localStorage.setItem(LAST_CHAPTER_KEY, JSON.stringify(value));
  } catch {
    // 位置恢复是增强项，不因存储失败影响正文
  }
}

export function loadLastEditorChapter(novelId: string): string | null {
  try {
    const raw = localStorage.getItem(LAST_CHAPTER_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    if (
      record.novelId !== novelId ||
      typeof record.chapterId !== 'string' ||
      !record.chapterId ||
      !finiteNonNegative(record.updatedAt)
    ) {
      return null;
    }
    return record.chapterId;
  } catch {
    return null;
  }
}

export function clearLastEditorChapter(novelId: string): void {
  try {
    const raw = localStorage.getItem(LAST_CHAPTER_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      (parsed as Record<string, unknown>).novelId === novelId
    ) {
      localStorage.removeItem(LAST_CHAPTER_KEY);
    }
  } catch {
    // 损坏的键清不掉也不影响；下次 save 会覆盖
  }
}
