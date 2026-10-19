<div align="center">

# labtex

**A self-hosted Overleaf alternative for research groups.**<br/>
Group channels, real-time collaborative LaTeX, and fast sandboxed compiles, all on your own server.

[简体中文](README.zh-CN.md) · **English**

[Features](#features) · [vs Overleaf](#labtex-vs-overleaf) · [Deploy](deploy/README.md) · [Architecture](#architecture) · [FAQ](#faq)

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
![Node 24](https://img.shields.io/badge/node-24-339933?logo=nodedotjs&logoColor=white)
![Rust](https://img.shields.io/badge/worker-Rust-b7410e?logo=rust&logoColor=white)
![TeX Live 2026](https://img.shields.io/badge/TeX%20Live-2026-008080)
![Self-hosted](https://img.shields.io/badge/self--hosted-Debian%2012%2F13-a81d33?logo=debian&logoColor=white)

</div>

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-workspace-dark.png">
  <img alt="The labtex paper workspace: file tree and outline with collaborators' avatars, the LaTeX editor with two remote cursors, the compiled PDF, and the paper's discussion topic" src=".github/assets/hero-workspace-light.png">
</picture>
<br/>
<sub>The paper workspace: outline and file tree show who is where, two co-authors type in §3.2 and §4.1, the PDF is compiled on the server, and the paper's channel topic sits on the right.</sub>
</p>

> [!NOTE]
> **The interface is in Simplified Chinese only.** labtex was built for one research group, PAIRS Lab, and runs there in production. Code, most comments and the deployment guide are in English (contract files quoted from the Chinese specs keep Chinese comments). The full deployment manual and the design specs are in Chinese.

## What is labtex?

labtex is an internal platform for a research group of roughly 10–30 people. It merges two tools that groups usually keep apart:

- **Channels** (Twitch- and Telegram-style) replace the WeChat or Slack group. Every paper gets its own topic in a channel, and a selection in the editor can be sent to the channel and jumped back to.
- **A collaborative LaTeX workspace** modeled on Overleaf. Several people edit the same paper at once and can see who is where. The paper compiles on your own server, with compile timeouts your admin sets and no membership tiers.

**Good fit:** an invite-only, mutually trusting group with one Linux server, writing in LaTeX.<br/>
**Not a fit:** public SaaS with anonymous sign-up; Typst-first writing; workflows that depend on track changes or a rich-text editor today.

## Why

The motivation, in the group's own requirements:

1. **No memberships, no compile limits.** Timeouts, project counts and collaborator counts are set by the admin. overleaf.com's free plan [now stops compiles after 10 s](https://www.overleaf.com/blog/changes-to-free-compile-timeout).
2. **Many people on one paper, and you can see where everyone is editing.**
3. **Invites** for members and for outside co-authors.
4. **Channels** for discussion, more organized than a chat group, and you can open a paper straight from them.
5. **Fast compiles**, even when several people edit and compile the same paper at once. LaTeX comes first; Typst is not the main path.
6. **An editor that feels like Overleaf**, with outline and comments, minus the visual editor.

## Features

### 💬 Channels instead of a chat group

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/channel-timeline-dark.png">
  <img alt="A channel's all-messages timeline: paper topics with compile status, a failed-compile card, anchor cards quoting the paper, KaTeX math, and the channel sidebar showing who is editing" src=".github/assets/channel-timeline-light.png">
</picture>

- **Channel → topic**, like Telegram forum groups. Each paper automatically has a topic, and the topic moves with the paper.
- **"All messages" timeline** across topics. Sticky section headers show the topic color, who is editing right now, and the last compile status.
- **Send a selection to the channel.** Select text in the editor and post it as an anchor card (file, line, §section, 3 lines of source). The card's 跳转 button opens the workspace at that spot. If the text has changed since, the card says so and links the version it quoted.
- **Twitch-style LIVE list** in the sidebar: which papers are being edited, by whom, and in which section ("§3.2 · 张三"). One click opens the paper and follows that person.
- Markdown with lazy-loaded KaTeX, replies, reactions, pins, @mentions, attachments (screenshots are compressed to WebP in the browser), full-text search that works for Chinese, unread counts, and desktop notifications.

### 👥 Real-time co-editing: see where everyone is

<img alt="Two windows of the same paper: one co-author types in §3.2 and the other sees the caret, name tag and tinted insertion live, with presence avatars on the outline" src=".github/assets/coedit-live.gif">

- **Yjs CRDT + CodeMirror 6.** Edits merge automatically with no locking. Every acknowledged keystroke is appended to SQLite before it is merged, so even `kill -9` on the server loses nothing that was confirmed.
- **Presence in three places:**
  - remote cursors and name tags in the editor;
  - avatars on the file tree (which file);
  - avatars on the outline (which section).
- **Follow mode** tracks someone's file switches and scrolling. A `?follow=` link opens the workspace already following them.
- **Recent insertions by others are tinted** and fade over 10 minutes, so you can see what changed while you were away.
- **"Editing" is separate from "online":** presence is based on the last input, not on an open tab.

### ✍️ An editor that feels like Overleaf

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/outline-presence-dark.png">
  <img alt="File tree and outline with presence avatars, a remote cursor with a name tag, and an error marked in the gutter" src=".github/assets/outline-presence-light.png">
</picture>

- LaTeX and BibTeX syntax highlighting, folding and bracket matching, using lezer grammars ported from Overleaf.
- **Autocompletion:**
  - commands, environments, packages and classes;
  - `\ref` labels, `\cite` keys and `\input` paths;
  - Overleaf's "top hundred" snippet list.
- **Outline numbered across the whole paper.** It follows `\input`/`\include` from the main file, `\appendix` included. Double-click a heading to jump in the PDF as well.
- Toolbar and menu bar, spell check in a Web Worker with a personal dictionary, word count that counts Chinese and English separately, and project-wide search.
- Overleaf's keyboard shortcuts, with an Emacs keymap as an option. ⌘K quick switcher across channels, topics, papers, people and files.

### ⚡ Compiles that are fast, shared and sandboxed

<img alt="A compile error: the log panel with a Chinese hint and the raw log, the offending line marked in the editor gutter, and an error count on the file tree" src=".github/assets/compile-errors-light.png">

- **Compile once, show everyone.** The cache key is a hash of every input file plus the engine and options. Content the paper already has a kept build for is not compiled again, and every result is pushed to everyone who has the paper open.
- **Preview first, full build later.** A single-pass preview appears quickly. latexmk then runs the full build (bibliography, cross-references) in the background and swaps it in, keeping your reading position within ±20 px.
- **The worker keeps a warm directory per paper.** It syncs only changed files and reuses `.aux` and `.bbl` from earlier runs.
- **Preamble format cache** for pdflatex (xelatex behind an admin switch). `mylatexformat` dumps the preamble, and it is rebuilt only when the preamble's inputs change.
- **TikZ cache** via `memoize`: an unchanged picture is never redrawn.
- **`\includeonly` preview range** shared by everyone working on the paper.
- **Scheduling:** at most one running and one queued job per paper, with the queue slot always holding the newest version. Fair scheduling across papers, and manual compiles take priority.
- **Sandbox:** each job runs in [bubblewrap](https://github.com/containers/bubblewrap):
  - no network, and nested user namespaces are refused;
  - `/usr` is read-only and `/tmp` is size-limited;
  - cgroup v2 limits memory, CPU and process count;
  - shell escape is off by default.

  The worker is a separate user that cannot see the database, and it refuses to start if any of its 8 self-checks fails.
- **Overleaf's log parser and hints:**
  - errors and warnings are marked on their lines in the editor;
  - 34 rules have Chinese explanations;
  - SyncTeX works in both directions, from the PDF to the source and back.

### 📝 Comments, history and review

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/comments-review-dark.png">
  <img alt="Comment cards aligned to their anchors, a detached comment with re-anchor and snapshot links, a reply thread, and the selection popover with Comment and Send to channel" src=".github/assets/comments-review-light.png">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/history-diff-dark.png">
  <img alt="History view: changed files, a unified diff with word-level highlights and folded context, and the snapshot list with authors, changed sections and a tag" src=".github/assets/history-diff-light.png">
</picture>

- **Comments anchored to text.** Cards line up with their anchors in the margin; this uses Overleaf's positioning algorithm. They support replies, @mentions and resolve. When the anchored text is deleted, the comment is marked **detached**, can be re-anchored, and re-attaches if the deletion is undone.
- Comment threads and channel messages convert into each other.
- **Commenter role:** can select, copy and comment, but the server makes the document read-only for them.
- **Automatic git history.** Each paper is a git repository. A snapshot is taken after 60 s idle or 10 min of continuous editing, with co-authors recorded as `Co-authored-by`.
- **History view:** diff between any two versions, side-by-side or unified, with the changed §sections listed.
- **Restore without losing anything:** restore the whole paper or selected files, and the current state is snapshotted first. Restores and file uploads rewrite only the changed lines, so other people's cursors and comment anchors stay put.
- **Version tags** ("submitted version") post a card to the paper's topic. Any version can be downloaded as a zip.

### 📶 Built for unreliable networks

<img alt="A co-author goes offline, keeps typing and reloads the tab; the edits survive and merge into the other window when the connection returns" src=".github/assets/offline-sync.gif">

- **Local-first files.** Every file has a local copy in IndexedDB. Close the tab while offline and your edits are still there, and they merge when you reconnect.
- **Messages go through an outbox.** They are written to IndexedDB first and retried with backoff. A client nonce makes the server store each message once, even across tabs.
- **SSE with `Last-Event-ID` replay**, plus keepalives that survive Cloudflare tunnels and CDNs.
- **Fast first paint:**
  - a hand-written Service Worker; after a deploy, only changed chunks are downloaded;
  - a persisted query cache;
  - the PDF is loaded with HTTP range requests;
  - CI enforces brotli size budgets (entry JS ≤ 120 KB, PDF viewer ≤ 180 KB).
- The admin page shows each member's round-trip time and PDF download rate, which helps when choosing a server location.

### 🔐 Invites, roles and admin

<img alt="The owner creates an invite link in the share dialog, a new person opens it, registers and lands directly in the paper" src=".github/assets/invite-flow.gif">

- **Invite-only.** Invites can be site-wide, per channel or per paper, each with a role, an expiry and a use limit. Only the link's hash is stored. **Guests** (people who register through a paper or channel invite) see only the paper or channel they were invited to.
- **Roles** at three levels:
  - site: admin, member, guest;
  - channel: admin, member;
  - paper: owner, editor, commenter, viewer.

  Server and client share one `can()` function, and every message, event, presence update and search result is trimmed to what the reader may see.
- **Admin page:**
  - runtime settings that apply without a restart;
  - members: disable accounts, reset passwords;
  - the live compile queue, with the option to kill jobs;
  - network quality per member;
  - an audit log.
- **Ops CLI:** `labtex doctor` checks permissions, disk, the worker, backup age and precompression. `labtex backup` and `labtex restore` make online, incremental backups with hard-linked blobs and one git bundle per paper.

<details>
<summary><b>Full feature list</b></summary>

**Channels and messages**
- Channels → topics (public or private channels; a fixed "general" topic, paper topics and discussion topics; Telegram-forum-style topic panel)
- Every paper has a topic in its channel; moving the paper moves the topic and its messages
- "All messages" timeline with sticky topic headers (topic color, who is editing, last compile status)
- Send a selection to the channel as an anchor card (file, line, §section, 3 lines of source), with 跳转 back to the code; "changed / detached" states and a link to the version quoted
- "From channel" bubbles in the editor margin on lines that were quoted
- Markdown (no raw HTML), KaTeX loaded on demand, arXiv IDs and DOIs become link chips
- Composer: @ / # / : completion, reply, ↑ to edit your last message, emoji picker, formatting bar, per-topic drafts, swappable Enter / Shift+Enter
- Reply, react, edit, delete, pin and copy link on every message (hover bar, right-click or long-press)
- Attachments by paste, drag or picker; screenshots compressed to WebP (≤ 2560 px) in the browser; "add to paper" from a paper topic
- Typing indicator, unread counts, "new messages" divider, jump-to-bottom with count, All / Unread / @me folders
- Topic management: create, pin, close, resolve, move to another channel, pin a message
- System chips and lifecycle cards (compile failed → recovered, new paper, version tag) updated in place; comment activity folded into one line
- Full-text search that works for Chinese (SQLite FTS5 trigram), scoped to topic, channel or everything, filtered by what you can read
- Home page "recent conversations" table (Zulip style) with paper columns: people editing, last compile
- Channel info sidebar: invite row, who is editing, papers / members / files tabs; paper card and last 3 snapshots in paper topics
- Desktop notifications and in-app toasts, per-channel notification level, unread count in the tab title
- ⌘K quick switcher (channels, topics, papers, people, files)
- Keyboard navigation (Alt+↑↓, F6 regions, ? cheat sheet), Alt+click preview without marking read, reading position restored

**Paper workspace and editor**
- Overleaf-style workspace: rail, file tree + outline, editor, PDF, 340 px discussion column; resizable; split / editor-only / PDF-only
- LaTeX and BibTeX grammars ported from Overleaf: highlighting, folding (including `% {` … `% }` regions), bracket closing
- Autocompletion: commands, environments, Overleaf's "top hundred" snippets, packages, classes, bibliography styles, `\ref` labels, `\cite` keys, `\input` paths
- Outline numbered along the `\input`/`\include` tree from the main file, `\appendix` included; double-click also scrolls the PDF
- Formatting toolbar and File / Edit / Insert / View / Format menus
- Spell check in a Web Worker (visible lines only), suggestions, personal dictionary synced across tabs and devices
- Word count that excludes commands, comments and math, counting English words and Chinese characters separately
- Soft-wrap hanging indent, indent guides, vertical multi-cursor, line comments, case conversion, Emacs keymap
- Project-wide literal search grouped by file
- File tabs with colored dots for who is viewing each file and a sync badge while a local copy is unmerged
- The paper's discussion in the workspace (replaces Overleaf's project chat), or popped out to its own window

**Real-time collaboration and presence**
- Yjs CRDT per file, CodeMirror 6 + y-codemirror.next, Hocuspocus server
- Remote cursors, selections and name tags in 8 fixed per-person colors
- Avatars on the file tree (which file) and the outline (which section)
- "N editing" based on the last input, separate from "online"; idle threshold set by the admin
- Follow mode (file switches and scrolling), paused by your own scroll, `?follow=` links
- Tint on text others inserted recently, fading in 3 steps over 10 minutes; can be turned off
- Twitch-style LIVE list in the channel sidebar ("§3.2 · 张三"), one click to open and follow
- Presence aggregated on the server and trimmed per reader (no access → only a count)
- Role changes apply instantly: demoted or archived → read-only on the spot; offline edits rejected after a role change are rolled back
- Every acknowledged update is appended to SQLite before merging: `kill -9` loses nothing confirmed
- Restores and uploads rewrite only changed lines (Myers diff), so cursors and comment anchors survive

**Compile and PDF**
- Content-addressed build cache: inputs the paper already has a kept build for are not compiled again, and every result is pushed to everyone
- Pure state-machine scheduler: 1 running + 1 queued per paper (newest version wins), fair across papers with aging, manual compiles first, reserved manual slots
- Server-side auto-compile (2.5 s after typing stops, and at least every 5 s while typing continues) only when someone has the PDF open; per-user opt-out
- Single-pass preview first, latexmk full build in the background, old PDF and scroll position kept meanwhile
- Warm per-paper directories with incremental sync and a known-good `.aux` snapshot; LRU eviction
- Preamble format cache with `mylatexformat` (pdflatex; xelatex behind an admin switch), rebuilt only when preamble inputs change; silent fallback with a 24 h negative cache
- memoize TikZ cache, verified by the worker's self-test at every start
- Shared `\includeonly` preview range with a banner; full builds still compile everything
- Engines: TeX Live (pdflatex / xelatex / lualatex, biber), tectonic as an alternative, a fake engine for development; engine and main file per paper
- Split compile button with running / queued / stale states and a menu (auto-compile, preview only, force rebuild, stop, clear cache)
- Log panel with Overleaf's parser: All / Errors / Warnings / Typesetting tabs, 34 hint rules in Chinese, labtex's own hints ("pdflatex would be N× faster"), downloadable outputs
- Errors and warnings marked in the gutter and on the file tree; click a log entry to jump to the line
- SyncTeX both ways, with an independent TypeScript parser (works while the worker is down)
- pdf.js viewer: range requests for the first screen, position kept within ±20 px across builds, cross-fade, zoom, dark PDF mode, download
- Compile-failure card in the paper's topic, updated to "recovered" when fixed, with a link straight to the log

**Comments and review**
- Selection popover (comment / send to channel) and Ctrl/⌘+Shift+C
- 230 px comment column, cards aligned to their anchors (Overleaf's positioning algorithm), collapsible; this file / all files
- Threads with replies, @mentions (only people who can see the paper), resolve / reopen / delete, resolved list
- Anchors stored as Yjs relative positions; deleted text → detached comment with the original text and a snapshot link; re-anchor; undo re-attaches
- Comment threads ↔ channel messages
- Commenter role: select, copy, comment, but read-only at the Yjs layer
- Comment list panel with detached comments first
- Drafts survive the anchored text being deleted by someone else

**History and versions**
- One git repository per paper; snapshots after 60 s idle or 10 min of editing, authored by whoever edited, others as `Co-authored-by`
- Full-page history: changed files, unified / side-by-side diff with folded context, snapshot list with avatars, line counts and changed §sections
- Compare any two versions, or "uncommitted changes"
- Safe restore of the whole paper or selected files (current state snapshotted first; the restore is itself a snapshot)
- Version tags with a card in the paper's topic
- Download any version as a zip (`git archive`)
- Deep links to snapshots, also from anchor cards ("view the version quoted")

**Projects and files**
- Paper list with All / Archived / Trash, filters and sorting by activity
- New paper from 3 templates (blank, article, Chinese ctex + xelatex) or by dropping a zip
- Safe zip import (zip-slip, zip bombs, entry limits, `__MACOSX` and `.git` skipped, single top folder stripped)
- File tree: new file or folder, upload or drag from the desktop, rename, move by dragging, delete, overwrite prompt
- Download sources as zip and the PDF; binary files open in a new tab
- Paper settings (name, channel, engine, main file, shell escape, auto-compile, preamble cache, preview, memoize, timeout, spell language, default role for channel members, archive), read-only for those who cannot change them
- Archive and trash (soft delete, 7 days to restore)

**Invites, members and permissions**
- Roles: site (admin / member / guest), channel (admin / member), paper (owner / editor / commenter / viewer), one `can()` function shared by server and client
- Site, channel and paper invite links with role, expiry, use limit and note; shown once, stored as a hash; safe regeneration
- Invite page: sign up on the spot (name, username, password, color) or accept with one click; clear messages for expired or used links
- Guests (outside collaborators who register through a paper or channel invite) see only that paper or that channel
- Share dialog: add members, invite links, change roles, transfer ownership, default role for channel members
- Join and leave public channels; channel admins manage members; the last admin cannot leave
- Messages, events, presence and search trimmed to what each reader may see

**Accounts and preferences**
- Invite-only registration; the first admin comes from a bootstrap link or `labtex admin:create`; 30-day sliding sessions
- Profile, email (used as the git author), color, password change (signs out other devices), device list with real IPs and remote sign-out
- Preferences: theme (system / light / dark), motion, editor font size and line height, keymap, spell check, light editor in dark mode, insertion tint, auto-compile trigger, Enter to send
- Personal dictionary stored on the server

**Admin and operations**
- Runtime settings in four groups (compile, quotas, history and events, site), applied without a restart (compile settings from the next compile); project, collaborator, file and project-size quotas default to unlimited, upload size, zip import and rate limits have defaults
- Member management: promote, upgrade guests, disable (revokes sessions and collaboration connections), reset password with a one-time temporary password
- Compile queue: worker status, slot usage, engine / sandbox / limiter, running and queued jobs, kill; refreshed every 2 s
- Network quality per member over 1 h / 24 h / 7 d (RTT p50 / p95, PDF download rate)
- Audit log
- `labtex` CLI: `doctor`, `verify`, `backup`, `backup:prune`, `restore`, `admin:create`, `user:create`, `--json`
- `/healthz` turns 503 on database failure, low disk or failed writes; unsaved edits are kept in memory and retried every 15 s

**Offline and weak networks**
- Local-first files in IndexedDB: shown from the local copy, then only differences are exchanged; edits survive closing the tab offline
- Offline banner with the number of files that have unsynced changes
- Message outbox in IndexedDB with backoff and idempotent client nonces
- Reconnect only after a probe fails; SSE with `Last-Event-ID` replay
- Keepalives (SSE ≤ 25 s, WebSocket idle 20 s) that survive tunnels and CDNs
- 3-bar connection indicator with the measured latency
- Persisted query cache and a Service Worker app shell; deploys download only changed chunks and show "新版本可用 · 刷新" (new version available, refresh)
- Hover prefetch of a paper's data and code after 150 ms

**Performance engineering**
- Brotli size budgets in CI: entry JS ≤ 120 KB, entry CSS ≤ 70 KB, editor ≤ 300 KB, PDF ≤ 180 KB (and no CodeMirror in the PDF chunk)
- Lazy routes; channels never load the editor or pdf.js; KaTeX and dictionaries on demand
- System CJK fonts first, Noto Sans SC only as a late fallback
- Precompressed assets (br / zstd), immutable `/assets/*`, `no-cache` for `sw.js` and `index.html`
- HTTP/2 + HTTP/3, BBR + fq, permessage-deflate
- Latency regression tests in e2e (keystroke → frame, A → B)

**Security and sandbox**
- bubblewrap per job: no network, `--unshare-all`, nested user namespaces refused, read-only `/usr`, size-limited `/tmp`, clean environment, no new privileges
- cgroup v2 limits on memory, CPU and processes (falls back to systemd-run or rlimit), whole-group kill on timeout, OOM reports peak memory
- Shell escape off by default; restricted per paper; full shell escape needs the admin and the owner; project `latexmkrc` behind an admin switch
- No symlink following (`openat2` with `RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS`); outputs that are symlinks are never collected
- The worker runs as its own user and cannot see the database or git repositories
- 8 self-checks before the worker starts; never falls back to running unsandboxed
- scrypt passwords, login and invite rate limits, real client IPs behind proxies, Secure / HttpOnly / SameSite cookies
- No raw HTML in Markdown, KaTeX with `trust: false`, escaped search snippets, no link previews (no SSRF), no public source maps
- Path validation (no `..`, absolute paths, `.git` segments or reserved names) and a configurable body limit

**Interface**
- Light and dark themes (CSS `light-dark()`), follow the system or force one; the editor can stay light
- One color per person (8 colors, WCAG AA contrast in both themes) for cursor, name, avatar and outline badge
- Responsive layout with 5 breakpoints; on phones, channels work fully and papers are read-only (PDF + discussion)
- Accessibility: F6 regions, skip links, focus rings, reduced motion, only final compile results announced
- Overleaf's shortcuts (Mod+Enter / Mod+S compile, Shift+Mod+Enter preview, Mod+J comments), `?` cheat sheet

**Deployment and development**
- Two systemd services + Caddy; nftables, sysctl, units and Caddyfile in `deploy/`
- Online incremental backups (`VACUUM INTO`, hard-linked blobs, git bundles), daily timer with 7 daily + 4 weekly kept, off-site options, restore drills
- Migration between hosts, tunnels for machines without a public IP, Ubuntu AppArmor profile, Docker files (unverified)
- `npm run dev` for the whole stack; a fake compile engine so frontend work needs no TeX or Rust
- `npm run ci`: typecheck, Vitest, cargo test, builds, bundle budgets, e2e with the fake and the Rust worker
- Playwright e2e runnable against fake, worker, tectonic and TeX Live runners; golden files pin the worker's command lines
- Tests compare the contract blocks in `docs/ARCHITECTURE.md` and `docs/DESIGN.md` with the code

</details>

### More screenshots

<table>
<tr>
<td width="50%"><img alt="Select a sentence, send it to the channel with a remark, then jump from the anchor card back to the source" src=".github/assets/quote-roundtrip.gif" width="100%"><br/><sub>Send a selection to the channel, then jump back from the anchor card</sub></td>
<td width="50%"><img alt="Double-click in the PDF jumps to the source line, and the forward-sync button flashes the position in the PDF" src=".github/assets/synctex.gif" width="100%"><br/><sub>SyncTeX in both directions</sub></td>
</tr>
<tr>
<td><img alt="Dark theme with the follow banner: following a co-author across files and scrolling" src=".github/assets/follow-mode-dark.png" width="100%"><br/><sub>Dark theme and follow mode</sub></td>
<td><img alt="The ⌘K quick switcher listing topics, papers and people" src=".github/assets/quick-switcher-light.png" width="100%"><br/><sub>⌘K quick switcher</sub></td>
</tr>
<tr>
<td><img alt="The compile menu and the shared includeonly preview range" src=".github/assets/compile-menu-includeonly-light.png" width="100%"><br/><sub>Compile menu and the shared <code>\includeonly</code> preview range</sub></td>
<td><img alt="The invite page where a new member registers and joins a paper" src=".github/assets/invite-register-light.png" width="100%"><br/><sub>Invite page: register and join</sub></td>
</tr>
<tr>
<td><img alt="Admin compile queue: worker status, sandbox and limiter, running and queued jobs with Kill buttons" src=".github/assets/admin-compile-queue-light.png" width="100%"><br/><sub>Admin: live compile queue</sub></td>
<td><img alt="Admin quotas: project, collaborator, file and project-size limits default to unlimited" src=".github/assets/admin-settings-limits-light.png" width="100%"><br/><sub>Admin: quotas (project, collaborator, file and size quotas unlimited by default)</sub></td>
</tr>
<tr>
<td><img alt="Admin network page: round-trip time and PDF download rate per member" src=".github/assets/admin-net-rtt-light.png" width="100%"><br/><sub>Admin: network quality per member</sub></td>
<td><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/mobile-dark.png"><img alt="Phone layout: topic list, a paper topic, and the read-only PDF view" src=".github/assets/mobile-light.png" width="100%"></picture><br/><sub>On a phone: channels, a paper topic, the PDF</sub></td>
</tr>
</table>

## labtex vs Overleaf

|  | labtex | Overleaf Community Edition (self-hosted) | overleaf.com free plan |
|---|---|---|---|
| Real-time collaborative LaTeX | ✅ | ✅ | ✅ |
| See where others are editing | ✅ cursors, file-tree and outline avatars, follow mode, LIVE list | ✅ cursors, online avatars | ✅ cursors, online avatars |
| Comments | ✅ anchored, detach/re-anchor, convert to channel messages | ❌ ([Server Pro only](https://docs.overleaf.com/on-premises/welcome/server-pro-vs.-community-edition)) | ✅ |
| Track changes | ❌ not in v1 | ❌ Server Pro only | 💲 paid plans |
| Compile time limit | set by the admin (default 60 s preview / 180 s full) | set by the admin | [10 s](https://www.overleaf.com/blog/changes-to-free-compile-timeout) |
| Sandboxed compiles | ✅ bubblewrap + cgroups, no network | ❌ CE is [only for trusted users](https://docs.overleaf.com/on-premises/welcome/server-pro-vs.-community-edition) | ✅ |
| Group channels and topics | ✅ | ❌ (per-project chat) | ❌ (per-project chat) |
| Offline editing that survives a tab close | ✅ | ❌ | ❌ |
| History, labels, version download | ✅ git-backed | ✅ | ✅ (limited on free) |
| Git / GitHub sync | ❌ read-only `git clone` planned (each paper is already a git repo) | ❌ Server Pro only | 💲 paid plans |
| Visual (rich-text) editor | ❌ on purpose | ✅ | ✅ |
| Templates gallery | ❌ (3 built-in templates and zip import) | ❌ | ✅ |
| SSO / LDAP | ❌ | ❌ Server Pro only | — |
| UI languages | Chinese only | many | many |
| Deployment | 2 systemd services + Caddy, SQLite | Docker, MongoDB, Redis | — |

## Try it locally

You need Linux, Node ≥ 24 and npm. Rust is optional; it is only needed to run the real compile worker.

```bash
git clone <repository URL> labtex && cd labtex
npm ci
npm run dev        # core + Vite on http://localhost:5173
```

`labtex.dev.json` uses the **fake compile engine**, which simulates compiles, so no TeX installation is needed. On the first start with an empty database, core prints a one-time admin invite link in the terminal; open it to create the first account. To compile real PDFs locally you also need Rust and bubblewrap ≥ 0.11. Set `worker.runner` to `"http"` in `labtex.dev.json`; then, in `worker.dev.json`, either keep `"engine": "tectonic"` and run `npm run warm:tectonic` once, or set `"engine": "texlive"` and point `texlive.root` and `texlive.bin` at your TeX Live.

## Deploy

The supported production setup is a **Debian 12/13 server** running two systemd services (`labtex-core` in Node and `labtex-worker` in Rust) behind **Caddy** for automatic HTTPS, HTTP/2 and HTTP/3, with **TeX Live 2026**. A 2 vCPU / 4 GB VPS runs a small group: on ours, the preview of a 10-page paper appears in about 2 s, and the full build with bibliography follows in the background in about 16 s. Use 4–8 vCPU and 8–16 GB for 10–30 people.

**→ [Deployment guide (English)](deploy/README.md)** covers firewall, TeX Live, build, services, HTTPS, the first admin and backups.<br/>
**→ [完整部署手册 (Chinese)](deploy/RUNBOOK.md)** adds choosing a VPS for users in mainland China, off-site backups, restore drills, migration, tunnels and troubleshooting.

> [!IMPORTANT]
> The compile sandbox needs unprivileged user namespaces and bubblewrap ≥ 0.11. Debian 13 works out of the box. On Ubuntu 24.04 the packaged bwrap is too old and AppArmor blocks user namespaces: build bwrap from source and install the bundled profile ([RUNBOOK §2.16](deploy/RUNBOOK.md#216-只能用-ubuntu-2404-时放行-bwrap)). The Docker files in `deploy/` are **not verified** in production yet.

## Architecture

```mermaid
flowchart LR
    subgraph Browser
      W["React 19 · CodeMirror 6 · Yjs<br/>y-indexeddb · pdf.js · Service Worker"]
    end
    W -- "HTTPS (HTTP/2, HTTP/3)" --> C[Caddy]
    C --> Core["core · Node 24<br/>Hono REST · SSE events<br/>Hocuspocus (Yjs WebSocket)<br/>scheduler · git history"]
    Core --- DB[("SQLite (WAL, FTS5)<br/>blobs · git repos")]
    Core -- "HTTP + Bearer" --> Worker["worker · Rust<br/>bubblewrap sandbox · cgroup v2<br/>latexmk / TeX Live · format cache · memoize"]
```

- **core** (`packages/server`) runs TypeScript directly on Node 24, with no build step and only 8 third-party runtime dependencies. It serves the REST API, an SSE event stream, and the Yjs collaboration WebSocket. It owns the SQLite database (`node:sqlite`), content-addressed blobs and one git repository per paper, schedules compiles, and parses SyncTeX in TypeScript, so source ↔ PDF jumps work even while the worker is down.
- **worker** (`crates/labtex-worker`) is a small Rust service (tokio + axum) that runs latexmk inside bubblewrap. It keeps warm per-paper directories, manages the preamble format cache, and extracts memoize externs. It can see blobs (read-only) and build outputs, nothing else.
- **web** (`packages/web`) is a React 19 single-page app: CodeMirror 6 with y-codemirror.next, pdf.js, TanStack Query, and a hand-written Service Worker.
- **shared** (`packages/shared`) holds the zod schemas, the permission function, the event types, and the ported Overleaf log parser, all used by both core and web.

The detailed specifications are [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`docs/DESIGN.md`](docs/DESIGN.md), both in Chinese. Code comments cite their sections as `ARCH §x.y`, and tests check that the frozen contract blocks in those documents match the code. Some comments and spec passages also cite work-package notes (`docs/wp/…`), research notes (`latency-verify.md`, G1–G18) or the contract-change log; those development records are not published, and their conclusions are folded into the two specs.

| Path | Contents |
|---|---|
| `packages/server` | core: API, collaboration, compile scheduler, history, CLI (`labtex doctor/backup/restore`) |
| `packages/web` | the web app |
| `packages/shared` | schemas, permissions, events, LaTeX log parsing |
| `crates/labtex-worker` | the compile worker |
| `deploy/` | systemd units, Caddyfile, nftables, sysctl, TeX Live profile, backup timer, guides |
| `e2e/` | Playwright end-to-end tests |
| `fixtures/` | TeX and protocol fixtures shared by tests |

## Numbers

Measured, not estimated. The sources are the test suites and the [production checklist](crates/labtex-worker/PRODUCTION-CHECKLIST.md).

| What | Result |
|---|---|
| Keystroke to next frame, p95 (3,000-line document, 3 remote typists) | 16–24 ms (budget 32 ms) |
| A types → B sees it, p95 (local loopback) | 6.7–8.3 ms (budget 50 ms) |
| Real 10-page paper (pdflatex) on a 2 vCPU VPS: preamble dump / preview / full build | 1.6 s / 2.1 s / 16.5 s |
| Initial collaboration sync with permessage-deflate | about 2.2× smaller |
| Brotli bundle sizes (CI budget) | entry JS 119 KB (≤ 120), editor 209 KB (≤ 300), PDF viewer 180 KB (≤ 180) |
| Test suites | ~3,000 Vitest tests, ~180 Rust tests, 77 Playwright end-to-end tests, plus TeX Live integration tests run on the production host |

## FAQ

**Why not just run Overleaf Community Edition?**<br/>
CE has no comments, no track changes and no sandboxed compiles. Its own documentation says it is only suitable when all users are trusted. It also has no group-level discussion. labtex trades Overleaf's breadth (visual editor, templates, languages) for channels, presence, a sandbox and compile speed.

**Does it support Typst?**<br/>
No. labtex is LaTeX-first. tectonic is supported as an alternative engine, but TeX Live with latexmk is the main path.

**What server do I need?**<br/>
See [Requirements](deploy/README.md#requirements). Compile slots are sized automatically from cores and memory.

**Our members are in mainland China and the server is not. Will it be usable?**<br/>
Yes, if the route is good. Evening packet loss matters more than bandwidth. [RUNBOOK §1](deploy/RUNBOOK.md) explains how to test routes for three nights before you commit to a VPS. The protocol is built to tolerate loss: HTTP/3, BBR, local-first editing and an outbox.

**Can I use it from a phone?**<br/>
Channels work fully on a phone. Papers are read-only there: the PDF and the discussion, no source editing.

**Where is my data, and how do I move it?**<br/>
Everything lives in `/var/lib/labtex`: one SQLite file, content-addressed blobs, and a git repository per paper. `labtex backup` and `labtex restore` move it between hosts.

## Roadmap

- [x] Channels, topics, LIVE presence, anchor cards
- [x] Collaborative editor with outline, comments, history
- [x] Shared compile cache, preamble format cache, memoize TikZ cache, sandbox
- [x] Offline editing, outbox, Service Worker
- [x] Production deployment, backups, ops CLI
- [ ] Read-only `git clone` for each paper (the repositories already exist)
- [ ] Project-wide `\ref`/`\cite` index (completion currently uses the files open in your tabs)
- [ ] Comments, outline and source view on phones
- [ ] A second compile machine (the worker is already a separate service; remote workers need blob fetch and artifact upload added to its protocol)

Not in v1 and not designed yet: track changes. Not planned: a visual (rich-text) editor, a template gallery, a symbol palette, and per-project chat (channels replace it).

## Development

```bash
npm run dev            # worker (if configured) + core (node --watch) + Vite
npm test               # Vitest: shared, server, web
npm run test:worker    # cargo test for the Rust worker
npm run e2e            # Playwright
npm run ci             # typecheck, tests, builds, bundle budgets, e2e with two runners
```

Real TeX Live tests are `#[ignore]`d and run where TeX Live is installed: `cargo test -p labtex-worker -- --ignored texlive`.

## Acknowledgements

labtex stands on [Overleaf](https://github.com/overleaf/overleaf), whose grammars, log parser, outline and comment-positioning code were ported (see [NOTICE](NOTICE.md)). It also builds on [Yjs](https://github.com/yjs/yjs), [Hocuspocus](https://github.com/ueberdosis/hocuspocus), [CodeMirror](https://codemirror.net/), [pdf.js](https://github.com/mozilla/pdf.js), [TeX Live](https://tug.org/texlive/) and latexmk, [bubblewrap](https://github.com/containers/bubblewrap), [Hono](https://hono.dev/) and [Caddy](https://caddyserver.com/). The channel layout borrows ideas from Twitch, Telegram and Zulip.

## License

[AGPL-3.0](LICENSE). labtex's own code is AGPL-3.0-or-later; the files ported from Overleaf stay under AGPL-3.0 (version 3, as Overleaf releases them), so the project as a whole is distributed under AGPL-3.0. If you modify labtex and let people use it over a network, you must offer those users your modified source. See [NOTICE](NOTICE.md) for third-party code.
