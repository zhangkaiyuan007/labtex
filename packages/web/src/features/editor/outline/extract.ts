// Outline extraction from the lezer-latex tree (ARCH §8.5 "outline").
//
// Ported from Overleaf services/web/frontend/js/features/source-editor/utils/tree-operations/outline.ts
// (enterNode, readSectioningCommandOutlineItem, getEntryText, getNestingLevel, nestOutline),
// utils/tree-operations/projection.ts (getUpdatedProjection) and the texOrPdfString / environment helpers
// of tree-operations/commands.ts and environments.ts (https://github.com/overleaf/overleaf, commit e039ad2),
// AGPL-3.0. Changes for labtex:
// - the `chapter → Part` fallback bug Overleaf has is fixed (DESIGN §2.4: chapter → Chapter);
// - items record whether the heading is starred (numberSections leaves those unnumbered);
// - `\input` / `\include` / `\subfile` lines are items too (`kind: 'include'`), so the outline can show
//   who is in the included file (ARCH §5.3 layer 3);
// - projection status is a string union instead of an enum (erasableSyntaxOnly).

import { ensureSyntaxTree } from '@codemirror/language';
import type { EditorState, Transaction } from '@codemirror/state';
import { IterMode, type SyntaxNode, type SyntaxNodeRef } from '@lezer/common';
import * as tokens from '../lang-latex/latex.terms.mjs';

/** Overleaf's NestingLevel: book 1 … subparagraph 8, beamer frame 9. */
export const NestingLevel = {
  Book: 1,
  Part: 2,
  Chapter: 3,
  Section: 4,
  SubSection: 5,
  SubSubSection: 6,
  Paragraph: 7,
  SubParagraph: 8,
  Frame: 9,
  Invalid: -1,
} as const;

/** Level given to include lines: deeper than any heading, so they nest under the section they are in. */
export const INCLUDE_LEVEL = 99;

export interface FlatOutlineItem {
  readonly kind: 'section' | 'frame' | 'include';
  readonly from: number;
  readonly to: number;
  /** 1-based line of the command, and of its end. */
  readonly line: number;
  readonly toLine: number;
  readonly title: string;
  readonly level: number;
  readonly starred: boolean;
  /** For `kind: 'include'`: the argument as written (`chapters/intro`). */
  readonly includeArg: string | null;
}

export type ProjectionStatus = 'pending' | 'partial' | 'complete';
export interface ProjectionResult { items: readonly FlatOutlineItem[]; status: ProjectionStatus }

const fallbackSectionNames: Record<string, number> = {
  book: NestingLevel.Book,
  part: NestingLevel.Part,
  chapter: NestingLevel.Chapter,   // Overleaf: NestingLevel.Part (bug)
  section: NestingLevel.Section,
  subsection: NestingLevel.SubSection,
  subsubsection: NestingLevel.SubSubSection,
  paragraph: NestingLevel.Paragraph,
  subparagraph: NestingLevel.SubParagraph,
  frame: NestingLevel.Frame,
};

export function getNestingLevel(token: number | string): number {
  if (typeof token === 'string') return fallbackSectionNames[token] ?? NestingLevel.Invalid;
  switch (token) {
    case tokens.Book: return NestingLevel.Book;
    case tokens.Part: return NestingLevel.Part;
    case tokens.Chapter: return NestingLevel.Chapter;
    case tokens.Section: return NestingLevel.Section;
    case tokens.SubSection: return NestingLevel.SubSection;
    case tokens.SubSubSection: return NestingLevel.SubSubSection;
    case tokens.Paragraph: return NestingLevel.Paragraph;
    case tokens.SubParagraph: return NestingLevel.SubParagraph;
    default: return NestingLevel.Invalid;
  }
}

/** `\texorpdfstring{tex}{pdf}` → the pdf string (Overleaf commands.ts texOrPdfString). */
function texOrPdfString(state: EditorState, node: SyntaxNode): string | undefined {
  const ctrlSeq = node.getChild('$CtrlSeq');
  if (!ctrlSeq || state.doc.sliceString(ctrlSeq.from, ctrlSeq.to) !== '\\texorpdfstring') return undefined;
  const arg = node.getChildren('TextArgument')[1]?.getChild('LongArg');
  return arg ? state.doc.sliceString(arg.from, arg.to) : undefined;
}

function getEntryText(state: EditorState, node: SyntaxNodeRef): string {
  const titleParts: string[] = [];
  node.node.cursor().iterate(token => {
    // iterate can visit siblings as well as children
    if (token.from >= node.to) return false;
    // Hide label definitions within the sectioning command
    if (token.type.is('Label')) return false;
    if (token.type.is('UnknownCommand')) {
      const pdfString = texOrPdfString(state, token.node);
      if (pdfString) {
        titleParts.push(pdfString);
        return false;
      }
    }
    // Only add text from leaf nodes
    if (token.node.firstChild) return true;
    titleParts.push(state.doc.sliceString(token.from, token.to));
    return undefined;
  });
  return titleParts.join('').replace(/\s+/g, ' ').trim();
}

function readSectioningCommand(state: EditorState, command: SyntaxNode): FlatOutlineItem | false | undefined {
  const argument = command.getChild('SectioningArgument');
  const name = argument?.getChild('LongArg');
  if (!argument || !name) return undefined;
  const parent = command.parent;
  // Filter out descendants of newcommand/renewcommand
  for (let ancestor: SyntaxNode | null = parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.type.is('NewCommand') || ancestor.type.is('RenewCommand')) return false;
  }
  const ctrlSeq = command.firstChild;
  const commandName = ctrlSeq ? state.doc.sliceString(ctrlSeq.from + 1, ctrlSeq.to) : '';
  const level = parent?.type.is('$Section') ? getNestingLevel(parent.type.id) : getNestingLevel(commandName);
  // The grammar's "*" is an anonymous token: look at the text between the command name and its arguments.
  const optional = command.getChild('OptionalArgument');
  const afterName = ctrlSeq ? state.doc.sliceString(ctrlSeq.to, (optional ?? argument).from) : '';
  return {
    kind: 'section',
    from: command.from,
    to: command.to,
    line: state.doc.lineAt(command.from).number,
    toLine: state.doc.lineAt(command.to).number,
    title: getEntryText(state, name),
    level,
    starred: afterName.trimStart().startsWith('*'),
    includeArg: null,
  };
}

function environmentName(node: SyntaxNode, state: EditorState): string | null {
  const nameNode = node.getChild('BeginEnv')?.getChild('EnvNameGroup')?.getChild('OpenBrace')?.nextSibling;
  if (!nameNode || nameNode.type.is('CloseBrace')) return null;
  return state.doc.sliceString(nameNode.from, nameNode.to);
}

function readInclude(state: EditorState, node: SyntaxNode): FlatOutlineItem | undefined {
  const arg = node.getChild('InputArgument') ?? node.getChild('IncludeArgument') ?? node.getChild('SubfileArgument');
  const content = arg?.getChild('FilePathArgument')?.getChild('LiteralArgContent')
    ?? arg?.getChild('BareFilePathArgument')?.getChild('SpaceDelimitedLiteralArgContent');
  if (!content) return undefined;
  const path = state.doc.sliceString(content.from, content.to).trim();
  if (!path) return undefined;
  return {
    kind: 'include',
    from: node.from,
    to: node.to,
    line: state.doc.lineAt(node.from).number,
    toLine: state.doc.lineAt(node.to).number,
    title: path,
    level: INCLUDE_LEVEL,
    starred: false,
    includeArg: path,
  };
}

type IntersectsFn = (node: SyntaxNodeRef) => boolean;

/** Collects outline items while the tree is iterated (Overleaf's enterNode, plus includes). */
function enterNode(state: EditorState, node: SyntaxNodeRef, items: FlatOutlineItem[], intersects: IntersectsFn): boolean | void {
  if (node.type.is('SectioningCommand')) {
    if (!intersects(node)) return undefined;   // already in `items`
    const item = readSectioningCommand(state, node.node);
    if (typeof item === 'object') {
      items.push(item);
      return undefined;
    }
    return item;   // false skips the node's children
  }
  if (node.type.is('Input') || node.type.is('Include') || node.type.is('Subfile')) {
    if (!intersects(node)) return undefined;
    const item = readInclude(state, node.node);
    if (item) items.push(item);
    return false;
  }
  if (node.type.is('$Environment') && environmentName(node.node, state) === 'frame') {
    const beginEnv = node.node.getChild('BeginEnv');
    if (!beginEnv || !intersects(beginEnv)) return undefined;
    const titleNode = beginEnv.getChildren('TextArgument')[0]?.getChild('LongArg');
    items.push({
      kind: 'frame',
      from: beginEnv.from,
      to: beginEnv.to,
      line: state.doc.lineAt(beginEnv.from).number,
      toLine: state.doc.lineAt(beginEnv.to).number,
      title: titleNode ? state.sliceDoc(titleNode.from, titleNode.to) : '',
      level: NestingLevel.Frame,
      starred: false,
      includeArg: null,
    });
  }
  return undefined;
}

const intersects = (fromA: number, toA: number, fromB: number, toB: number) => !(toA < fromB || fromA > toB);

/** Moves an item through a transaction's changes (Overleaf updatePosition). */
export function mapItem(item: FlatOutlineItem, tr: Transaction): FlatOutlineItem {
  const from = tr.changes.mapPos(item.from);
  const to = tr.changes.mapPos(item.to);
  const line = tr.state.doc.lineAt(from).number;
  const toLine = tr.state.doc.lineAt(to).number;
  if (from === item.from && to === item.to && line === item.line && toLine === item.toLine) return item;
  return { ...item, from, to, line, toLine };
}

/**
 * Re-extracts the outline in [from, to] of `state`, keeping the items of `previous` outside that range
 * (they must already be mapped into `state`). Without a complete previous result the whole document is
 * scanned. `budgetMs` bounds the synchronous parsing (Overleaf: 500 ms first, 20 ms after).
 */
export function updateProjection(state: EditorState, from: number, to: number, previous: ProjectionResult | null, budgetMs: number): ProjectionResult {
  const complete = previous?.status === 'complete';
  const items: FlatOutlineItem[] = complete ? previous.items.filter(item => !intersects(item.from, item.to, from, to)) : [];
  if (!complete) {
    from = 0;
    to = state.doc.length;
  }
  const tree = ensureSyntaxTree(state, to, budgetMs);
  if (tree) {
    const intersectsChange = (n: SyntaxNodeRef) => intersects(n.from, n.to, from, to);
    tree.iterate({
      from,
      to,
      enter: node => enterNode(state, node, items, intersectsChange),
      mode: IterMode.IgnoreMounts | IterMode.IgnoreOverlays,
    });
    return { status: 'complete', items: items.sort((a, b) => a.from - b.from) };
  }
  if (previous && previous.status !== 'pending') return { status: 'partial', items: previous.items };
  return { status: 'pending', items: [] };
}

/** Overleaf's nestOutline: a tree of items from the flat list, by level. */
export interface NestedOutline<T extends { level: number }> { item: T; children: NestedOutline<T>[] }

export function nestOutline<T extends { level: number }>(flat: readonly T[]): NestedOutline<T>[] {
  const stack: NestedOutline<T>[] = [];
  const roots: NestedOutline<T>[] = [];
  for (const item of flat) {
    const node: NestedOutline<T> = { item, children: [] };
    // Pop all higher-leveled potential parents
    while (stack.length && stack.at(-1)!.item.level >= item.level) stack.pop();
    if (stack.length) stack.at(-1)!.children.push(node);
    else roots.push(node);
    stack.push(node);
  }
  return roots;
}
