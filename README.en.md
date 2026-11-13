# labtex

A self-hosted collaborative LaTeX editor for research groups. It works much like Overleaf, and adds group discussion channels, presence, and direct paper editing by Claude Code / Codex.

[简体中文](README.md) · [![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

> [!NOTE]
> The interface is in Simplified Chinese only. Code, comments and the [deployment guide](deploy/README.md) are in English.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-workspace-dark.png">
  <img alt="The paper workspace: file tree and outline on the left, the editor in the middle, the PDF and the discussion on the right" src=".github/assets/hero-workspace-light.png">
</picture>

## Main features

- **Discussion next to the paper**: the group has channels, and every paper gets a discussion topic, so no separate chat group is needed. Select text in the editor to post it to the channel; the message links back to that line.
- **See where others are editing**: other people's cursors in the editor, and on the file tree and outline who is in which file and section. You can follow someone. Simultaneous edits merge automatically.
- **Fast compiles, no time limit**: compiles run on the server. A 10-page paper previews in about 2 s, and the full build follows in the background. Unchanged content is not compiled again, and everyone shares the result. The admin sets the timeouts.
- **AI edits the paper directly**: Claude Code and Codex read and edit the paper, compile it, read errors and reply to comments through MCP. Co-authors see the changes live. The AI has only your own permissions.
- **git**: `git clone` to work locally and `git push` back. Pushes merge with edits made in the browser at the same time.
- **Offline editing**: keep writing while offline, close the tab, and the edits merge when you reconnect.

Also: comments, automatic version history, sandboxed compiles, invites for outside co-authors, an admin page.

## Try it locally

Linux and Node 24 or newer:

```bash
git clone https://github.com/zhangkaiyuan007/labtex && cd labtex
npm ci
npm run dev
```

Open http://localhost:5173. On first start the terminal prints an admin invite link; use it to create the first account. Locally a fake compile engine stands in for TeX.

## Deploy

One Debian 12/13 server running two systemd services behind Caddy (HTTPS). Data lives in SQLite plus one git repository per paper. 2 vCPU / 4 GB is enough for a small group; use 4–8 vCPU and 8–16 GB for 10–30 people.

See the [deployment guide](deploy/README.md) ([Chinese manual](deploy/RUNBOOK.md)).

## Connect Claude Code / Codex

Create a token under **个人设置 → 访问令牌** (settings → access tokens) with the MCP scope; the page shows the commands. Claude Code:

```bash
claude mcp add --transport http -s user labtex https://your.host/mcp --header "Authorization: Bearer <token>"
```

Codex:

```bash
export LABTEX_TOKEN=<token>
codex mcp add labtex --url https://your.host/mcp --bearer-token-env-var LABTEX_TOKEN
```

## Use git

The paper menu's **Git 克隆与推送** shows the address. Any user name; the password is a token with a git scope:

```bash
git clone https://your.host/git/<paper-id>.git
```

`git pull` gets the latest content from the web, `git push` updates the paper in the web editor. A push that changes the same lines as an edit in the browser is refused; pull first, then push.

<details>
<summary><b>Compared with Overleaf</b></summary>

|  | labtex | Overleaf Community Edition (self-hosted) | overleaf.com free plan |
|---|---|---|---|
| Real-time collaboration | ✅ cursors, presence on file tree and outline, follow mode | ✅ cursors, online avatars | ✅ |
| Comments | ✅ | ❌ [Server Pro only](https://docs.overleaf.com/on-premises/welcome/server-pro-vs.-community-edition) | ✅ |
| Track changes | ❌ | ❌ Server Pro only | paid |
| Compile time limit | set by the admin | set by the admin | [10 s](https://www.overleaf.com/blog/changes-to-free-compile-timeout) |
| Sandboxed compiles | ✅ | ❌ | ✅ |
| Group channels | ✅ | ❌ | ❌ |
| Offline editing | ✅ | ❌ | ❌ |
| git clone / push | ✅ | ❌ Server Pro only | paid |
| Claude Code / Codex edit the paper | ✅ | ❌ | — |
| Visual editor | ❌ | ✅ | ✅ |
| UI languages | Chinese | many | many |
| Deployment | 2 systemd services + Caddy | Docker, MongoDB, Redis | — |

If you need track changes, SSO or a multilingual UI, try [ayakaleaf-pro](https://github.com/ayaka-notes/ayakaleaf-pro) (Overleaf Community Edition with the Pro features).

</details>

<details>
<summary><b>Architecture</b></summary>

- **core** (Node 24, `packages/server`): REST API, event stream, Yjs collaboration, compile scheduling, git history, MCP
- **worker** (Rust, `crates/labtex-worker`): runs latexmk / TeX Live in a bubblewrap sandbox
- **web** (React 19, `packages/web`): CodeMirror 6, pdf.js
- Data: SQLite, content-addressed files, one git repository per paper

Design specs (Chinese): [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/DESIGN.md`](docs/DESIGN.md).

Development: `npm run dev`, `npm test`, `npm run e2e`, `npm run ci`.

</details>

## License

[AGPL-3.0](LICENSE). Parts are ported from [Overleaf](https://github.com/overleaf/overleaf); see [NOTICE](NOTICE.md).
