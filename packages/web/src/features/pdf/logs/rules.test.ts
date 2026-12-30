// Overleaf's human-readable log rules as ported (rules.ts, hints.ts): what the server's rule id of an entry
// extracts from the context lines, the "missing package?" title, and the Chinese hints. Matching the rules
// and dropping cascades is the server's job (shared/latex/log-rules.ts).

import type { LogEntry } from '@labtex/shared';
import { applyLogRules, LOG_RULES } from '@labtex/shared/latex';
import { describe, expect, it } from 'vitest';
import { HINT_RULE_IDS, hintFor, splitCode } from './hints.ts';
import { annotateEntries, suggestedPackage } from './rules.ts';

const UCS = 'hint_undefined_control_sequence';
const entry = (message: string, over: Partial<LogEntry> = {}): LogEntry => ({
  level: 'error', source: 'latex', message, path: 'main.tex', fileId: 1, line: 3, content: null, raw: '', ...over,
});

describe('rules', () => {
  it("takes the server's rule id as it is, and none when the server sent none", () => {
    const [a, b, c] = annotateEntries([
      entry('Double subscript.', { ruleId: 'hint_double_subscript' }),
      entry('Runaway argument?', { ruleId: 'hint_runaway' }),   // a rule the client has no hint for
      entry('Misplaced alignment tab character &.'),             // the server matched no rule
    ]);
    expect(a).toMatchObject({ index: 0, ruleId: 'hint_double_subscript', details: [], title: 'Double subscript.' });
    expect(b).toMatchObject({ index: 1, ruleId: 'hint_runaway', details: [], title: 'Runaway argument?' });
    expect(c).toMatchObject({ index: 2, ruleId: null, details: [], title: 'Misplaced alignment tab character &.' });
  });

  it('names the missing package of an undefined command', () => {
    const [a, b] = annotateEntries([
      entry('Undefined control sequence.', { ruleId: UCS, content: 'l.12 \\includegraphics\n                   {fig.png}' }),
      entry('Undefined control sequence.', { ruleId: UCS, content: 'l.13 \\frobnicate\n' }),
    ]);
    expect(a!.details).toEqual(['\\includegraphics']);
    expect(a!.title).toBe('是不是少了 \\usepackage{graphicx}？');
    expect(hintFor(a!.ruleId, a!.details)).toEqual(['看起来少了宏包：`\\includegraphics` 命令要在导言区加上 `\\usepackage{graphicx}` 才能用。']);
    expect(b!.title).toBe('Undefined control sequence.');
    expect(hintFor(b!.ruleId, b!.details)![0]).toContain('编译器不认识你用的某个命令');
  });

  it('names the missing package of an undefined environment', () => {
    const [a] = annotateEntries([entry('LaTeX Error: Environment align undefined.', { ruleId: 'hint_undefined_environment', content: '\\begin{align}\n' })]);
    expect(a!.title).toBe('是不是少了 \\usepackage{amsmath}？');
  });

  it("suggests the package of Overleaf's list for an undefined command or environment", () => {
    expect(suggestedPackage(UCS, '\\citep')).toBe('\\usepackage{natbib}');
    expect(suggestedPackage(UCS, '\\cmidrule')).toBe('\\usepackage{booktabs}');
    expect(suggestedPackage('hint_undefined_environment', 'align*')).toBe('\\usepackage{amsmath}');
    expect(suggestedPackage('hint_undefined_environment', 'justify')).toBe('\\usepackage{ragged2e}');
    expect(suggestedPackage(UCS, 'align')).toBeNull();                         // an environment, not a command
    expect(suggestedPackage('hint_undefined_environment', '\\citep')).toBeNull();
    expect(suggestedPackage(UCS, '\\frobnicate')).toBeNull();
    expect(suggestedPackage(UCS, 'constructor')).toBeNull();
    expect(suggestedPackage('hint_double_subscript', '\\citep')).toBeNull();
    expect(suggestedPackage(UCS, undefined)).toBeNull();
  });

  it('extracts nothing from the context lines of other rules', () => {
    const [a] = annotateEntries([entry('LaTeX Error: Environment align undefined.', { ruleId: 'hint_double_subscript', content: '\\begin{align}\n' })]);
    expect(a).toMatchObject({ details: [], title: 'LaTeX Error: Environment align undefined.' });
  });
});

describe('hints', () => {
  it('has a Chinese hint for every rule the client knows', () => {
    const ruleIds = [
      'hint_misplaced_alignment_tab_character', 'hint_extra_alignment_tab_has_been_changed', 'hint_display_math_should_end_with',
      'hint_missing_inserted', 'hint_reference_undefined', 'hint_there_were_undefined_references',
      'hint_citation_on_page_undefined_on_input_line', 'hint_label_multiply_defined_labels', 'hint_float_specifier_changed',
      'hint_no_positions_in_optional_float_specifier', 'hint_undefined_control_sequence', 'hint_undefined_environment',
      'hint_file_not_found', 'hint_unknown_graphics_extension', 'hint_unknown_float_option_h', 'hint_unknown_float_option_q',
      'hint_math_allowed_only_in_math_mode', 'hint_mismatched_environment', 'hint_mismatched_brackets',
      'hint_can_be_used_only_in_preamble', 'hint_missing_right_inserted', 'hint_double_superscript', 'hint_double_subscript',
      'hint_no_author_given', 'hint_somethings_wrong_perhaps_a_missing_item', 'hint_misplaced_noalign',
      'hint_no_line_here_to_end', 'hint_verb_ended_by_end_of_line', 'hint_illegal_unit_of_measure_pt_inserted',
      'hint_extra_right', 'hint_missing_begin_document', 'hint_mismatched_environment2', 'hint_mismatched_environment3',
      'hint_mismatched_environment4', 'hint_missing_character_there_is_no_in_font',
    ];
    expect([...HINT_RULE_IDS].sort()).toEqual([...ruleIds].sort());
    for (const id of ruleIds) {
      const paragraphs = hintFor(id, [])!;
      expect(paragraphs.length).toBeGreaterThan(0);
      // Translated: CJK text, and no links to the Overleaf documentation site.
      expect(paragraphs.join('')).toMatch(/[\u4e00-\u9fff]/);
      expect(paragraphs.join('')).not.toMatch(/overleaf|https?:/i);
    }
  });

  it("is keyed by rule ids the server assigns (shared/latex/log-rules.ts)", () => {
    const serverIds = new Set(LOG_RULES.map(r => r.ruleId));
    for (const id of HINT_RULE_IDS) expect(serverIds, id).toContain(id);
    // The client reads the server's rule id; for example the cascades are already gone.
    const kept = applyLogRules<{ message: string; ruleId?: string }>([
      { message: "Error: `\\end{itemize}' expected but found `\\end{document}'." },
      { message: "Warning: No matching \\end found for `\\begin{itemize}'." },
      { message: 'Missing \\begin{document}.' },
    ]);
    expect(kept.map(e => e.ruleId)).toEqual(['hint_mismatched_environment2', 'hint_missing_begin_document']);
  });

  it('has no hint without a rule', () => {
    expect(hintFor(null, [])).toBeNull();
    expect(hintFor('hint_runaway', [])).toBeNull();
  });

  it('splits code spans out of a paragraph', () => {
    expect(splitCode('用 `\\usepackage{float}` 的 `[H]`')).toEqual(['用 ', '\\usepackage{float}', ' 的 ', '[H]', '']);
  });
});
