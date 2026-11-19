import { beforeEach, describe, expect, it } from 'vitest';
import { UNREVIEWED_STORAGE_KEY, useUnreviewedSuggestions } from './unreviewedSuggestions';

beforeEach(() => {
  localStorage.clear();
  useUnreviewedSuggestions.setState({ items: {} });
});

describe('未审阅建议跨刷新持久化', () => {
  it('mark 写入 localStorage，clear 移除', () => {
    useUnreviewedSuggestions.getState().mark(
      'c1',
      'generate',
      '保留的一段建议。',
      {
        content: '原文',
      },
      'truncated',
    );

    const stored = JSON.parse(localStorage.getItem(UNREVIEWED_STORAGE_KEY) ?? '{}');
    expect(stored.state.items.c1).toMatchObject({
      kind: 'generate',
      text: '保留的一段建议。',
      incomplete: 'truncated',
      baseline: { content: '原文' },
    });

    useUnreviewedSuggestions.getState().clear('c1');
    const after = JSON.parse(localStorage.getItem(UNREVIEWED_STORAGE_KEY) ?? '{}');
    expect(after.state.items.c1).toBeUndefined();
  });
});
