// Ported from Overleaf services/web/frontend/js/features/source-editor/languages/latex/latex-language.ts
// (https://github.com/overleaf/overleaf, commit e039ad2), AGPL-3.0.
// Changes for labtex: the closeBrackets language data is gone (labtex's close-brackets.ts is an input
// handler, stock @codemirror/autocomplete has no `buildInsert` hook); imports point at the generated
// parser next to this file; types tightened.

import { foldInside, foldNodeProp, LRLanguage } from '@codemirror/language';
import { NodeProp, type NodeType } from '@lezer/common';
import { styleTags, tags as t, type Tag } from '@lezer/highlight';
import { commentIsOpenFold, findClosingFoldComment, getFoldRange } from './fold-comments.ts';
import { parser } from './latex.mjs';
import * as termsModule from './latex.terms.mjs';
import { noSpellCheckProp, Tokens } from './tokens.ts';

const styleOverrides: Record<string, Tag> = {
  DocumentClassCtrlSeq: t.keyword,
  UsePackageCtrlSeq: t.keyword,
  CiteCtrlSeq: t.keyword,
  CiteStarrableCtrlSeq: t.keyword,
  RefCtrlSeq: t.keyword,
  RefStarrableCtrlSeq: t.keyword,
  LabelCtrlSeq: t.keyword,
};

const styleEntries = (tokens: readonly string[], fallback: Tag): Record<string, Tag> =>
  Object.fromEntries(tokens.map(token => [token, styleOverrides[token] ?? fallback]));

const typeMap: Record<string, string[]> = {
  // commands that are section headings
  PartCtrlSeq: ['$SectioningCtrlSeq'],
  ChapterCtrlSeq: ['$SectioningCtrlSeq'],
  SectionCtrlSeq: ['$SectioningCtrlSeq'],
  SubSectionCtrlSeq: ['$SectioningCtrlSeq'],
  SubSubSectionCtrlSeq: ['$SectioningCtrlSeq'],
  ParagraphCtrlSeq: ['$SectioningCtrlSeq'],
  SubParagraphCtrlSeq: ['$SectioningCtrlSeq'],
  // commands that have a "command tooltip"
  HrefCommand: ['$CommandTooltipCommand'],
  Include: ['$CommandTooltipCommand'],
  Input: ['$CommandTooltipCommand'],
  Subfile: ['$CommandTooltipCommand'],
  Ref: ['$CommandTooltipCommand'],
  UrlCommand: ['$CommandTooltipCommand'],
  // text formatting commands that can be toggled via the toolbar
  TextBoldCommand: ['$ToggleTextFormattingCommand'],
  TextItalicCommand: ['$ToggleTextFormattingCommand'],
  // text formatting commands that cannot be toggled via the toolbar
  TextSmallCapsCommand: ['$OtherTextFormattingCommand'],
  TextTeletypeCommand: ['$OtherTextFormattingCommand'],
  TextMediumCommand: ['$OtherTextFormattingCommand'],
  TextSansSerifCommand: ['$OtherTextFormattingCommand'],
  TextSuperscriptCommand: ['$OtherTextFormattingCommand'],
  TextSubscriptCommand: ['$OtherTextFormattingCommand'],
  StrikeOutCommand: ['$OtherTextFormattingCommand'],
  EmphasisCommand: ['$OtherTextFormattingCommand'],
  UnderlineCommand: ['$OtherTextFormattingCommand'],
};

function nodeGroups(type: NodeType): string[] | undefined {
  const types: string[] = [];
  if (Tokens.ctrlSeq.includes(type.name) || Tokens.ctrlSym.includes(type.name)) {
    types.push('$CtrlSeq');
    if (Tokens.ctrlSym.includes(type.name)) types.push('$CtrlSym');
  } else if (Tokens.envName.includes(type.name)) {
    types.push('$EnvName');
  } else if (type.name.endsWith('Command')) {
    types.push('$Command');
  } else if (type.name.endsWith('Argument')) {
    types.push('$Argument');
    if (type.name.endsWith('TextArgument') || type.is('SectioningArgument')) types.push('$TextArgument');
  } else if (type.name.endsWith('Brace')) {
    types.push('$Brace');
  }
  const extra = typeMap[type.name];
  if (extra) types.push(...extra);
  return types.length > 0 ? types : undefined;
}

export const LaTeXLanguage = LRLanguage.define({
  name: 'latex',
  parser: parser.configure({
    props: [
      foldNodeProp.add({
        Comment: (node, state) => {
          if (commentIsOpenFold(node, state)) {
            const closing = findClosingFoldComment(node, state);
            if (closing) return getFoldRange(node, closing, state);
          }
          return null;
        },
        Group: foldInside,
        NonEmptyGroup: foldInside,
        TextArgument: foldInside,
        $Environment: node => node.getChild('Content'),
        $Section: node => {
          const BACKWARDS = -1;
          const lastChild = node.resolveInner(node.to, BACKWARDS);
          const content = node.getChild('Content');
          if (!content) return null;
          if (lastChild.type.is(termsModule.NewLine)) {
            // Ignore last newline for sectioning commands
            return { from: content.from, to: lastChild.from };
          }
          if (lastChild.type.is(termsModule.Whitespace)) {
            // The sectioning command is indented on a new line
            let sibling = lastChild.prevSibling;
            while (sibling?.type.is(termsModule.Whitespace)) sibling = sibling.prevSibling;
            if (sibling?.type.is(termsModule.NewLine)) return { from: content.from, to: sibling.from };
            // A trailing comment line before an indented sectioning command belongs to the fold, but the
            // command stays on its own line; the Comment node consumes its trailing newline.
            if (sibling?.type.is(termsModule.Comment)) return { from: content.from, to: sibling.to - 1 };
            if (sibling?.type.is(termsModule.BlankLine)) return { from: content.from, to: sibling.to - 1 };
          }
          // BlankLine can contain any number above 2 of \n's: include every one except the last
          if (lastChild.type.is(termsModule.BlankLine)) return { from: content.from, to: lastChild.to - 1 };
          return content;
        },
      }),
      // disable spell check in these node types when they're inside these parents ('' = any parent)
      noSpellCheckProp.add({
        BibKeyArgument: [['']],
        BibliographyArgument: [['']],
        BibliographyStyleArgument: [['']],
        DocumentClassArgument: [['']],
        LabelArgument: [['']],
        PackageArgument: [['']],
        RefArgument: [['']],
        OptionalArgument: [
          ['DocumentClass'],
          ['IncludeGraphics'],
          ['LineBreak'],
          ['UsePackage'],
          ['FigureEnvironment', 'BeginEnv'],
          ['ListEnvironment', 'BeginEnv'],
        ],
        ShortTextArgument: [['Date'], ['SetLengthCommand']],
        TextArgument: [['TabularEnvironment', 'BeginEnv']],
      }),
      NodeProp.group.add(nodeGroups),
      styleTags({
        ...styleEntries(Tokens.ctrlSeq, t.tagName),
        ...styleEntries(Tokens.ctrlSym, t.literal),
        ...styleEntries(Tokens.envName, t.attributeValue),
        'HrefCommand/ShortTextArgument/ShortArg/...': t.link,
        'HrefCommand/UrlArgument/...': t.monospace,
        'CtrlSeq Csname': t.tagName,
        'DocumentClass/OptionalArgument/ShortOptionalArg/...': t.attributeValue,
        'DocumentClass/ShortTextArgument/ShortArg/Normal': t.typeName,
        'ListEnvironment/BeginEnv/OptionalArgument/...': t.monospace,
        Number: t.number,
        OpenBrace: t.brace,
        CloseBrace: t.brace,
        OpenBracket: t.squareBracket,
        CloseBracket: t.squareBracket,
        Dollar: t.string,
        Math: t.string,
        'Math/MathChar': t.string,
        'Math/MathSpecialChar': t.string,
        'Math/Number': t.string,
        'MathGroup/OpenBrace MathGroup/CloseBrace': t.string,
        'MathTextCommand/TextArgument/OpenBrace MathTextCommand/TextArgument/CloseBrace': t.string,
        'MathOpening/LeftCtrlSeq MathClosing/RightCtrlSeq MathUnknownCommand/CtrlSeq MathTextCommand/CtrlSeq': t.literal,
        MathDelimiter: t.literal,
        DoubleDollar: t.keyword,
        Tilde: t.keyword,
        Ampersand: t.keyword,
        LineBreakCtrlSym: t.keyword,
        Comment: t.comment,
        'UsePackage/OptionalArgument/ShortOptionalArg/Normal': t.attributeValue,
        'UsePackage/ShortTextArgument/ShortArg/Normal': t.tagName,
        'Affiliation/OptionalArgument/ShortOptionalArg/Normal': t.attributeValue,
        'Affil/OptionalArgument/ShortOptionalArg/Normal': t.attributeValue,
        'LiteralArgContent VerbContent VerbatimContent LstInlineContent': t.string,
        'NewCommand/LiteralArgContent': t.typeName,
        'LabelArgument/ShortTextArgument/ShortArg/...': t.attributeValue,
        'RefArgument/ShortTextArgument/ShortArg/...': t.attributeValue,
        'BibKeyArgument/ShortTextArgument/ShortArg/...': t.attributeValue,
        'ShortTextArgument/ShortArg/Normal': t.monospace,
        'UrlArgument/LiteralArgContent': [t.attributeValue, t.url],
        'FilePathArgument/LiteralArgContent': t.attributeValue,
        'BareFilePathArgument/SpaceDelimitedLiteralArgContent': t.attributeValue,
        TrailingContent: t.comment,
        'Item/OptionalArgument/ShortOptionalArg/...': t.strong,
      }),
    ],
  }),
  languageData: {
    commentTokens: { line: '%' },
  },
});
