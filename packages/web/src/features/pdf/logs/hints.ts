// Ported from Overleaf (https://github.com/overleaf/overleaf), commit e039ad2, AGPL-3.0:
//   services/web/frontend/js/ide/human-readable-logs/HumanReadableLogsHints.tsx
// Copyright (C) Overleaf. This file is part of labtex and is distributed under the GNU Affero General
// Public License, version 3 (see the Overleaf repository for the full licence text).
//
// Changes for labtex (ARCH §8.6, DESIGN §4.13): the hints are translated into Chinese; the links to the
// Overleaf documentation site (extraInfoURL, WikiLink) are removed; JSX became plain strings in which
// `backticks` mark code, rendered by LogEntry.tsx. The rule id `hint_missing_begin_document_` of the
// original (a typo that kept the hint from ever showing) is `hint_missing_begin_document` here, matching
// the rule.

import { suggestedPackage } from './rules.ts';

/** One hint: paragraphs of text with `code` spans. `details` is what the rule extracted (rules.ts). */
export type LogHint = (details: readonly string[]) => string[];

const same = (...paragraphs: string[]): LogHint => () => paragraphs;

const UNDEFINED_REFERENCE = same('引用了一个还没有定义的标签。如果已经写了标签，检查 `\\ref{...}` 里的名字和 `\\label{...}` 里的是否完全一致。');
const UNMATCHED_BEGIN = same('`\\begin{...}` 没有对应的 `\\end{...}`。');

const HINTS: Readonly<Record<string, LogHint>> = {
  hint_misplaced_alignment_tab_character: same(
    '对齐符 `&` 用错了地方。要对齐内容，必须写在对齐环境里，例如 `\\begin{align} … \\end{align}`、`\\begin{tabular} … \\end{tabular}`。如果是想在正文里写一个 & 符号，要写成 `\\&`。',
  ),
  hint_extra_alignment_tab_has_been_changed: same(
    '表格某一行的对齐符 `&` 写多了，多出来的那个被当成了换行。检查表格声明的列数是否与每一行的内容一致。',
  ),
  hint_display_math_should_end_with: same(
    '行间公式结尾少了 `$`。行间公式要写成 `$$ … $$`，检查每个公式两边的 `$` 是否成对。',
  ),
  hint_missing_inserted: same(
    '数学表达式和数学符号都要放在数学模式里。',
    '行内公式用 `$...$`，行间公式用 `\\[...\\]` 或 equation 这类数学环境。',
    '下标（`_`）、积分（`\\int`）、希腊字母（`\\alpha`、`\\beta`、`\\delta`）和修饰（`\\vec{x}`、`\\tilde{x}`）这些符号都是这样。',
  ),
  hint_reference_undefined: UNDEFINED_REFERENCE,
  hint_there_were_undefined_references: UNDEFINED_REFERENCE,
  hint_citation_on_page_undefined_on_input_line: same(
    '引用的文献不在参考文献里。检查 `\\cite{...}` 的键在 .bib 文件里是否存在，两边拼写是否一致。',
  ),
  hint_label_multiply_defined_labels: same('同一个标签用了不止一次。确认每个 `\\label{...}` 只标记一个对象。'),
  hint_float_specifier_changed: same(
    '浮动体位置参数 `h` 要求太严，LaTeX 没法在这里排得好看。试着放宽成 `ht`，必要时用 `htbp`。如果一定要固定在这里，可以用 float 宏包的 `[H]`。',
  ),
  hint_no_positions_in_optional_float_specifier: same(
    '浮动体的方括号里没有写位置参数。在方括号里加上位置（例如 `\\begin{figure}[h]`），或者去掉方括号（`\\begin{figure}`）。',
  ),
  hint_undefined_control_sequence: details => {
    const command = details[0];
    const usepackage = suggestedPackage('hint_undefined_control_sequence', command);
    if (command && usepackage) return [`看起来少了宏包：\`${command}\` 命令要在导言区加上 \`${usepackage}\` 才能用。`];
    return ['编译器不认识你用的某个命令。检查命令有没有拼错；如果它来自某个宏包，确认已经在导言区用 `\\usepackage{...}` 加载了这个宏包。'];
  },
  hint_undefined_environment: details => {
    const environment = details[0];
    const usepackage = suggestedPackage('hint_undefined_environment', environment);
    if (environment && usepackage) return [`看起来少了宏包：\`${environment}\` 环境要在导言区加上 \`${usepackage}\` 才能用。`];
    return ['编译器不认识用 `\\begin{…}` 和 `\\end{…}` 写的这个环境。确认导言区加载了它所需的宏包，并且环境名拼写正确。'];
  },
  hint_file_not_found: same(
    '编译器找不到要引入的文件。确认文件已经上传到这篇论文里，并且路径写对了（相对于主文件所在的目录）。',
  ),
  hint_unknown_graphics_extension: same(
    '编译器不认识某张图片的文件类型。确认图片格式是当前引擎支持的，并且文件名里只有扩展名前面那一个句点（.）。',
  ),
  hint_unknown_float_option_h: same('编译器不认识浮动体位置参数 `H`。在导言区加上 `\\usepackage{float}` 就可以用了。'),
  hint_unknown_float_option_q: same('用了一个编译器不认识的浮动体位置参数。可用的位置参数有 `h`、`t`、`b`、`p` 和 `!`。'),
  hint_math_allowed_only_in_math_mode: same(
    '这个字体命令只能在数学模式里用（例如 `$ … $` 或 `\\begin{math} … \\end{math}`）。在数学模式之外，改用对应的文本命令：`\\textrm`、`\\textit` 等。',
  ),
  hint_mismatched_environment: UNMATCHED_BEGIN,
  hint_mismatched_brackets: same('有一个开括号没有对应的闭括号。'),
  hint_can_be_used_only_in_preamble: same(
    '一个只能在导言区用的命令出现在了正文里。确认 `\\documentclass[…]{…}` 和所有 `\\usepackage{…}` 都写在 `\\begin{document}` 之前。',
  ),
  hint_missing_right_inserted: same(
    '表达式用 `\\left` 开了头，却没有对应的 `\\right`。确认每处 `\\left` 和 `\\right` 都成对出现，或者改用 `\\Biggl` 和 `\\Biggr`。',
  ),
  hint_double_superscript: same(
    '上标写成了 `a^b^c` 这样的连写，或者撇号后面又跟了上标。多重上标要用花括号分组，例如写成 `a^{b^c}`。',
  ),
  hint_double_subscript: same('下标写成了 `a_b_c` 这样的连写。多重下标要用花括号分组，例如写成 `a_{b_c}`。'),
  hint_no_author_given: same('用了 `\\maketitle`，但没有指定作者。在导言区用 `\\author{…}` 加上作者即可。'),
  hint_somethings_wrong_perhaps_a_missing_item: same(
    '列表里一个条目都没有。确认列表的每一项都用 `\\item` 开头，并且没有把列表放进表格里。',
  ),
  hint_misplaced_noalign: same('`\\hline` 用错了地方，可能写在了表格之外。如果它在表格里，试着在它前面加上 `\\\\`。'),
  hint_no_line_here_to_end: same(
    '在 LaTeX 不允许换行的地方用了 `\\\\` 或 `\\newline`。换行只能跟在一段文字之后；在列表和其他环境里换行要格外小心。',
  ),
  hint_verb_ended_by_end_of_line: same('`\\verb` 用错了。试着把它换成 `\\begin{verbatim} … \\end{verbatim}`。'),
  hint_illegal_unit_of_measure_pt_inserted: same(
    '写了一个长度却没有单位（pt、mm、cm 等）。如果并没有写长度，检查是不是在换行 `\\\\` 后面紧跟了方括号 `[…]`。',
  ),
  hint_extra_right: same('写了 `\\right` 却没有对应的 `\\left`。检查所有 `\\left` 和 `\\right` 是否成对。'),
  hint_missing_begin_document: same('没有找到 `\\begin{document}`。确认导言区之后写了 `\\begin{document}`，并且论文设置里的主文件是对的。'),
  hint_mismatched_environment2: UNMATCHED_BEGIN,
  hint_mismatched_environment3: UNMATCHED_BEGIN,
  hint_mismatched_environment4: UNMATCHED_BEGIN,
  hint_missing_character_there_is_no_in_font: same(
    '当前字体缺少部分字符，PDF 中可能出现空白。请换用包含这些字符的字体。如果写的是中文，可以用 XeLaTeX 编译，并在导言区加入 `\\usepackage[UTF8]{ctex}`。',
  ),
};

/** The Chinese hint of a rule, or null when there is none (the entry then shows only the log text). */
export function hintFor(ruleId: string | null, details: readonly string[]): string[] | null {
  if (!ruleId) return null;
  const hint = HINTS[ruleId];
  return hint ? hint(details) : null;
}

/** Splits a hint paragraph into text and `code` parts (odd indexes are code). */
export function splitCode(paragraph: string): string[] {
  return paragraph.split('`');
}

export const HINT_RULE_IDS: readonly string[] = Object.keys(HINTS);
