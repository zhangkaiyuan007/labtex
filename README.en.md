<div align="center">

# labtex

**A paper workspace for your research group.**<br/>
Discussion, collaborative LaTeX and fast compiles in one place, on your own server. Open source and free.

[简体中文](README.md) · **English**

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
![Self-hosted](https://img.shields.io/badge/self--hosted-Debian%2012%2F13-a81d33?logo=debian&logoColor=white)
![TeX Live 2026](https://img.shields.io/badge/TeX%20Live-2026-008080)

</div>

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-workspace-dark.png">
  <img alt="The labtex paper workspace: co-authors' avatars on the file tree and outline, two people typing in the editor, the compiled PDF and the paper's discussion" src=".github/assets/hero-workspace-light.png">
</picture>
</p>

> [!NOTE]
> **The interface is in Simplified Chinese only.** Code, comments and the [deployment guide](deploy/README.md) are in English; the full manual and the design specs are in Chinese.

A week before the deadline, five people are editing one paper. The group chat scrolls past faster than anyone can read, nobody knows who is rewriting which section, the free plan stops compiling after ten seconds, and somebody's laptop holds `final_v3_really_final.tex`.

labtex puts all of that in one place:

### 💬 The discussion sits next to the paper
Channels and topics replace the group chat, and every paper gets its own topic. Select a passage in the editor, send it to the channel, and the card in the message jumps back to that line.

### 👀 See who is editing which section
Live cursors, avatars on the outline, and a Twitch-style LIVE list ("§3.2 · Zhang San"): one click and you follow them. Simultaneous edits merge by themselves: no locks, nobody overwrites anybody.

### ⚡ One compile, everyone sees it
Compiles run on the server: a preview in about 2 s, the full build right after in the background. The same content is never compiled twice, and the result goes to everyone with the paper open. No paid tiers; you set the timeouts.

### 🤖 Your Claude Code writes along
Claude Code and Codex read and edit the paper through MCP, compile it, read the errors and answer comments, while co-authors watch the text change in their editors; history marks which changes came from an AI. People who prefer their own editor `git clone`, write locally and `git push`, merged with whoever is typing in the browser.

<p align="center">
<img alt="Two windows on the same paper: one person types in §3.2, the other sees the cursor, the name tag and the new text live" src=".github/assets/coedit-live.gif" width="80%">
</p>

Offline editing that survives closing the tab, sandboxed compiles, automatic git history, comments, invites for outside co-authors and an admin page are all there too.

## Try it locally

Linux, Node ≥ 24 and npm:

```bash
git clone https://github.com/zhangkaiyuan007/labtex && cd labtex
npm ci
npm run dev        # then open http://localhost:5173
```

On the first start the terminal prints an admin invite link; open it to create the first account. Locally a fake compile engine stands in for TeX.

## Deploy

One Debian 12/13 server, two systemd services and Caddy (automatic HTTPS); the data is one SQLite file plus a git repository per paper. 2 vCPU / 4 GB is enough for a small group; use 4–8 vCPU and 8–16 GB for 10–30 people.

→ [Deployment guide](deploy/README.md) · [完整部署手册（中文）](deploy/RUNBOOK.md)

## Connect Claude Code or Codex

Create a token under **个人设置 → 访问令牌** (settings → access tokens) with the MCP scope; the dialog shows the commands to paste:

```bash
claude mcp add --transport http -s user labtex https://your.host/mcp --header "Authorization: Bearer <token>"
```

Then tell Claude Code "cut §3.2 to half a page and compile it". It has exactly your rights: a paper you may only read, it cannot change.

---

<details>
<summary><b>labtex vs Overleaf</b></summary>

|  | labtex | Overleaf Community Edition (self-hosted) | overleaf.com free plan |
|---|---|---|---|
| Real-time collaboration | ✅ cursors, file-tree and outline avatars, follow mode, LIVE list | ✅ cursors, online avatars | ✅ |
| Comments | ✅ | ❌ ([Server Pro only](https://docs.overleaf.com/on-premises/welcome/server-pro-vs.-community-edition)) | ✅ |
| Track changes | ❌ | ❌ Server Pro only | 💲 paid plans |
| Compile time limit | set by the admin | set by the admin | [10 s](https://www.overleaf.com/blog/changes-to-free-compile-timeout) |
| Sandboxed compiles | ✅ | ❌ [only for trusted users](https://docs.overleaf.com/on-premises/welcome/server-pro-vs.-community-edition) | ✅ |
| Group channels and topics | ✅ | ❌ | ❌ |
| Offline editing | ✅ | ❌ | ❌ |
| Git clone / push | ✅ | ❌ Server Pro only | 💲 paid plans |
| Claude Code / Codex editing the paper (MCP) | ✅ | ❌ | — |
| Visual editor | ❌ on purpose | ✅ | ✅ |
| UI languages | Chinese only | many | many |
| Deployment | 2 systemd services + Caddy, SQLite | Docker, MongoDB, Redis | — |

If what you want is "Overleaf as it is, plus every Pro feature" (track changes, SSO, many languages), look at [ayakaleaf-pro](https://github.com/ayaka-notes/ayakaleaf-pro). labtex takes another road: redesigned around one research group's collaboration, giving up some of Overleaf's breadth.

</details>

<details>
<summary><b>Architecture and measured numbers</b></summary>

```mermaid
flowchart LR
    W["Browser<br/>React 19 · CodeMirror 6 · Yjs · pdf.js"] -- "HTTPS" --> C[Caddy]
    C --> Core["core · Node 24<br/>REST · SSE · Yjs WebSocket<br/>scheduler · git history · MCP"]
    Core --- DB[("SQLite · blobs · git repositories")]
    Core -- "HTTP" --> Worker["worker · Rust<br/>bubblewrap sandbox · latexmk / TeX Live"]
```

| | Result |
|---|---|
| Keystroke to next frame p95 (3000 lines, 3 remote typists) | 16–24 ms |
| A types → B sees, p95 (loopback) | 6.7–8.3 ms |
| 2 vCPU VPS, a 10-page paper: preview / full build | 2.1 s / 16.5 s |
| Tests | ~3000 Vitest, ~180 Rust, 77 Playwright end-to-end |

Specs (Chinese): [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/DESIGN.md`](docs/DESIGN.md).

</details>

## Acknowledgements and license

labtex ports Overleaf's grammars, log parser, outline and comment positioning code (see [NOTICE](NOTICE.md)) and builds on Yjs, Hocuspocus, CodeMirror, pdf.js, TeX Live, bubblewrap, Hono and Caddy. The channel UI borrows from Twitch, Telegram and Zulip.

[AGPL-3.0](LICENSE): if you modify labtex and let others use it over a network, you must offer them your modified source.
