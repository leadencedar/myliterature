import { describe, expect, it } from 'vitest';
import { findMatches } from './editorFind';

describe('编辑器内查找', () => {
  it('返回全部非重叠匹配，忽略大小写', () => {
    expect(findMatches('Rain rain RAIN', 'rain')).toEqual([
      { start: 0, end: 4 },
      { start: 5, end: 9 },
      { start: 10, end: 14 },
    ]);
  });

  it('空查询/空正文/无匹配返回空', () => {
    expect(findMatches('正文', '')).toEqual([]);
    expect(findMatches('', '正文')).toEqual([]);
    expect(findMatches('正文', '不存在')).toEqual([]);
  });

  it('中文按字符位置返回，首尾与连续出现都覆盖', () => {
    expect(findMatches('雪落雪又落雪', '雪')).toEqual([
      { start: 0, end: 1 },
      { start: 2, end: 3 },
      { start: 5, end: 6 },
    ]);
  });
});
