import { create } from 'zustand';
import { persist } from 'zustand/middleware';

/**
 * 未采用的 AI 建议：按章保留。
 *
 * 阶段 4 先做会话内；P1 起用 localStorage 跨刷新恢复（仍不进 IndexedDB/备份）。
 * 生成/加工面板关掉不等于作者放弃了建议；切走/刷新再回来必须还能继续审阅。
 */
export type UnreviewedKind = 'generate' | 'revise';
export type UnreviewedIncomplete = 'truncated' | 'aborted' | 'error';

export const UNREVIEWED_STORAGE_KEY = 'myliterature.unreviewed-suggestions';

export interface UnreviewedSuggestion {
  kind: UnreviewedKind;
  text: string;
  at: number;
  /** 中断稿标记：恢复后仍按不完整稿处理（采用需二次确认） */
  incomplete?: UnreviewedIncomplete;
  /**
   * 生成/加工时的正文与选区快照。采用前用它做基准检查；
   * 同一条建议重复标记时保留最早基准，不被后台刷新改写。
   */
  baseline?: {
    content: string;
    selection?: { start: number; end: number; text: string };
  };
}

interface UnreviewedState {
  items: Record<string, UnreviewedSuggestion>;
  mark: (
    chapterId: string,
    kind: UnreviewedKind,
    text: string,
    baseline?: UnreviewedSuggestion['baseline'],
    incomplete?: UnreviewedIncomplete,
  ) => void;
  clear: (chapterId: string) => void;
}

export const useUnreviewedSuggestions = create<UnreviewedState>()(
  persist(
    (set) => ({
      items: {},
      mark: (chapterId, kind, text, baseline, incomplete) =>
        set((state) => {
          if (!chapterId || !text.trim()) return state;
          const previous = state.items[chapterId];
          const keepBaseline = previous?.kind === kind ? (previous.baseline ?? baseline) : baseline;
          // 同一内容重复 mark 不制造新对象：否则面板每次渲染都更新 store，形成死循环
          const sameBaseline =
            previous?.baseline?.content === keepBaseline?.content &&
            previous?.baseline?.selection?.start === keepBaseline?.selection?.start &&
            previous?.baseline?.selection?.end === keepBaseline?.selection?.end &&
            previous?.baseline?.selection?.text === keepBaseline?.selection?.text;
          if (
            previous &&
            previous.kind === kind &&
            previous.text === text &&
            previous.incomplete === incomplete &&
            sameBaseline
          ) {
            return state;
          }
          return {
            items: {
              ...state.items,
              [chapterId]: {
                kind,
                text,
                at: Date.now(),
                ...(keepBaseline ? { baseline: keepBaseline } : {}),
                ...(incomplete ? { incomplete } : {}),
              },
            },
          };
        }),
      clear: (chapterId) =>
        set((state) => {
          if (!state.items[chapterId]) return state;
          const next = { ...state.items };
          delete next[chapterId];
          return { items: next };
        }),
    }),
    {
      name: UNREVIEWED_STORAGE_KEY,
      version: 1,
      partialize: (state) => ({ items: state.items }),
    },
  ),
);

/** 组件用：本章未审阅的 AI 建议 */
export function useUnreviewedSuggestion(chapterId: string): UnreviewedSuggestion | undefined {
  return useUnreviewedSuggestions((state) => state.items[chapterId]);
}
