// New-paper templates (ARCH §11 WP3, DESIGN §2.11). article-zh keeps `\usepackage[UTF8]{ctex}` on a line of
// its own before \begin{document}, so the preamble can be precompiled (§6.11), and compiles with xelatex.

import type { Compiler, ProjectTemplate } from '@labtex/shared';

export interface Template { files: Record<string, string>; mainPath: string; compiler: Compiler | 'default' }

const ARTICLE_PREAMBLE = '\\documentclass{article}\n\\usepackage{amsmath}\n\\usepackage{graphicx}\n';

/**
 * The blank paper has one line of body text: an empty body gives TeX "No pages of output.", and a new user's
 * first sight of the editor would be a failed build with no error in it (final review 2026-10-19).
 */
export const BLANK_MAIN = '\\documentclass{article}\n\\begin{document}\n\n% 从这里开始写。\nHello, \\LaTeX!\n\n\\end{document}\n';

export const TEMPLATES: Readonly<Record<ProjectTemplate, Template>> = {
  blank: {
    files: { 'main.tex': BLANK_MAIN },
    mainPath: 'main.tex',
    compiler: 'default',
  },
  article: {
    files: { 'main.tex': `${ARTICLE_PREAMBLE}\n\\begin{document}\n\n\\section{Introduction}\n\n\\end{document}\n` },
    mainPath: 'main.tex',
    compiler: 'default',
  },
  'article-zh': {
    files: { 'main.tex': `${ARTICLE_PREAMBLE}\\usepackage[UTF8]{ctex}\n\n\\begin{document}\n\n\\section{引言}\n\n\\end{document}\n` },
    mainPath: 'main.tex',
    compiler: 'xelatex',
  },
};
