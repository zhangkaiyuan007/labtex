// Ported from Overleaf (https://github.com/overleaf/overleaf), commit e039ad2, AGPL-3.0:
//   services/web/frontend/js/ide/human-readable-logs/HumanReadableLogsRules.tsx (the contentRegex of the
//     rules the hints exist for, and the "missing package" improvedTitle)
//   services/web/frontend/js/ide/human-readable-logs/HumanReadableLogs.ts (contentDetails)
//   services/web/frontend/js/ide/human-readable-logs/HumanReadableLogsPackageSuggestions.ts (the data)
// Copyright (C) Overleaf. This file is part of labtex and is distributed under the GNU Affero General
// Public License, version 3 (see the Overleaf repository for the full licence text).
//
// Changes for labtex: the server (WP4, shared/latex/log-rules.ts) applies the full rule list as Overleaf
// does — it sets LogEntry.ruleId and drops the entries that cascade from an earlier error (cascadesFrom) —
// so this module keeps only what the server leaves to the front end: the contentRegex of the two rules
// whose hints name a command or environment, the package suggestions, and the "is a package missing?"
// title. JSX titles and the newMessage rewrites were dropped (the server owns the message text); the
// titles are in Chinese.

import type { LogEntry } from '@labtex/shared';

/** Overleaf's contentRegex: what the hint of a rule picks out of the context lines (LogEntry.content). */
const CONTENT_REGEX: Readonly<Record<string, RegExp>> = {
  // Match the last control sequence in the line
  hint_undefined_control_sequence: /^[^\n]*(\\\S+)\s*[\n]/,
  hint_undefined_environment: /\\begin\{(\S+)\}/,
};

// HumanReadableLogsPackageSuggestions.ts, regrouped by package: every suggestion there is
// `\usepackage{<name>}` for the package <name>, so only the names are kept.
const COMMANDS_BY_PACKAGE: Readonly<Record<string, readonly string[]>> = {
  graphicx: ['\\includegraphics'],
  booktabs: ['\\toprule', '\\midrule', '\\bottomrule', '\\cmidrule'],
  multirow: ['\\multirow'],
  ragged2e: ['\\justifying'],
  amsmath: ['\\tag', '\\notag', '\\text', '\\boldsymbol', '\\eqref', '\\iint', '\\iiint'],
  amssymb: ['\\nmid', '\\varnothing', '\\Box'],
  natbib: ['\\citep', '\\citet', '\\citepalias', '\\citetalias'],
  url: ['\\url'],
  hyperref: ['\\href', '\\texorpdfstring', '\\phantomsection'],
  array: ['\\arraybackslash'],
  svg: ['\\includesvg'],
};
const ENVIRONMENTS_BY_PACKAGE: Readonly<Record<string, readonly string[]>> = {
  ragged2e: ['justify'],
  amsmath: ['align', 'align*', 'split', 'gather', 'cases', 'matrix', 'pmatrix', 'bmatrix', 'subequations'],
};

const byName = (groups: Readonly<Record<string, readonly string[]>>) =>
  new Map(Object.entries(groups).flatMap(([pkg, names]) => names.map(n => [n, `\\usepackage{${pkg}}`] as const)));
const COMMAND_PACKAGES = byName(COMMANDS_BY_PACKAGE);
const ENVIRONMENT_PACKAGES = byName(ENVIRONMENTS_BY_PACKAGE);

/**
 * The `\usepackage{…}` line that likely fixes an undefined command or environment `name` (what the rule's
 * contentRegex extracted), or null when Overleaf's list does not know it.
 */
export function suggestedPackage(ruleId: string | null, name: string | undefined): string | null {
  if (!name) return null;
  const table = ruleId === 'hint_undefined_control_sequence' ? COMMAND_PACKAGES
    : ruleId === 'hint_undefined_environment' ? ENVIRONMENT_PACKAGES
    : null;
  return table?.get(name) ?? null;
}

/** A log entry as the panel shows it. `index` is its position in log.json (for `?entry=<i>`). */
export interface AnnotatedEntry {
  index: number;
  entry: LogEntry;
  ruleId: string | null;
  /** What the rule's contentRegex picked out of the context lines, e.g. ['\\includegraphics']. */
  details: string[];
  /** Title: the message, or "是不是少了 \usepackage{…}？" when a missing package is the likely cause. */
  title: string;
}

/** Adds to log.json's entries what their ruleIds imply on the client (the rest of HumanReadableLogs.parse). */
export function annotateEntries(entries: readonly LogEntry[]): AnnotatedEntry[] {
  return entries.map((entry, index) => {
    const ruleId = entry.ruleId ?? null;
    const contentRegex = ruleId === null ? undefined : CONTENT_REGEX[ruleId];
    const m = contentRegex && entry.content != null ? entry.content.match(contentRegex) : null;
    const details = m ? m.slice(1).filter((d): d is string => d !== undefined) : [];
    return { index, entry, ruleId, details, title: improvedTitle(ruleId, entry.message, details) };
  });
}

function improvedTitle(ruleId: string | null, message: string, details: readonly string[]): string {
  const usepackage = suggestedPackage(ruleId, details[0]);
  return usepackage ? `是不是少了 ${usepackage}？` : message;
}
