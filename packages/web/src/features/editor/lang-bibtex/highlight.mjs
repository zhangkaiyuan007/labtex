// Ported from Overleaf services/web/frontend/js/features/source-editor/lezer-bibtex/highlight.mjs
// (https://github.com/overleaf/overleaf, commit e039ad2), AGPL-3.0. Unmodified unless noted below.

import { styleTags, tags as t } from '@lezer/highlight'

export const highlighting = styleTags({
  'EntryCommand/...': t.keyword,
  'StringCommand/...': t.keyword,
  'PreambleCommand/...': t.keyword,
  'CommentCommand/...': t.keyword,
  FieldName: t.name,
  CitationKey: t.name,
  'StringLiteral/...': t.string,
  NumberLiteral: t.number,
  StringName: t.variableName,
  '#': t.operator,
  Comment: t.comment,
  'CommentBody/...': t.comment,
  Junk: t.comment,
})
