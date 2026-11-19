import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearLastEditorChapter,
  editorPositionKey,
  loadEditorPosition,
  loadLastEditorChapter,
  saveEditorPosition,
  saveLastEditorChapter,
} from './editorPosition';

beforeEach(() => localStorage.clear());

describe('编辑器位置存储', () => {
  it('按章保存/读取滚动与选区', () => {
    saveEditorPosition('c1', {
      scrollTop: 120,
      textareaScrollTop: 240,
      selectionStart: 3,
      selectionEnd: 8,
      updatedAt: 42,
    });
    expect(localStorage.getItem(editorPositionKey('c1'))).not.toBeNull();
    expect(loadEditorPosition('c1')).toEqual({
      scrollTop: 120,
      textareaScrollTop: 240,
      selectionStart: 3,
      selectionEnd: 8,
      updatedAt: 42,
    });
    expect(loadEditorPosition('c2')).toBeNull();
  });

  it('坏数据/负数/非数字直接忽略，不让恢复流程抛错', () => {
    localStorage.setItem(editorPositionKey('c1'), '{}');
    expect(loadEditorPosition('c1')).toBeNull();
    localStorage.setItem(
      editorPositionKey('c1'),
      JSON.stringify({ scrollTop: -1, selectionStart: 0, selectionEnd: 0, updatedAt: 0 }),
    );
    expect(loadEditorPosition('c1')).toBeNull();
    localStorage.setItem(
      editorPositionKey('c1'),
      JSON.stringify({ scrollTop: 0, selectionStart: 'x', selectionEnd: 0, updatedAt: 0 }),
    );
    expect(loadEditorPosition('c1')).toBeNull();
  });
});

describe('上次打开的章节', () => {
  it('按作品保存/读取，只对同一作品生效；可清除', () => {
    saveLastEditorChapter('n1', 'c1');
    expect(loadLastEditorChapter('n1')).toBe('c1');
    expect(loadLastEditorChapter('n2')).toBeNull();

    clearLastEditorChapter('n2');
    expect(loadLastEditorChapter('n1')).toBe('c1');

    clearLastEditorChapter('n1');
    expect(loadLastEditorChapter('n1')).toBeNull();
  });

  it('坏数据忽略', () => {
    localStorage.setItem('myliterature.last-editor-chapter', '{bad');
    expect(loadLastEditorChapter('n1')).toBeNull();
  });
});
