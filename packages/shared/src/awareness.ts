// Yjs awareness payloads (ARCH §5.3) and the Y.Doc field names (§3.2).
// The type declarations are the frozen §5.3 contract, copied verbatim; WP0 adds the schema implementation.

import { z } from 'zod';
import { ColorIndexSchema } from './colors.ts';
import type { ColorIndex } from './types.ts';

export type RelPosJSON = { type?: { client: number; clock: number } | null; tname?: string | null;
                           item?: { client: number; clock: number } | null; assoc?: number };   // Y.relativePositionToJSON 的输出

export interface AwarenessUser { id: number; name: string;
  colorIndex: ColorIndex;   // DESIGN §3.4 的色号；同一文件两人色号相同时，后进来的人光标画虚线（DESIGN §2.4）
  color: string;            // awarenessColors(i).color = 'var(--lt-user-<i>)'
  colorLight: string }      // awarenessColors(i).colorLight = 'color-mix(in srgb, var(--lt-user-<i>) var(--lt-user-sel-alpha), transparent)'；必须显式给（§0.5 第 7 条）
// 写 CSS 变量而不是色值：y-codemirror.next 把这两个字符串原样写进 inline style，同一个人在亮暗两套主题下就各用各的值。
// main 分支和 0.3.6 发布版都已核对：两个字符串不经解析直接进 inline style（§0.5 第 7 条，WP7）。labtex 自己的远端光标
// （WP7 的 presence/remote-cursors.ts）不读这两个字段，按 colorIndex 取 var(--lt-user-N)；它们照写，给任何 y-codemirror 客户端用。

/** file:<id> 文档上的 awareness：y-codemirror.next 的原生字段 + tabId */
export interface FileAwareness {
  user: AwarenessUser;
  tabId: string;                                                // 与同一标签页 ProjectPresenceState.tabId 相同，由 CollabSession 在每个 file provider 上写入
  cursor?: { anchor: RelPosJSON; head: RelPosJSON } | null;     // WP7 的 remote-cursors.ts 写（编码同 y-codemirror）；服务端不校验，读的人自己用 RelPosJSONSchema 校验
}

/** presence:<projectId> 文档上的 awareness，对应需求里的 {user, file, cursor(RelativePosition), section} */
export interface ProjectPresenceState {
  v: 1;
  user: AwarenessUser;
  tabId: string;                                                  // 每个标签页一个随机 id
  fileId: number | null;                                          // 正在看或改的文件
  cursor: { fileId: number; head: RelPosJSON; line: number } | null;  // line 只是提示
  section: { number: string | null; title: string; level: number; line: number } | null;  // 光标所在的 outline 节（fileId 这个文件里），WP7 算出；number 按主文件的 \input/\include 树连续编号（shared/sections.ts numberInDocument），主文件够不到的文件不编号
  viewport: { fromLine: number; toLine: number } | null;          // "跟随"时同步滚动用
  mode: 'editing' | 'viewing' | 'idle';                           // 见下
  pdfOpen: boolean;                                               // PDF 面板可见，且 document.visibilityState === 'visible'，且 EditorPrefs.autoCompileTrigger
  following: number | null;                                       // 正在跟随的 userId（暂停期间仍保留）
  followPaused: boolean;                                          // 跟随已暂停（本地有输入）
  lastInputAt: number;                                            // 最近一次键入、移动光标或滚动的时间（DESIGN 里叫"活动"）
}

/** file 文档里 Y.Array('recent') 的元素："别人最近 N 分钟插入的文字淡色底" */
export interface RecentEdit { u: number; from: RelPosJSON /* assoc 0 */; to: RelPosJSON /* assoc -1 */; at: number }

export const YDOC_TEXT = 'content';
export const YDOC_RECENT = 'recent';

// ---------------------------------------------------------------------------------------------------
// Schemas. The server's beforeHandleAwareness (§5.4) validates every presence state with
// ProjectPresenceStateSchema and drops the ones that fail, so the bounds below are what keeps a client
// from bloating or poisoning the broadcast. Objects are strict: a field outside the contract is a bug.
// ---------------------------------------------------------------------------------------------------

/** Longest section title kept in presence (§5.4: "section.title ≤ 200 字符"). */
export const PRESENCE_SECTION_TITLE_MAX = 200;

const uint = () => z.int().min(0);
const id = () => z.int().min(1);
const yId = z.strictObject({ client: uint(), clock: uint() });

export const RelPosJSONSchema: z.ZodType<RelPosJSON> = z.strictObject({
  type: yId.nullable().optional(),
  tname: z.string().max(200).nullable().optional(),
  item: yId.nullable().optional(),
  assoc: z.int().optional(),
});

export const AwarenessUserSchema: z.ZodType<AwarenessUser> = z.strictObject({
  id: id(),
  name: z.string().max(200),
  colorIndex: ColorIndexSchema,
  color: z.string().max(200),
  colorLight: z.string().max(200),
});

export const ProjectPresenceStateSchema: z.ZodType<ProjectPresenceState> = z.strictObject({
  v: z.literal(1),
  user: AwarenessUserSchema,
  tabId: z.string().min(1).max(64),
  fileId: id().nullable(),
  cursor: z.strictObject({ fileId: id(), head: RelPosJSONSchema, line: uint() }).nullable(),
  section: z
    .strictObject({
      number: z.string().max(32).nullable(),
      title: z.string().max(PRESENCE_SECTION_TITLE_MAX),
      level: z.int().min(0).max(16),
      line: uint(),
    })
    .nullable(),
  viewport: z.strictObject({ fromLine: uint(), toLine: uint() }).nullable(),
  mode: z.enum(['editing', 'viewing', 'idle']),
  pdfOpen: z.boolean(),
  following: id().nullable(),
  followPaused: z.boolean(),
  lastInputAt: uint(),
});

export const RecentEditSchema: z.ZodType<RecentEdit> = z.strictObject({
  u: id(),
  from: RelPosJSONSchema,
  to: RelPosJSONSchema,
  at: uint(),
});
