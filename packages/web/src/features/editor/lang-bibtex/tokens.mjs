// Ported from Overleaf services/web/frontend/js/features/source-editor/lezer-bibtex/tokens.mjs
// (https://github.com/overleaf/overleaf, commit e039ad2), AGPL-3.0. Unmodified unless noted below.

import {
  stringKeyword,
  preambleKeyword,
  commentKeyword,
} from './bibtex.terms.mjs'

/**
 * @param {string} identifier
 */
export function specializeEntryType(identifier) {
  const lowercased = identifier.toLowerCase()
  switch (lowercased) {
    case 'string':
      return stringKeyword
    case 'preamble':
      return preambleKeyword
    case 'comment':
      return commentKeyword
  }
  return -1
}
