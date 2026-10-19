// Ported from Overleaf services/web/frontend/js/features/source-editor/utils/tree-operations/tokens.ts
// and utils/node-props.ts (https://github.com/overleaf/overleaf, commit e039ad2), AGPL-3.0.
// Changes: merged into one module; typed for labtex's generated latex.terms.d.mts.

import { NodeProp } from '@lezer/common';
import * as termsModule from './latex.terms.mjs';

export const tokenNames: readonly string[] = Object.keys(termsModule);

/** Term names of the grammar by kind: control sequences, control symbols, environment names. */
export const Tokens = {
  ctrlSeq: tokenNames.filter(name => /^(Begin|End|.*CtrlSeq)$/.test(name)),
  ctrlSym: tokenNames.filter(name => /^.*CtrlSym$/.test(name)),
  envName: tokenNames.filter(name => /^.*EnvName$/.test(name)),
} as const;

/**
 * A node prop that contains an array, each item of which is an array of parent node types that's
 * passed to matchContext to test whether the node matches the given context. If so, the text in the
 * node is excluded from spell checking. An empty string is treated as a wildcard, so `[['']]` means the
 * node type is always excluded.
 */
export const noSpellCheckProp = new NodeProp<string[][]>();
