import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import type { ContextRequest } from '@/context/ContextBuilder';
import type { NovelRepository } from '@/data/NovelRepository';
import { useRepository } from '@/data/RepositoryProvider';
import { useInvalidate } from '@/data/useRepoQuery';
import { countWords } from '@/domain/primitives';
import type { Chapter, Proposal, SideStory } from '@/domain/schema';
import { chapterLabel } from '@/domain/sideStory';
import { Button, IconButton } from '@/ui/Button';
import { copyText, saveTextFile } from '@/ui/download';
import { ConfirmDialog, Sheet } from '@/ui/Sheet';
import { BackIcon, TrashIcon, UndoIcon } from '@/ui/icons';
import { detectLanguage, needsTranslationToChinese } from '@/domain/language';
import { normsInScope } from '@/domain/writingNorm';
import { useLlm } from '@/llm/useLlm';
import { recordProgress } from '../plan/recordProgress';
import { useScenarioChapterContext } from '../scenario/useScenarioChapterContext';
import { ArchiveInboxSheet } from './ArchiveInboxSheet';
import { archiveChapter, type ArchiveChapterResult } from './archiveChapter';
import { useArchiveSettings } from './archiveSettings';
import { ChapterSummarySheet } from './ChapterSummarySheet';
import { TranslateSheet } from './TranslateSheet';
import { GenerateChapterSheet } from './GenerateChapterSheet';
import { useIncompleteDraft, useIncompleteDrafts } from './incompleteDrafts';
import { EditorFindBar } from './EditorFindBar';
import { loadEditorPosition, saveEditorPosition, type EditorPosition } from './editorPosition';
import { useUnreviewedSuggestion, useUnreviewedSuggestions } from './unreviewedSuggestions';
import { NormCheckSheet, type NormCheckSession } from './NormCheckSheet';
import { StyleCheckSheet } from './StyleCheckSheet';
import type { StyleCheckIssue } from '@/features/style/styleCheck';
import { displayNormTitle, locateQuote, type ResolvedCheckIssue } from './normCheck';
import { ReviseSheet } from './ReviseSheet';
import {
  applyRevision,
  findReviseAction,
  normalizeSelection,
  selectionAtEnd,
  type ReviseAction,
} from './revise';

const AUTOSAVE_DELAY = 800;
/** 「按规范检查」禁用原因的显示时长 */
const CHECK_REASON_MS = 3000;
/**
 * 标题长度上限，与 ChapterSchema 的 title max(200) 保持一致。
 *
 * 超长标题会让整次 updateChapter 的 Zod 校验失败 —— 连同一 patch 里的正文都写不进去，
 * 且重试永远不会成功。所以输入层必须先挡住。
 */
const TITLE_MAX_LENGTH = 200;

type SaveState = 'saved' | 'pending' | 'saving' | 'error';

const SAVE_LABELS: Record<SaveState, string> = {
  saved: '已保存',
  pending: '有未保存更改',
  saving: '正在保存…',
  error: '保存失败',
};

/** 保存成功时间：用落库后的 updatedAt，不让 UI 自己猜 */
function formatSaveTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/**
 * 正在后台跑的归档任务（按章节 id 去重）。
 *
 * 编辑器可能在 React StrictMode 下重复挂载，作者也可能在「完成 → 草稿 → 完成」
 * 之间连点；同一章任何时刻只允许一次付费调用，后来的调用复用同一个 Promise。
 * 放 module 级而不是组件 state：重挂载后 state 会丢，而请求还在飞。
 */
const inFlightArchives = new Map<string, Promise<ArchiveChapterResult>>();

type ArchiveState =
  | { kind: 'idle' }
  | { kind: 'running' }
  | {
      kind: 'done';
      batchId: string;
      /** 本批全部 pending（摘要 + 进展 + 条目），M2.1 起状态行用这个口径 */
      pendingTotal: number;
      entryCount: number;
      summaryCreated: boolean;
      entriesDegraded: boolean;
    }
  | { kind: 'error'; message: string }
  /** 自动归档被关掉：只提示可手动补摘要，不自动调用 */
  | { kind: 'manual' }
  /** 没配置模型：不自动调用，提示去设置 */
  | { kind: 'unconfigured' };

/** 提案 payload 是 unknown，读字段前先收窄成对象 */
function proposalPayload(proposal: Proposal): Record<string, unknown> | undefined {
  const payload = proposal.payload;
  return payload !== null && typeof payload === 'object'
    ? (payload as Record<string, unknown>)
    : undefined;
}

/**
 * 本章是否已有待确认的归档提案（design §6.5）：挂载时恢复「待确认」态，不重跑。
 *
 * 归属判定：摘要提案按 `payload.chapterId`；条目提案按 `payload.sourceChapterIds`。
 * 找到所属批次后统计**整批** pending（摘要 + 进展 + 条目）—— 状态行要给完整的待确认量，
 * 只数条目会让作者低估（M2.1）。
 */
async function findPendingArchive(
  repository: NovelRepository,
  novelId: string,
  chapterId: string,
): Promise<{ batchId: string; pendingTotal: number } | null> {
  const pending = await repository.listProposals(novelId, { status: 'pending' });
  const owned = pending.filter((proposal) => {
    const payload = proposalPayload(proposal);
    if (!payload) return false;
    if (proposal.target === 'chapterSummary') return payload.chapterId === chapterId;
    if (proposal.target === 'knowledgeEntry') {
      const sources = payload.sourceChapterIds;
      return Array.isArray(sources) && sources.includes(chapterId);
    }
    return false;
  });
  const anchor = owned[0];
  if (!anchor?.batchId) return null;
  const pendingTotal = pending.filter((proposal) => proposal.batchId === anchor.batchId).length;
  return { batchId: anchor.batchId, pendingTotal };
}

interface ChapterEditorScreenProps {
  chapter: Chapter;
  /** 构建生成上下文所需的数据；targetChapterId 由本组件补上 */
  // excludedNormIds 是生成 / 加工面板各自的本次状态，编辑器不持有
  context: Omit<
    ContextRequest,
    'selectedEntryIds' | 'recentSummaryCount' | 'targetChapterId' | 'excludedNormIds'
  >;
  /** 外传章节所属的外传；主线章节不传 */
  sideStory?: SideStory;
  onClose: () => void;
  /**
   * 呈现方式：默认 `modal`（现有全屏对话框）；阶段 2 起工作台中栏用 `inline`。
   * inline 不声明 aria-modal，由外层工作台负责焦点与滚动。
   */
  presentation?: 'modal' | 'inline';
  /** 给工作台父级用：切章前先 await flush()，失败则不要切 */
  editorRef?: Ref<ChapterEditorHandle>;
}

/** 编辑器对外暴露的最小命令面（阶段 2：切章/离开前保存）。 */
export interface ChapterEditorHandle {
  flush: () => Promise<boolean>;
  /** 是否还有未落盘内容（用于路由离开守卫） */
  hasPendingChanges: () => boolean;
  /** 明确放弃待保存内容（守卫里选择「放弃修改并离开」时用） */
  discard: () => void;
  /** 作者备忘：并入编辑器串行保存队列，保存失败时与正文一样可重试 */
  saveNote: (note: string) => Promise<boolean>;
  /** 移动端底部 AI 菜单：打开生成面板 */
  openGenerate: () => void;
  /** 移动端底部 AI 菜单：打开段落加工（按当前选区） */
  openRevise: () => void;
}

/**
 * 章节编辑器。
 *
 * 做成覆盖全屏的面板而不是底部抽屉：写作需要尽可能大的可视区域，
 * 抽屉的圆角、遮罩和留白在三千字的正文面前都是浪费。
 *
 * 保存采用防抖自动保存 —— 移动端随时可能被来电或切后台打断，
 * 指望用户记得按保存是不现实的。标题栏实时显示保存状态，让用户对
 * 「我的字有没有丢」始终有把握。
 */
export function ChapterEditorScreen({
  chapter,
  context,
  sideStory,
  onClose,
  presentation = 'modal',
  editorRef,
}: ChapterEditorScreenProps) {
  const inline = presentation === 'inline';
  const repository = useRepository();
  const invalidate = useInvalidate();
  // 只用来判断「按规范检查」入口是否可用；真正的检查请求在面板里发
  const llm = useLlm();

  // 采用了截断/中断稿的会话内留痕（P0）：只放内存，切「已完成」或完整采用时清除
  const incompleteDraft = useIncompleteDraft(chapter.id);
  const markIncomplete = useIncompleteDrafts((state) => state.markIncomplete);
  const clearIncomplete = useIncompleteDrafts((state) => state.clearIncomplete);
  const unreviewedSuggestion = useUnreviewedSuggestion(chapter.id);
  const clearUnreviewed = useUnreviewedSuggestions((state) => state.clear);

  // 初值只在挂载时取。调用方用 key={chapter.id} 保证换章节时重新挂载
  const [title, setTitle] = useState(chapter.title);
  const [content, setContent] = useState(chapter.content);
  const [status, setStatus] = useState<Chapter['status']>(chapter.status);
  const [saveState, setSaveState] = useState<SaveState>('saved');
  /** 最近一次成功落库的时间（updatedAt）；初始值来自已加载章节 */
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(chapter.updatedAt || null);
  const [generateOpen, setGenerateOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [reviseOpen, setReviseOpen] = useState(false);
  const [translateOpen, setTranslateOpen] = useState(false);
  /**
   * 翻译前的原文备份。
   *
   * 与 `chapter.sourceContent` 同源，但**以本地 state 为准**：`chapter` 是父级
   * 查询的快照，采用译文后要等它刷新回来才会带上原文，这中间「重译」入口会闪一下不见。
   * 本地 state 立即生效，也就不必依赖上游刷新的时机。
   */
  const [sourceBackup, setSourceBackup] = useState(chapter.sourceContent);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [selectionRange, setSelectionRange] = useState({ start: 0, end: 0 });
  /** 后台归档的会话内状态（design §3）：不阻塞编辑，不打开 Sheet */
  const [archiveState, setArchiveState] = useState<ArchiveState>({ kind: 'idle' });
  const [archiveInboxOpen, setArchiveInboxOpen] = useState(false);
  const archiveSettings = useArchiveSettings();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const positionSnapshotRef = useRef<EditorPosition | null>(null);

  /**
   * 「按规范检查」的会话状态：只存在编辑器这次挂载里，离开或换章即丢。
   * 不落库：检查便宜可重跑，而正文一改结果就过期，库里留一份过期判断只会误导
   */
  const [normCheckOpen, setNormCheckOpen] = useState(false);
  /** 文风漂移检查面板：只读诊断，结果只存在本次会话 */
  const [styleCheckOpen, setStyleCheckOpen] = useState(false);
  const [normCheck, setNormCheck] = useState<NormCheckSession | null>(null);
  const [ignoredKeys, setIgnoredKeys] = useState<string[]>([]);
  const [checkReason, setCheckReason] = useState<string | null>(null);
  /** 禁用原因的计时器放 ref：再次点击与卸载时要能清掉，避免卸载后还 setState（遗留 #7） */
  const checkReasonTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * 段落加工面板的预填值。由编辑器持有而不是面板：「按建议改写」设置它，
   * 底栏「加工这一段」与面板关闭时清空，之后的普通加工就不会带上旧建议
   */
  const [reviseSeed, setReviseSeed] = useState<{
    action: ReviseAction;
    instruction: string;
  } | null>(null);
  /** 采用前基准：生成面板打开时的正文、加工面板打开时的选区 */
  const generateBaselineRef = useRef<string | null>(null);
  const reviseBaselineRef = useRef<{
    content: string;
    start: number;
    end: number;
    text: string;
  } | null>(null);
  /** 基准已变：展示冲突并让作者选择查看原文/重新生成/取消 */
  const [adoptionConflict, setAdoptionConflict] = useState<{
    kind: 'generate' | 'revise';
    original: string;
  } | null>(null);
  const [showAdoptionOriginal, setShowAdoptionOriginal] = useState(false);

  /**
   * 挂载时恢复本章的归档状态（design §6.5）：只查 pending、不重跑。
   * 这样重新打开一个「已完成但还没确认档案」的章节时，作者仍然看得到入口；
   * React StrictMode 下 effect 跑两遍也只是两次只读查询。
   */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const pending = await findPendingArchive(repository, context.novel.id, chapter.id);
        if (!cancelled && pending) {
          // 只在还没有状态时恢复：查询期间作者可能刚触发归档，别用旧 pending 覆盖新状态
          setArchiveState((current) =>
            current.kind === 'idle'
              ? {
                  kind: 'done',
                  ...pending,
                  entryCount: 0,
                  summaryCreated: true,
                  entriesDegraded: false,
                }
              : current,
          );
        }
      } catch {
        // 只是恢复提示；查询失败不影响写作，下次标完成会重新归档
      }
    })();
    return () => {
      cancelled = true;
    };
    // chapter.id 变化由调用方 key 保证重新挂载；novelId 不变
  }, [repository, context.novel.id, chapter.id]);

  const hasSummary = context.summaries.some((item) => item.chapterId === chapter.id);
  /** 已完成但没有摘要：摘要链在这里断了，需要提醒 */
  const needsSummary = status === 'done' && !hasSummary;

  /**
   * 大纲节点完成提示（design §3）：本章与同节点下的所有章节都已完成、
   * 且节点本身还没标完成时才提示。只提示，点击才写 —— 不自动改大纲状态。
   */
  const outlineNode = chapter.outlineNodeId
    ? context.outline.find((item) => item.id === chapter.outlineNodeId)
    : undefined;
  /** 本次会话内已处理（标完成或点「知道了」）后不再提示；不写任何状态 */
  const [outlinePromptDismissed, setOutlinePromptDismissed] = useState(false);
  const outlineChapters = chapter.outlineNodeId
    ? context.chapters.filter((item) => item.outlineNodeId === chapter.outlineNodeId)
    : [];
  const allOutlineChaptersDone =
    outlineChapters.length > 0 &&
    outlineChapters.every((item) =>
      item.id === chapter.id ? status === 'done' : item.status === 'done',
    );
  const canMarkOutlineDone =
    status === 'done' &&
    !outlinePromptDismissed &&
    outlineNode !== undefined &&
    outlineNode.status !== 'done' &&
    allOutlineChaptersDone;

  async function markOutlineDone() {
    if (!outlineNode) return;
    try {
      await repository.updateOutlineNode(outlineNode.id, { status: 'done' });
      setOutlinePromptDismissed(true);
      invalidate();
    } catch {
      // 写失败就保持提示，作者可以再点一次
    }
  }

  /**
   * 撤销栈。
   *
   * 自己维护而不是靠浏览器：程序化修改 value 会清掉 textarea 的原生撤销历史，
   * 而 AI 改写恰恰是最需要「一键还原」的操作 —— 用户敢不敢试，取决于能不能退回来。
   */
  const historyRef = useRef<{ before: string; after: string }[]>([]);
  const [canUndo, setCanUndo] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findInitialQuery, setFindInitialQuery] = useState('');
  /** 撤销被后续编辑挡住时，展示改前全文供复制/另存 */
  const [undoConflict, setUndoConflict] = useState<string | null>(null);
  const [undoCopyStatus, setUndoCopyStatus] = useState<string | null>(null);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 待保存的内容。放 ref 里以便离场时立即冲刷 */
  const pendingRef = useRef<Partial<Chapter> | null>(null);
  /**
   * 保存串行队列：防抖、Ctrl+S、AI 采用、退出冲刷都从这里排队。
   * 同一时刻只允许一次 updateChapter 在飞 —— 否则后发请求可能带着更早的快照
   * 覆盖先发请求，失败提示也会互相打架。
   */
  const saveChainRef = useRef<Promise<boolean>>(Promise.resolve(true));
  /** 最近一次保存失败的原因：退出被拦时告诉作者到底怎么了 */
  const [saveError, setSaveError] = useState<string | null>(null);
  /** 退出时保存仍失败：编辑器不关闭，让作者选择重试还是放弃未保存修改 */
  const [exitBlocked, setExitBlocked] = useState(false);
  /** 作者明确放弃未保存修改：之后失败的保存不再把数据塞回队列 */
  const discardRef = useRef(false);
  /** 写作进度统计失败：正文已保存，但当天产出没记上，需要让作者看见 */
  const [progressIssue, setProgressIssue] = useState(false);

  /**
   * 已计入当日产出的字数基准，以及本章是否已计过「完成一章」。
   *
   * 进度记录挂在保存动作上而不是单独的按钮：写作计划要有意义，就必须
   * 自动统计，指望用户每天手动汇报产出等于这个功能不存在。
   * 完成计数在编辑器的一次挂载周期内只记一次，避免反复切换状态刷进度。
   */
  const recordedWordsRef = useRef(countWords(chapter.content));
  const countedDoneRef = useRef(chapter.status === 'done');

  /**
   * 待保存内容落盘，返回是否真正保存成功。
   *
   * 三条保证（对应 2026-11-01 审计 §3.1）：
   * 1. 串行：所有调用方排队，前一次写完才轮到下一次，不会互相覆盖；
   * 2. 失败可重试：写库失败时把本次 patch 合并回待保存队列（后来的输入优先），
   *    Ctrl+S / 退出冲刷会再次尝试，不会「失败一次就永久丢」；
   * 3. 正文与进度统计分开：进度写失败不改「保存失败」，也不推进字数基准，
   *    下次保存会把这段增量补记回来。
   */
  const flush = useRef((): Promise<boolean> => {
    const run = async (): Promise<boolean> => {
      const patch = pendingRef.current;
      if (!patch) return true;
      pendingRef.current = null;
      setSaveState('saving');
      let saved: Chapter;
      try {
        saved = await repository.updateChapter(chapter.id, patch);
      } catch (cause) {
        if (!discardRef.current) {
          // 把这次没写进去的数据放回队列；期间的新输入优先，别用旧 patch 覆盖
          pendingRef.current = { ...patch, ...(pendingRef.current ?? {}) };
        }
        setSaveError(cause instanceof Error ? cause.message : '保存失败');
        setSaveState('error');
        return false;
      }
      // 正文已经落盘：下面这段失败不能再报「保存失败」，否则作者会以为正文丢了
      setSaveError(null);
      const justCompleted = saved.status === 'done' && !countedDoneRef.current;
      const wordsDelta = saved.wordCount - recordedWordsRef.current;
      try {
        await recordProgress(repository, saved.novelId, {
          words: wordsDelta,
          chaptersCompleted: justCompleted ? 1 : 0,
        });
        // 只有进度真的写成功才推进基准；否则下次保存会把这段增量重新记一次
        recordedWordsRef.current = saved.wordCount;
        if (justCompleted) countedDoneRef.current = true;
        setProgressIssue(false);
      } catch {
        // 进度记录失败不影响正文保存；基准不推进，下次保存补记。
        // 但要给作者一个可见提示：状态行显示「已保存」的同时说明进度没记上
        setProgressIssue(true);
      }
      setLastSavedAt(saved.updatedAt);
      invalidate();
      setSaveState('saved');
      return true;
    };
    // 排到队尾；前一个任务无论成败都继续，一次失败不能卡死后续保存
    const next = saveChainRef.current.then(run, run);
    saveChainRef.current = next;
    return next;
  });

  useImperativeHandle(
    editorRef,
    () => ({
      flush: () => flush.current(),
      hasPendingChanges: () => pendingRef.current !== null,
      discard: () => {
        discardRef.current = true;
        if (timerRef.current) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        pendingRef.current = null;
      },
      saveNote: (note) => {
        scheduleSave({ note });
        return flush.current();
      },
      openGenerate: () => openGenerateSheet(),
      openRevise: () => openReviseSheet(),
    }),
    [],
  );

  function scheduleSave(patch: Partial<Chapter>) {
    pendingRef.current = { ...pendingRef.current, ...patch };
    setSaveState('pending');
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => void flush.current(), AUTOSAVE_DELAY);
  }

  useEffect(
    () => () => {
      if (checkReasonTimerRef.current) clearTimeout(checkReasonTimerRef.current);
    },
    [],
  );

  // 卸载时把未落盘的改动立刻写出去，别等防抖
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      void flush.current();
    },
    [],
  );

  /**
   * 切后台 / 关页时再兜底冲刷一次。
   *
   * 卸载冲刷覆盖不到「页面被切走后进程被杀」：移动端来电、切 App 都是这条路径，
   * 防抖计时器根本等不到。这里只能尽力而为（异步写不保证完成），
   * 真正的一致性仍靠下一次打开时补写。
   */
  useEffect(() => {
    function flushOnHide() {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
      void flush.current();
    }
    function onVisibilityChange() {
      if (document.visibilityState === 'hidden') flushOnHide();
    }
    window.addEventListener('pagehide', flushOnHide);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', flushOnHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  /** 立即落盘，不等防抖 */
  function saveNow() {
    if (timerRef.current) clearTimeout(timerRef.current);
    void flush.current();
  }

  /**
   * 后台归档当前章节（design §3 / §6.5）。
   *
   * 用编辑器里的最新正文，不等防抖保存 —— 作者刚打完最后一句就点完成时，
   * 库里的版本可能还差这 800ms。失败只更新状态行，不弹窗、不打断写作；
   * 归档服务「失败不写任何提案」，所以重试是安全的。
   */
  async function runArchive() {
    const chapterSnapshot: Chapter = { ...chapter, title, content, status: 'done' };
    let task = inFlightArchives.get(chapter.id);
    if (!task) {
      const settings = useArchiveSettings.getState();
      task = archiveChapter(
        { repository, llm },
        {
          novel: context.novel,
          chapter: chapterSnapshot,
          chapters: context.chapters,
          summaries: context.summaries,
          entries: context.entries,
          categories: context.categories,
          ...(sideStory ? { sideStory } : {}),
          ...(context.writingNorms ? { writingNorms: context.writingNorms } : {}),
          options: { extractEntries: settings.extractEntries },
        },
      ).finally(() => {
        inFlightArchives.delete(chapter.id);
      });
      inFlightArchives.set(chapter.id, task);
    }
    setArchiveState({ kind: 'running' });
    try {
      const result = await task;
      // 新提案要尽快出现在页面「待确认」里，也保证 [查看] 能查到
      invalidate();
      setArchiveState({ kind: 'done', ...result });
    } catch (cause) {
      setArchiveState({
        kind: 'error',
        message: cause instanceof Error ? cause.message : '归档失败',
      });
    }
  }

  /**
   * 标记完成时的归档入口。
   * 只在本次会话的 draft→done 转换里调用；打开一个已完成的旧章节不会走到这里。
   */
  function handleMarkedDone() {
    if (!archiveSettings.autoArchive) {
      setArchiveState({ kind: 'manual' });
      return;
    }
    if (!llm.configured) {
      setArchiveState({ kind: 'unconfigured' });
      return;
    }
    void runArchive();
  }

  /**
   * Cmd/Ctrl+S 立即保存。
   *
   * 内容本来就在自动保存，这个快捷键的价值不在于「保住数据」，而在于
   * 桌面端写作者会条件反射地按它 —— 拦不住的话浏览器会弹出「保存网页」对话框，
   * 那才是真的打断。所以要 preventDefault 并顺手把待写内容冲刷掉。
   *
   * **刻意不绑 Esc 关闭编辑器**：中文输入法用 Esc 取消候选词，
   * 写中文的人一分钟能按好几次。这里绑上就等于随机退出编辑器。
   */
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey)) return;
      const key = event.key.toLowerCase();
      if (key === 's') {
        event.preventDefault();
        saveNow();
      } else if (key === 'f') {
        event.preventDefault();
        openFind();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
    // saveNow 只经由 ref 访问最新状态，因此挂一次就够
  }, []);

  /**
   * 返回：先冲刷待保存内容，保存失败就不关闭。
   *
   * 以前这里是「await flush 后无条件 onClose」，写库失败时会把未落盘的修改
   * 直接带走。现在失败就留在编辑器里，由作者选择重试或明确放弃。
   */
  async function closeWithFlush() {
    if (timerRef.current) clearTimeout(timerRef.current);
    const ok = await flush.current();
    if (ok) {
      onClose();
      return;
    }
    setExitBlocked(true);
  }

  /** 保存一直失败时，作者明确选择丢弃未保存修改退出 */
  async function discardAndClose() {
    discardRef.current = true;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    pendingRef.current = null;
    setExitBlocked(false);
    // 等在飞的保存落定，避免它在失败分支里又把数据塞回队列
    await saveChainRef.current;
    onClose();
  }

  /**
   * 写入正文并立即落盘；同时把改动前的内容压入撤销栈。
   * patch 用来把同一次确认动作里的其它字段（如状态退回草稿）并进同一次写库，
   * 不留「正文已替换、状态还是已完成」的中间态。
   */
  async function commitContent(next: string, patch: Partial<Chapter> = {}) {
    historyRef.current.push({ before: content, after: next });
    setCanUndo(true);
    setContent(next);
    // 用户明确确认过的动作，不等防抖
    pendingRef.current = { ...pendingRef.current, content: next, ...patch };
    if (timerRef.current) clearTimeout(timerRef.current);
    await flush.current();
  }

  /**
   * 采用译文。
   *
   * 除了换掉正文，还要把原文存进 `sourceContent` —— 翻译不可逆，
   * 而机器译文一定有需要回头核对原句的地方。同时压入撤销栈，
   * 万一译得不对，一键就能退回外文原稿。
   */
  async function applyTranslation(translated: string, sourceText: string) {
    historyRef.current.push({ before: content, after: translated });
    setCanUndo(true);
    setContent(translated);
    setSourceBackup(sourceText);
    pendingRef.current = {
      ...pendingRef.current,
      content: translated,
      sourceContent: sourceText,
      sourceLanguage: detectLanguage(sourceText),
    };
    saveNow();
    setTranslateOpen(false);
  }

  async function applyGenerated(
    text: string,
    mode: 'replace' | 'append',
    meta?: { incomplete?: 'truncated' | 'aborted' | 'error' },
  ) {
    // 空结果守卫：生成面板已经拦住空流，这里再挡一层 —— 任何调用方都不该拿
    // 空正文（replace 的 next、append 的尾巴）覆盖已有正文，否则会清空章节
    if (!text.trim()) return;
    // 采用前基准检查：优先用建议第一次生成时的正文快照，避免重新打开面板后基准被刷新
    const storedBaseline = useUnreviewedSuggestions.getState().items[chapter.id]?.baseline;
    const baseline = storedBaseline?.content ?? generateBaselineRef.current;
    if (baseline !== null && baseline !== undefined && content !== baseline) {
      setAdoptionConflict({ kind: 'generate', original: baseline });
      return;
    }
    const next = mode === 'append' ? `${content.trimEnd()}\n\n${text.trim()}` : text.trim();
    // 与确认文案「采用后本章仍是草稿」一致：已完成章节不能留半章当定稿。
    // 状态与正文放进同一次写库；摘要等作者重新标完成时再生成，这里不自动触发
    const demoteToDraft = Boolean(meta?.incomplete) && status === 'done';
    await commitContent(next, demoteToDraft ? { status: 'draft' } : {});
    if (demoteToDraft) setStatus('draft');
    // 不完整稿的采用事实跟着这次写入走：留在标题栏下方，提醒作者补完再标完成。
    // 完整采用则清掉之前的提醒（作者可能已经补写或重新生成了完整稿）
    if (meta?.incomplete) markIncomplete(chapter.id);
    else clearIncomplete(chapter.id);
    generateBaselineRef.current = null;
    clearUnreviewed(chapter.id);
  }

  async function applyRevised(replacement: string, action: ReviseAction) {
    const stored = useUnreviewedSuggestions.getState().items[chapter.id];
    const baseline =
      stored?.kind === 'revise' && stored.baseline
        ? {
            content: stored.baseline.content,
            start: stored.baseline.selection?.start ?? selectionRange.start,
            end: stored.baseline.selection?.end ?? selectionRange.end,
            text: stored.baseline.selection?.text ?? '',
          }
        : reviseBaselineRef.current;
    if (
      baseline &&
      (content !== baseline.content ||
        normalizeSelection(content, baseline.start, baseline.end).text !== baseline.text)
    ) {
      setAdoptionConflict({ kind: 'revise', original: baseline.text });
      return;
    }
    const actionDef = findReviseAction(action);
    const start = baseline?.start ?? selectionRange.start;
    const end = baseline?.end ?? selectionRange.end;
    const selection = actionDef.requiresSelection
      ? normalizeSelection(content, start, end)
      : normalizeSelection(content, start, end).text.trim()
        ? normalizeSelection(content, start, end)
        : selectionAtEnd(content);
    await commitContent(applyRevision(content, selection, replacement, actionDef));
    reviseBaselineRef.current = null;
    clearUnreviewed(chapter.id);
  }

  async function undo() {
    const entry = historyRef.current[historyRef.current.length - 1];
    if (!entry) return;
    // 采用后作者又改过正文：整段回滚会吞掉后续编辑，改为展示改前版本
    if (content !== entry.after) {
      setUndoConflict(entry.before);
      return;
    }
    historyRef.current.pop();
    setCanUndo(historyRef.current.length > 0);
    setContent(entry.before);
    pendingRef.current = { ...pendingRef.current, content: entry.before };

    /**
     * 撤销的正好是那次翻译：把原文备份一并清掉。
     * 否则这一章会同时是「正文为原文」和「译过一次」，
     * 界面上会挂着一个「重译」按钮，而它其实什么都没译过。
     */
    if (sourceBackup.trim() && entry.before === sourceBackup) {
      setSourceBackup('');
      pendingRef.current = { ...pendingRef.current, sourceContent: '', sourceLanguage: '' };
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    await flush.current();
  }

  /** 在打开加工面板前记下正文与选区；采用时用它做基准检查 */
  function rememberReviseBaseline() {
    const element = textareaRef.current;
    const start = element?.selectionStart ?? selectionRange.start;
    const end = element?.selectionEnd ?? selectionRange.end;
    reviseBaselineRef.current = {
      content,
      start,
      end,
      text: normalizeSelection(content, start, end).text,
    };
  }

  function openReviseSheet() {
    // 同步 DOM 选区到 state，再记采用基准（两者来源不同：一个给面板，一个给采用检查）
    captureSelection();
    rememberReviseBaseline();
    setReviseSeed(null);
    setReviseOpen(true);
  }

  function openGenerateSheet() {
    generateBaselineRef.current = content;
    setGenerateOpen(true);
  }

  /** 编辑器滚动的真正容器：工作台里是 editor-pane，弹层兜底到 main */
  function scrollContainerFor(element: HTMLTextAreaElement | null): HTMLElement | null {
    if (!element) return null;
    return (
      (element.closest('[data-testid="editor-pane"]') as HTMLElement | null) ??
      (element.closest('main') as HTMLElement | null)
    );
  }

  // 跨刷新恢复：挂载后把上次的滚动位置与选区放回去（位置只影响光标，不写入正文）
  useEffect(() => {
    const saved = loadEditorPosition(chapter.id);
    if (!saved) return;
    const frame = window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      const max = textarea.value.length;
      const start = Math.min(saved.selectionStart, max);
      const end = Math.min(Math.max(saved.selectionEnd, start), max);
      textarea.setSelectionRange(start, end);
      setSelectionRange({ start, end });
      positionSnapshotRef.current = { ...saved, selectionStart: start, selectionEnd: end };
      textarea.scrollTop = saved.textareaScrollTop;
      const container = scrollContainerFor(textarea);
      if (container) container.scrollTop = saved.scrollTop;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [chapter.id]);

  // 记录位置：选区/点击/滚动都算；防抖写 localStorage，卸载/刷新时只持久化最近一次捕获
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const editor = textarea;
    const container = scrollContainerFor(editor);
    let timer: ReturnType<typeof setTimeout> | null = null;

    function capture() {
      positionSnapshotRef.current = {
        scrollTop: container?.scrollTop ?? 0,
        textareaScrollTop: editor.scrollTop,
        selectionStart: editor.selectionStart,
        selectionEnd: editor.selectionEnd,
        updatedAt: Date.now(),
      };
    }

    function persist() {
      if (positionSnapshotRef.current) {
        saveEditorPosition(chapter.id, positionSnapshotRef.current);
      }
    }

    function schedule() {
      capture();
      if (timer) clearTimeout(timer);
      timer = setTimeout(persist, 300);
    }

    editor.addEventListener('select', schedule);
    editor.addEventListener('keyup', schedule);
    editor.addEventListener('click', schedule);
    editor.addEventListener('scroll', schedule, { passive: true });
    container?.addEventListener('scroll', schedule, { passive: true });
    // 刷新/关闭页面前同步存一次；只写最近一次捕获，避免浏览器已在卸载时把 DOM 值重置成 0
    window.addEventListener('pagehide', persist);

    return () => {
      if (timer) clearTimeout(timer);
      persist();
      window.removeEventListener('pagehide', persist);
      editor.removeEventListener('select', schedule);
      editor.removeEventListener('keyup', schedule);
      editor.removeEventListener('click', schedule);
      editor.removeEventListener('scroll', schedule);
      container?.removeEventListener('scroll', schedule);
    };
  }, [chapter.id]);

  /** 打开编辑器内查找：优先用当前选区作为查询词 */
  function openFind() {
    const element = textareaRef.current;
    const start = element?.selectionStart ?? 0;
    const end = element?.selectionEnd ?? 0;
    const selected = element?.value.slice(start, end).trim() ?? '';
    setFindInitialQuery(selected && !selected.includes('\n') ? selected : '');
    setFindOpen(true);
  }

  /** 记录选区，供段落级操作使用 */
  function captureSelection() {
    const element = textareaRef.current;
    if (!element) return;
    setSelectionRange({ start: element.selectionStart, end: element.selectionEnd });
  }

  async function remove() {
    if (timerRef.current) clearTimeout(timerRef.current);
    pendingRef.current = null;
    await repository.deleteChapter(chapter.id);
    invalidate();
    setConfirmDelete(false);
    onClose();
  }

  /**
   * 由推演沉淀的章节：主线看大纲节点的溯源，外传看章节自己的。推演材料只合进整章生成的 context
   * （见下面的 GenerateChapterSheet），共享的 context 不带它，段落加工等面板拿不到
   */
  const chapterSource =
    chapter.sideStoryId === null
      ? (context.outline.find((node) => node.id === chapter.outlineNodeId)?.scenarioSource ?? null)
      : (chapter.scenarioSource ?? null);
  const scenarioChapter = useScenarioChapterContext({
    novelId: context.novel.id,
    source: chapterSource,
    forkNodeId: sideStory?.scenarioSource?.forkNodeId ?? null,
  });
  const scenarioContext = scenarioChapter?.context ?? undefined;
  const sideBrief = chapter.scenarioSource?.brief.trim() ?? '';

  const wordCount = countWords(content);
  /** 「第 3 章」/「外传·青冥旧事 第 3 章」 */
  const label = chapterLabel(chapter, sideStory ? [sideStory] : (context.sideStories ?? []));

  /** 入口不可用的原因；null 表示可以检查 */
  const checkBlocked =
    normsInScope(context.writingNorms ?? [], 'check').length === 0
      ? '先在知识库添加写作规范（并勾选「检查」作用范围）'
      : !llm.configured
        ? '需要先在「设置」里配置模型'
        : !content.trim()
          ? '本章还没有正文'
          : null;
  const openIssueCount = normCheck
    ? normCheck.issues.filter((issue) => !ignoredKeys.includes(issue.key)).length
    : 0;

  /**
   * 不可用时不用原生 disabled：触屏点下去要能看到原因。
   * 原因 3 秒后消失，再次点击也消失
   */
  function openNormCheck() {
    if (checkReasonTimerRef.current) {
      clearTimeout(checkReasonTimerRef.current);
      checkReasonTimerRef.current = null;
    }
    if (checkBlocked) {
      if (checkReason) {
        setCheckReason(null);
        return;
      }
      setCheckReason(checkBlocked);
      checkReasonTimerRef.current = setTimeout(() => {
        checkReasonTimerRef.current = null;
        setCheckReason(null);
      }, CHECK_REASON_MS);
      return;
    }
    setCheckReason(null);
    setNormCheckOpen(true);
  }

  /**
   * 用当前正文重新定位并选中原句。面板已先用当前正文判断过能否定位，
   * 这里再算一次是为了拿到区间；找不到时什么都不做
   */
  function selectIssueQuote(issue: ResolvedCheckIssue): boolean {
    const range = locateQuote(content, issue.quote);
    if (!range) return false;
    setNormCheckOpen(false);
    const element = textareaRef.current;
    if (element) {
      // focus 之后再设选区，浏览器会把光标滚进视野
      element.focus();
      element.setSelectionRange(range.start, range.end);
    }
    // 同步选区 state：接着点「加工这一段」就是这一句
    setSelectionRange(range);
    return true;
  }

  /** 按建议改写：先定位，再打开段落加工并预填。写入正文仍要作者在加工面板里确认 */
  function reviseIssue(issue: ResolvedCheckIssue) {
    if (!selectIssueQuote(issue)) return;
    rememberReviseBaseline();
    setReviseSeed({
      action: 'rewrite',
      instruction: `按写作规范《${displayNormTitle(issue.normTitle)}》修改：${issue.suggestion}`,
    });
    setReviseOpen(true);
  }

  /**
   * 文风检查的「定位」：用当前正文重新找 excerpt 并选中，关闭文风面板。
   * 只改选区，不写正文；找不到（作者已改过原句）返回 false。
   */
  function selectStyleIssueQuote(issue: StyleCheckIssue): boolean {
    const range = locateQuote(content, issue.excerpt);
    if (!range) return false;
    setStyleCheckOpen(false);
    const element = textareaRef.current;
    if (element) {
      element.focus();
      element.setSelectionRange(range.start, range.end);
    }
    setSelectionRange(range);
    return true;
  }

  /**
   * 文风检查的「按建议改写」：定位后打开段落加工并预填 rewrite + 建议与依据，
   * 仍由作者点「替换原文」才写入。不自动写正文、不出提案。
   */
  function reviseStyleIssue(issue: StyleCheckIssue) {
    if (!selectStyleIssueQuote(issue)) return;
    rememberReviseBaseline();
    setReviseSeed({
      action: 'rewrite',
      instruction: `按文风检查建议修改：${issue.suggestion}（依据：${issue.basis}）`,
    });
    setReviseOpen(true);
  }

  const lastUndoEntry = historyRef.current[historyRef.current.length - 1];
  const undoBlocked = canUndo && lastUndoEntry !== undefined && content !== lastUndoEntry.after;
  const selectedText = normalizeSelection(content, selectionRange.start, selectionRange.end).text;

  /** 保存失败时的「带走草稿」出口：不依赖数据库，把当前标题与正文下载成 txt */
  function exportDraft() {
    const base = (title.trim() || label).replace(/[\\/:*?"<>|]/gu, '-');
    saveTextFile(`${base}-草稿.txt`, `${title}\n\n${content}`);
  }

  return (
    <div
      role={inline ? 'region' : 'dialog'}
      aria-modal={inline ? undefined : 'true'}
      aria-label={
        sideStory
          ? `编辑外传《${sideStory.title}》第 ${chapter.index} 章`
          : `编辑第 ${chapter.index} 章`
      }
      data-testid={inline ? 'chapter-editor-inline' : 'chapter-editor-modal'}
      className={
        inline
          ? 'flex h-full min-h-0 flex-col bg-paper'
          : 'fixed inset-0 z-50 flex flex-col bg-paper'
      }
    >
      {/* 头尾都收进与正文同宽的阅读列：桌面端把返回按钮甩到 1920px 最左边、
          正文却居中在中间，眼睛要来回横跨整个屏幕 */}
      <header className="safe-top shrink-0 border-b border-ink-100 bg-paper/95 backdrop-blur">
        <div className="reading-column flex items-center gap-1 px-2 py-2 lg:px-0">
          <IconButton label="返回" onClick={closeWithFlush}>
            <BackIcon className="h-6 w-6" />
          </IconButton>

          <input
            value={title}
            aria-label="章节标题"
            maxLength={TITLE_MAX_LENGTH}
            placeholder={label}
            onChange={(event) => {
              // 双保险：浏览器 maxlength 之外再截一次，避免程序化输入把超长标题带进保存
              const nextTitle = event.target.value.slice(0, TITLE_MAX_LENGTH);
              setTitle(nextTitle);
              scheduleSave({ title: nextTitle });
            }}
            className="min-w-0 flex-1 bg-transparent px-1 py-1.5 font-medium text-ink-900 placeholder:text-ink-300 focus:outline-none"
          />

          <IconButton label="删除本章" onClick={() => setConfirmDelete(true)}>
            <TrashIcon className="h-5 w-5" />
          </IconButton>
        </div>

        {/* flex-wrap：多了「按规范检查」与「检查文风」后 375px 宽放不下，换行而不是溢出 */}
        <div className="reading-column flex flex-wrap items-center gap-3 gap-y-1.5 px-3 pb-2 text-xs text-ink-500 lg:px-1">
          <span>{label}</span>
          <span>{wordCount} 字</span>
          <span aria-live="polite" className={saveState === 'error' ? 'text-seal' : 'text-ink-300'}>
            <span>{SAVE_LABELS[saveState]}</span>
            {saveState === 'saved' && lastSavedAt ? (
              <span className="text-ink-300"> · {formatSaveTime(lastSavedAt)}</span>
            ) : null}
          </span>
          {/* 单机库没有跨端版本号：按规格明确说「未检测版本」，不假装有冲突检测 */}
          <span
            className="hidden text-[0.625rem] text-ink-300 lg:inline"
            title="当前是单机 IndexedDB，暂不提供跨端版本对照"
          >
            未检测版本
          </span>
          {progressIssue ? (
            <span role="status" className="text-accent">
              写作进度未记录（正文已保存，下次保存补记）
            </span>
          ) : null}
          <button
            type="button"
            aria-label="查找正文"
            onClick={openFind}
            className="rounded-full bg-paper-sunken px-2 py-1 text-[0.6875rem] text-ink-700"
          >
            查找
          </button>
          {/* 桌面端提示快捷键。窄屏没有物理键盘，显示它只是占地方 */}
          <span className="hidden text-ink-300 lg:inline">⌘/Ctrl + S 保存</span>
          {canUndo ? (
            undoBlocked ? (
              <button
                type="button"
                onClick={() => setUndoConflict(lastUndoEntry?.before ?? null)}
                className="inline-flex items-center gap-1 rounded-full bg-paper-sunken px-2 py-1 text-[0.6875rem] text-ink-700"
              >
                查看改前版本
              </button>
            ) : (
              <button
                type="button"
                onClick={undo}
                className="inline-flex items-center gap-1 rounded-full bg-paper-sunken px-2 py-1 text-[0.6875rem] text-ink-700"
              >
                <UndoIcon className="h-3.5 w-3.5" />
                撤销 AI 改动
              </button>
            )
          ) : null}
          {unreviewedSuggestion ? (
            <button
              type="button"
              onClick={
                unreviewedSuggestion.kind === 'generate' ? openGenerateSheet : openReviseSheet
              }
              className="rounded-full bg-accent-soft px-2.5 py-1 text-[0.6875rem] font-medium text-accent"
            >
              继续审阅 AI 建议
            </button>
          ) : null}
          {/* 只在这一章确实需要翻译、或已经译过时出现。
              用 needsTranslationToChinese 而不是 `!== 'zh'`：空白新章节的语种是
              unknown，后者会让每一个刚建的章节都挂着一个翻译按钮 */}
          {needsTranslationToChinese(content) || sourceBackup.trim() ? (
            <button
              type="button"
              onClick={() => setTranslateOpen(true)}
              className="rounded-full bg-accent-soft px-2.5 py-1 text-[0.6875rem] font-medium text-accent"
            >
              {sourceBackup.trim() ? '重译' : '译成中文'}
            </button>
          ) : null}

          {/* 主线与外传章节都显示：外传用同一套规范，前情取外传内此前最近一份摘要。
              ml-auto 从摘要按钮移到这里，让右侧这组按钮仍然靠右 */}
          <button
            type="button"
            aria-disabled={checkBlocked ? 'true' : undefined}
            onClick={openNormCheck}
            className={[
              'ml-auto tap-target inline-flex items-center justify-center rounded-full px-2.5 py-1 text-[0.6875rem] font-medium transition-colors',
              openIssueCount > 0 ? 'bg-accent-soft text-accent' : 'bg-paper-sunken text-ink-500',
              checkBlocked ? 'opacity-60' : '',
            ].join(' ')}
          >
            {openIssueCount > 0 ? `检查结果 ${openIssueCount}` : '按规范检查'}
          </button>

          {/* 文风漂移检查：与「按规范检查」并列；没有正文时禁用（没东西可对照） */}
          <button
            type="button"
            disabled={!content.trim()}
            onClick={() => setStyleCheckOpen(true)}
            className={[
              'tap-target inline-flex items-center justify-center rounded-full px-2.5 py-1 text-[0.6875rem] font-medium transition-colors',
              content.trim()
                ? 'bg-paper-sunken text-ink-500'
                : 'bg-paper-sunken text-ink-300 opacity-60',
            ].join(' ')}
          >
            检查文风
          </button>

          <button
            type="button"
            onClick={() => setSummaryOpen(true)}
            className={[
              'rounded-full px-2.5 py-1 text-[0.6875rem] font-medium transition-colors',
              needsSummary ? 'bg-accent-soft text-accent' : 'bg-paper-sunken text-ink-500',
            ].join(' ')}
          >
            {needsSummary ? '补摘要' : hasSummary ? '摘要' : '写摘要'}
          </button>

          <button
            type="button"
            onClick={() => {
              const next = status === 'done' ? 'draft' : 'done';
              setStatus(next);
              scheduleSave({ status: next });
              // 标完成代表作者认可这是定稿：未完成稿的提醒到此为止
              if (next === 'done') {
                clearIncomplete(chapter.id);
                // design §6.6：不再自动弹摘要面板；改为后台生成档案，不打断收工。
                // 正文为空时不做无意义的付费调用
                if (content.trim()) handleMarkedDone();
                else setArchiveState({ kind: 'idle' });
              } else {
                // 退回草稿：归档状态行不再适用（已产生的 pending 提案仍在，重开会恢复）
                setArchiveState({ kind: 'idle' });
              }
            }}
            className={[
              'rounded-full px-2.5 py-1 text-[0.6875rem] font-medium transition-colors',
              status === 'done' ? 'bg-emerald-50 text-emerald-700' : 'bg-paper-sunken text-ink-500',
            ].join(' ')}
          >
            {status === 'done' ? '已完成' : '草稿'}
          </button>
        </div>
        {/* 后台归档状态行（design §3）：不打开 Sheet、不阻塞编辑 */}
        {archiveState.kind !== 'idle' ? (
          <div role="status" className="reading-column px-3 pb-2 lg:px-1">
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-paper-sunken px-3 py-2 text-xs leading-relaxed text-ink-700">
              {archiveState.kind === 'running' ? (
                <span>正在生成本章摘要与设定…（后台运行，可继续编辑）</span>
              ) : archiveState.kind === 'done' ? (
                <>
                  <span className="flex-1">
                    本章摘要与设定已生成：
                    {archiveState.pendingTotal > 0
                      ? `${archiveState.pendingTotal} 项待确认（含摘要、进展、条目）`
                      : '待确认'}
                    {archiveState.entriesDegraded ? '（知识库条目本轮未生成）' : ''}
                  </span>
                  <button
                    type="button"
                    onClick={() => setArchiveInboxOpen(true)}
                    className="shrink-0 rounded-full bg-ink-900 px-2.5 py-1 text-[0.6875rem] font-medium text-paper"
                  >
                    查看
                  </button>
                </>
              ) : archiveState.kind === 'error' ? (
                <>
                  <span className="flex-1 text-seal">
                    本章摘要与设定生成失败：{archiveState.message}
                  </span>
                  <button
                    type="button"
                    onClick={() => void runArchive()}
                    className="shrink-0 rounded-full bg-paper-raised px-2.5 py-1 text-[0.6875rem] font-medium text-ink-700"
                  >
                    重试
                  </button>
                </>
              ) : archiveState.kind === 'manual' ? (
                <span>自动归档已关闭；可手动补摘要（点上方「补摘要」）。</span>
              ) : (
                <span>未配置模型，无法自动生成本章摘要与设定；请先到「设置」填写 API Key。</span>
              )}
            </div>
          </div>
        ) : null}
        {canMarkOutlineDone ? (
          <div className="reading-column px-3 pb-2 lg:px-1">
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-paper-sunken px-3 py-2 text-xs leading-relaxed text-ink-700">
              <span className="flex-1">大纲节点「{outlineNode.title}」可以标为完成。</span>
              <button
                type="button"
                onClick={() => void markOutlineDone()}
                className="shrink-0 rounded-full bg-paper-raised px-2.5 py-1 text-[0.6875rem] font-medium text-ink-700"
              >
                标记完成
              </button>
              <button
                type="button"
                onClick={() => setOutlinePromptDismissed(true)}
                className="shrink-0 rounded-full px-2.5 py-1 text-[0.6875rem] font-medium text-ink-500"
              >
                知道了
              </button>
            </div>
          </div>
        ) : null}
        {/* P0：截断/中断稿采用后必须在编辑器里留痕，否则半章会被当成定稿 */}
        {incompleteDraft ? (
          <div role="status" className="reading-column px-3 pb-2 lg:px-1">
            <div className="flex items-start gap-2 rounded-lg bg-accent-soft px-3 py-2">
              <p className="flex-1 text-xs leading-relaxed text-accent">
                本章由未完成生成稿采用，可能缺少结尾；补写后再标「已完成」
              </p>
              <button
                type="button"
                onClick={() => clearIncomplete(chapter.id)}
                className="shrink-0 rounded-full bg-paper-raised px-2.5 py-1 text-[0.6875rem] font-medium text-ink-700"
              >
                知道了
              </button>
            </div>
          </div>
        ) : null}
        {checkReason ? (
          <p role="status" className="reading-column px-3 pb-2 text-xs text-accent lg:px-1">
            {checkReason}
          </p>
        ) : null}
        {/* 推演章节的两条提示：生成面板不改，提示放在编辑器头部，打开「生成本章」之前就能看到 */}
        {scenarioChapter?.sourceGone ? (
          <p className="reading-column px-3 pb-2 text-xs text-ink-500 lg:px-1">
            来源推演已不存在，本章只按大纲生成
          </p>
        ) : null}
        {scenarioChapter?.castInTrash ? (
          <p className="reading-column px-3 pb-2 text-xs text-ink-500 lg:px-1">
            推演主角「{scenarioChapter.castInTrash}」在回收站里，本章不会带上他的档案
          </p>
        ) : null}
        {/* 外传章节没有大纲节点，逐章细纲挂在章节上，这里只读显示（设计 D7.6） */}
        {sideBrief ? (
          <details className="reading-column px-3 pb-2 text-xs text-ink-500 lg:px-1">
            <summary className="cursor-pointer">本章细纲</summary>
            <p className="mt-1 leading-relaxed whitespace-pre-wrap text-ink-700">{sideBrief}</p>
          </details>
        ) : null}
        {findOpen ? (
          <EditorFindBar
            content={content}
            textareaRef={textareaRef}
            initialQuery={findInitialQuery}
            onClose={() => setFindOpen(false)}
          />
        ) : null}
      </header>

      {/* 保存失败常驻错误条：正文仍在本地内存，给重试与导出草稿两条出路 */}
      {saveState === 'error' && !exitBlocked ? (
        <div role="alert" className="reading-column px-3 pt-2 lg:px-1">
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-accent-soft px-3 py-2 text-xs leading-relaxed text-ink-700">
            <span className="flex-1">
              保存失败，草稿仍保留{saveError ? `（${saveError}）` : ''}。
            </span>
            <button
              type="button"
              onClick={() => void flush.current()}
              className="shrink-0 rounded-full bg-paper-raised px-2.5 py-1 text-[0.6875rem] font-medium text-ink-700"
            >
              重试保存
            </button>
            <button
              type="button"
              onClick={exportDraft}
              className="shrink-0 rounded-full bg-paper-raised px-2.5 py-1 text-[0.6875rem] font-medium text-ink-700"
            >
              导出草稿
            </button>
          </div>
        </div>
      ) : null}

      {/* 退出被拦：保存一直失败时不能一关了之，给作者「重试 / 放弃」两个出口 */}
      {exitBlocked ? (
        <div role="alert" className="reading-column px-3 pt-2 lg:px-1">
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-accent-soft px-3 py-2 text-xs leading-relaxed text-ink-700">
            <span className="flex-1">
              还有内容没能保存到本地{saveError ? `（${saveError}）` : ''}。请重试，
              或放弃这次未保存的修改再离开。
            </span>
            <button
              type="button"
              onClick={() => void closeWithFlush()}
              className="shrink-0 rounded-full bg-paper-raised px-2.5 py-1 text-[0.6875rem] font-medium text-ink-700"
            >
              重试保存
            </button>
            <button
              type="button"
              onClick={exportDraft}
              className="shrink-0 rounded-full bg-paper-raised px-2.5 py-1 text-[0.6875rem] font-medium text-ink-700"
            >
              导出草稿
            </button>
            <button
              type="button"
              onClick={() => void discardAndClose()}
              className="shrink-0 rounded-full px-2.5 py-1 text-[0.6875rem] font-medium text-ink-500"
            >
              放弃修改并退出
            </button>
          </div>
        </div>
      ) : null}

      {/* 移动端选区工具条：固定悬浮、不推动正文；只显示在 <768 的 CSS 断点 */}
      {selectedText.trim() && !generateOpen && !reviseOpen ? (
        <div className="editor-selection-bar" aria-label="选区工具条">
          <span>已选 {countWords(selectedText)} 字</span>
          <button type="button" onClick={openReviseSheet}>
            加工选段
          </button>
        </div>
      ) : null}

      <textarea
        ref={textareaRef}
        value={content}
        aria-label="章节正文"
        placeholder="从这里开始写，或者用下面的「生成本章」让 AI 先出一稿。"
        onChange={(event) => {
          setContent(event.target.value);
          scheduleSave({ content: event.target.value });
        }}
        // 选区变化的来源在移动端与桌面端不同，几个事件都挂上最稳
        onSelect={captureSelection}
        onKeyUp={captureSelection}
        onMouseUp={captureSelection}
        onTouchEnd={captureSelection}
        className={[
          'reading-column min-h-0 flex-1 resize-none bg-paper text-ink-900',
          'px-4 py-4 lg:px-1 lg:py-8',
          // 桌面端屏幕远，字号与行距都要比手机上松一档
          'font-reading text-[1.0625rem] leading-[1.9] lg:text-[1.1875rem] lg:leading-[2.1]',
          'placeholder:text-ink-300 focus:outline-none',
        ].join(' ')}
      />

      <footer className="editor-footer safe-bottom shrink-0 border-t border-ink-100 bg-paper-raised px-3 py-2 lg:pb-3">
        <div className="reading-column flex gap-2 lg:px-1">
          <Button
            variant="secondary"
            size="lg"
            block
            disabled={!content.trim()}
            title={!content.trim() ? '正文还是空的，先写一点或「生成本章」再加工' : undefined}
            onClick={openReviseSheet}
          >
            加工这一段
          </Button>
          <Button variant="primary" size="lg" block onClick={openGenerateSheet}>
            生成本章
          </Button>
        </div>
        {!content.trim() ? (
          <p className="reading-column mt-1 px-1 text-[0.6875rem] text-ink-500 lg:px-1">
            正文还是空的，先写一点或「生成本章」再加工。
          </p>
        ) : null}
      </footer>

      <GenerateChapterSheet
        open={generateOpen}
        context={{
          ...context,
          targetChapterId: chapter.id,
          ...(scenarioContext ? { scenarioContext } : {}),
        }}
        existingContent={content}
        onClose={() => setGenerateOpen(false)}
        onAccept={applyGenerated}
      />

      <ReviseSheet
        open={reviseOpen}
        content={content}
        selection={normalizeSelection(content, selectionRange.start, selectionRange.end)}
        context={{ ...context, targetChapterId: chapter.id }}
        onClose={() => {
          setReviseOpen(false);
          setReviseSeed(null);
        }}
        onAccept={applyRevised}
        {...(reviseSeed
          ? { initialAction: reviseSeed.action, initialInstruction: reviseSeed.instruction }
          : {})}
      />

      <StyleCheckSheet
        open={styleCheckOpen}
        novel={context.novel}
        style={context.style}
        chapter={{ ...chapter, content }}
        chapters={context.chapters}
        content={content}
        onLocate={(issue) => void selectStyleIssueQuote(issue)}
        onRevise={reviseStyleIssue}
        onClose={() => setStyleCheckOpen(false)}
      />

      <NormCheckSheet
        open={normCheckOpen}
        label={label}
        content={content}
        context={{
          novel: context.novel,
          categories: context.categories,
          entries: context.entries,
          chapters: context.chapters,
          summaries: context.summaries,
          writingNorms: context.writingNorms ?? [],
        }}
        chapterId={chapter.id}
        result={normCheck}
        ignoredKeys={ignoredKeys}
        onResult={(next) => {
          setNormCheck(next);
          // 重新检查时清空忽略：新结果的 key 与旧结果无关
          setIgnoredKeys([]);
        }}
        onIgnore={(key) => setIgnoredKeys((current) => [...current, key])}
        onLocate={(issue) => void selectIssueQuote(issue)}
        onRevise={reviseIssue}
        onClose={() => setNormCheckOpen(false)}
      />

      <TranslateSheet
        open={translateOpen}
        novel={context.novel}
        style={context.style}
        chapter={{ ...chapter, sourceContent: sourceBackup }}
        content={content}
        onClose={() => setTranslateOpen(false)}
        onAccept={applyTranslation}
      />

      <ChapterSummarySheet
        open={summaryOpen}
        novel={context.novel}
        // 用编辑器里的最新正文，而不是可能还没落盘的库中版本
        chapter={{ ...chapter, content, title, status }}
        chapters={context.chapters}
        summaries={context.summaries}
        entries={context.entries}
        {...(sideStory ? { sideStory } : {})}
        autoStart={false}
        onClose={() => setSummaryOpen(false)}
      />

      <ArchiveInboxSheet
        open={archiveInboxOpen && archiveState.kind === 'done'}
        novelId={context.novel.id}
        batchId={archiveState.kind === 'done' ? archiveState.batchId : null}
        onClose={() => setArchiveInboxOpen(false)}
        onSettled={() => {
          invalidate();
          setArchiveInboxOpen(false);
          setArchiveState({ kind: 'idle' });
        }}
      />

      <Sheet
        open={adoptionConflict !== null}
        title="当前正文已变化"
        description="这条建议生成后正文被修改过。为避免覆盖后续编辑，本次没有采用。"
        onClose={() => {
          setAdoptionConflict(null);
          setShowAdoptionOriginal(false);
        }}
        size="dialog"
      >
        <p className="text-xs leading-relaxed text-ink-500">
          可以查看建议生成时的原文，或重新生成一份建议；取消则保留当前正文。
        </p>
        {showAdoptionOriginal ? (
          <pre className="mt-2 max-h-56 overflow-auto rounded-lg bg-paper px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap text-ink-700">
            {adoptionConflict?.original}
          </pre>
        ) : null}
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => setShowAdoptionOriginal((shown) => !shown)}>
            {showAdoptionOriginal ? '收起原文' : '查看原文'}
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              const kind = adoptionConflict?.kind;
              setAdoptionConflict(null);
              setShowAdoptionOriginal(false);
              if (kind === 'generate') openGenerateSheet();
              else {
                rememberReviseBaseline();
                setReviseSeed(null);
                setReviseOpen(true);
              }
            }}
          >
            重新生成
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setAdoptionConflict(null);
              setShowAdoptionOriginal(false);
            }}
          >
            取消
          </Button>
        </div>
      </Sheet>

      <Sheet
        open={undoConflict !== null}
        title="改前版本"
        description="正文已经有后续编辑，不能再整段撤销。可以复制或另存这份改前内容，当前正文不会被覆盖。"
        onClose={() => {
          setUndoConflict(null);
          setUndoCopyStatus(null);
        }}
        size="dialog"
      >
        <pre className="max-h-64 overflow-auto rounded-lg bg-paper px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap text-ink-700">
          {undoConflict}
        </pre>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={() => {
              void (async () => {
                const ok = await copyText(undoConflict ?? '');
                setUndoCopyStatus(ok ? '已复制' : '复制失败，请手动选择');
              })();
            }}
          >
            复制
          </Button>
          <Button
            size="sm"
            onClick={() => saveTextFile(`${label}-改前版本.txt`, undoConflict ?? '')}
          >
            另存为 txt
          </Button>
          {undoCopyStatus ? (
            <span role="status" className="text-xs text-ink-500">
              {undoCopyStatus}
            </span>
          ) : null}
        </div>
      </Sheet>

      <ConfirmDialog
        open={confirmDelete}
        title="删除本章？"
        message={`${label}的正文（${wordCount} 字）会被永久删除，无法恢复。`}
        confirmLabel="永久删除"
        destructive
        onConfirm={remove}
        onCancel={() => setConfirmDelete(false)}
      />
    </div>
  );
}
