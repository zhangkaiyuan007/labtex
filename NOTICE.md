# Third-party code in labtex

labtex's own code is licensed under the **GNU Affero General Public License v3.0 or later**. The files ported from Overleaf stay under **AGPL-3.0** (version 3, as Overleaf releases them), so the project as a whole is distributed under AGPL-3.0 ([`LICENSE`](LICENSE)). Every ported file names its source and commit in its header. The licensing decision is recorded in [`docs/ARCHITECTURE.md` appendix A](docs/ARCHITECTURE.md#附录-a--许可证登记要移植代码的来源).

## Overleaf

[overleaf/overleaf](https://github.com/overleaf/overleaf) at commit `e039ad2` (2026-09-17). Copyright © Overleaf contributors, AGPL-3.0.

| Ported from Overleaf | Where it lives in labtex |
|---|---|
| `lezer-latex/{latex.grammar,tokens.mjs}`, `lezer-bibtex/*` | `packages/web/src/features/editor/lang-latex/`, `lang-bibtex/` |
| LaTeX completions: environments, packages, classes, bibliography styles, the top-hundred snippets; close-bracket config; indentation | `packages/web/src/features/editor/lang-latex/`, `editor/indentation.ts` |
| `utils/tree-operations/outline.ts` and its helpers | `packages/web/src/features/editor/outline/` |
| `review-panel/utils/position-items.ts` (algorithm) | `packages/web/src/features/comments/position.ts` |
| `ide/log-parser/{latex,bib}-log-parser.ts`, the human-readable log rules, and their test logs | `packages/shared/src/latex/` (test logs: `packages/shared/src/latex/fixtures/overleaf/`, see its `NOTICE`) |
| `ide/human-readable-logs/{HumanReadableLogsHints.tsx,HumanReadableLogsRules.tsx,HumanReadableLogsPackageSuggestions.ts}` | `packages/web/src/features/pdf/logs/` |
| `utils/tree-operations/comments.ts` | `packages/web/src/features/editor/lang-latex/fold-comments.ts` |
| `services/clsi/test/acceptance/fixtures/examples/*` (test documents) | `packages/web/src/features/editor/lang-latex/corpus/` |
| Toolbar commands, word count and spell-check text spans (adapted) | `packages/web/src/features/editor/commands.ts`, `wordcount.ts`, `spelling/words.ts` |

## Hocuspocus

[ueberdosis/hocuspocus](https://github.com/ueberdosis/hocuspocus), MIT. About a dozen lines of WebSocket wiring follow Hocuspocus 4.7.1's `Server.ts` and live in labtex's `packages/server/src/collab/hocuspocus.ts`.

## Design references

Twitch, Telegram, Zulip, Buzz and Overleaf informed layouts, interactions and some numeric values: sizes, timings and a few color values (for example Twitch's grey ramp and live red). The editor's syntax colors start from Overleaf's textmate / overleaf_dark themes, which derive from Ace's BSD-licensed themes. No code, logos, brand names or proprietary fonts were copied.

## Runtime dependencies

The npm and Cargo dependencies keep their own licenses; see `package-lock.json` and `Cargo.lock`. The self-hosted fonts are Inter, JetBrains Mono and Noto Sans SC, all under the SIL Open Font License 1.1. At compile time the worker uses TeX Live, whose packages carry their own licenses, mostly LPPL.
