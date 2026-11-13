<div align="center">

# labtex

**课题组自己的论文工作台。**<br/>
讨论、协同写作、编译放在一个地方，跑在你自己的服务器上。开源，免费。

**简体中文** · [English](README.en.md)

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
![Self-hosted](https://img.shields.io/badge/self--hosted-Debian%2012%2F13-a81d33?logo=debian&logoColor=white)
![TeX Live 2026](https://img.shields.io/badge/TeX%20Live-2026-008080)

</div>

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-workspace-dark.png">
  <img alt="labtex 论文工作区：文件树和大纲上有合作者头像，编辑器里两个人同时在写，右边是编译好的 PDF 和这篇论文的讨论" src=".github/assets/hero-workspace-light.png">
</picture>
</p>

截稿前一周，五个人改同一篇论文：微信群里消息刷屏，没人知道谁在改哪一节，免费版编译十秒就超时，本地还躺着一个 `final_v3_真的最终版.tex`。

labtex 把这些收进一个地方：

### 💬 讨论就在论文旁边
频道和话题代替微信群，每篇论文自动有自己的话题。选中一段正文发到频道，大家对着原文讨论，点卡片跳回那一行。

### 👀 看得见谁在改哪一节
实时光标、大纲上的头像、像直播间一样的 LIVE 列表（"§3.2 · 张三"），点一下就跟随对方。多人同时改自动合并，不用锁，不会互相覆盖。

### ⚡ 一个人编译，所有人看到
服务器上编译，2 秒左右出预览，完整版在后台接着编完。同样的内容只编一次，结果推给所有打开这篇论文的人。没有会员，超时时间你自己定。

### 🤖 你的 Claude Code 也能一起写
Claude Code、Codex 通过 MCP 直接读写论文、编译、看报错、回批注，合作者在编辑器里实时看到它改的字；历史里标着哪些改动来自 AI。喜欢本地编辑器的人，`git clone` 下来写，`git push` 回去，和网页上同时在写的人自动合并。

<p align="center">
<img alt="两个窗口里同一篇论文：一个人在 §3.2 打字，另一个人实时看到光标、名签和新插入的文字" src=".github/assets/coedit-live.gif" width="80%">
</p>

断网继续写、关掉标签页也不丢字；沙箱编译、自动 git 历史、批注、邀请组外合作者、管理后台都有。完整清单在[下面](#完整功能清单)。

## 先在本机看看

需要 Linux、Node ≥ 24 和 npm：

```bash
git clone https://github.com/zhangkaiyuan007/labtex && cd labtex
npm ci
npm run dev        # 打开 http://localhost:5173
```

第一次启动时，终端会打印一个管理员邀请链接，打开它注册第一个账号。本机默认用模拟编译，不需要装 TeX。

## 部署到服务器

一台 Debian 12/13 服务器，两个 systemd 服务加 Caddy（自动 HTTPS），数据是一个 SQLite 文件加每篇论文一个 git 仓库。2 核 4 GB 够一个小组用；10–30 人建议 4–8 核、8–16 GB。

→ [完整部署手册](deploy/RUNBOOK.md)：选线路（成员在大陆、服务器在境外时）、备份和恢复演练、迁移、常见故障。· [English deployment guide](deploy/README.md)

## 接上 Claude Code / Codex

在 **个人设置 → 访问令牌** 新建一个令牌，勾上 MCP，对话框里会给出可以直接复制的命令：

```bash
claude mcp add --transport http -s user labtex https://你的域名/mcp --header "Authorization: Bearer <令牌>"
```

然后对 Claude Code 说"把 3.2 节压到半页，编译一下"就行。它只有你自己的权限：你只能看的论文，它也改不了。

---

<details id="完整功能清单">
<summary><b>完整功能清单</b></summary>

**频道与消息**
- 频道 → 话题两层（公开或私有频道；固定的"一般"话题、论文话题、讨论话题）；论文换频道时话题和消息跟着走
- "全部消息"时间线，吸顶的话题头上有话题色、正在编辑的人、最近一次编译状态
- 选中正文发到频道：锚点卡（文件、行号、§节号、3 行源码），点"跳转"回原处；原文改过会标出来并链接到引用时的版本
- Markdown，公式按需加载 KaTeX，arXiv 编号和 DOI 自动成链接
- 回复、表情回应、编辑、删除、置顶、@；附件（截图在浏览器里先压成 WebP）
- 中文全文检索、未读计数、桌面通知、⌘K 快速切换

**协同编辑**
- Yjs CRDT + CodeMirror 6；每个已确认的修改先写进 SQLite，服务端被 `kill -9` 也不丢
- 远程光标和名签、文件树和大纲上的头像、跟随模式（`?follow=` 链接）、别人最近插入的文字淡色底
- "正在编辑"按最后一次输入算，和"在线"分开
- 编辑器：从 Overleaf 移植的 LaTeX/BibTeX 语法、补全（命令、环境、`\ref`、`\cite`、`\input` 路径）、全文编号的大纲、拼写检查、中英文分开的字数统计、全项目搜索、Overleaf 快捷键和 Emacs 键位

**编译**
- 按全部输入文件的哈希缓存，同样的内容不重编，结果推给所有人
- 先出单遍预览，latexmk 完整编译在后台接着跑，换上新 PDF 时阅读位置不跳
- 每篇论文常驻工作目录、导言区格式缓存、memoize 缓存 TikZ、共享的 `\includeonly` 预览范围
- 每篇论文最多一个在跑一个排队，跨论文公平调度，手动编译优先
- bubblewrap 沙箱：断网、只读 `/usr`、cgroup 限内存/CPU/进程数，默认关 shell-escape；worker 是单独的用户，看不到数据库
- Overleaf 的日志解析器，34 条中文提示，错误标在行号上，SyncTeX 双向跳转

**批注、历史**
- 锚定在文字上的批注，回复、@、解决；原文被删变成游离批注，可以重新挂上；批注和频道消息可以互转
- 只读批注者角色
- 每篇论文一个 git 仓库，空闲 60 秒或连续编辑 10 分钟自动存一个版本，合作者记为 `Co-authored-by`
- 任意两个版本对比、只恢复部分文件、版本标签、下载任意版本的 zip

**Git 与 AI**
- 个人访问令牌（Git 拉取 / Git 推送 / MCP），只显示一次，随时吊销
- `git clone` / `pull` / `push`：pull 拿到网页上此刻的内容；push 和网页上同时在写的内容按行合并，冲突就整个拒绝并说明是哪些文件
- MCP：16 个工具（读、搜、改、建、删、改名、编译、看日志、PDF 链接、批注、论文讨论）；有人正在改的那几行不碰；AI 写的回复和消息会注明

**弱网与离线**
- 每个文件在 IndexedDB 里有本地副本，断网关标签页不丢，重连后合并
- 消息先进发件箱，带幂等的 nonce 重试
- SSE 断点续传、穿得过 Cloudflare 隧道的保活、Service Worker 外壳、按需加载

**邀请、权限、管理**
- 只能邀请加入：站点、频道、论文三种邀请链接，带角色、有效期、次数上限
- 组外合作者注册成访客，只看得到被邀请的那篇论文或那个频道
- 管理页：在线生效的设置、成员管理、实时编译队列、每人的网络质量、审计日志
- 运维 CLI：`labtex doctor`、`backup`、`restore`、`verify`

</details>

<details>
<summary><b>和 Overleaf 比</b></summary>

|  | labtex | Overleaf 社区版（自建） | overleaf.com 免费版 |
|---|---|---|---|
| 多人实时协同 | ✅ 光标、文件树和大纲头像、跟随、LIVE 列表 | ✅ 光标、在线头像 | ✅ |
| 批注 | ✅ | ❌（[仅 Server Pro](https://docs.overleaf.com/on-premises/welcome/server-pro-vs.-community-edition)） | ✅ |
| 修订模式 | ❌ | ❌ 仅 Server Pro | 💲 付费档 |
| 编译时长 | 管理员设 | 管理员设 | [10 s](https://www.overleaf.com/blog/changes-to-free-compile-timeout) |
| 沙箱编译 | ✅ | ❌ 官方说[只适合互相信任的用户](https://docs.overleaf.com/on-premises/welcome/server-pro-vs.-community-edition) | ✅ |
| 组内频道与话题 | ✅ | ❌ | ❌ |
| 断网编辑 | ✅ | ❌ | ❌ |
| Git clone / push | ✅ | ❌ 仅 Server Pro | 💲 付费档 |
| 让 Claude Code、Codex 直接改论文（MCP） | ✅ | ❌ | — |
| 可视化编辑器 | ❌ 有意不做 | ✅ | ✅ |
| 界面语言 | 只有中文 | 多语言 | 多语言 |
| 部署 | 2 个 systemd 服务 + Caddy，SQLite | Docker、MongoDB、Redis | — |

如果你要的是"Overleaf 原样 + 全部 Pro 功能"（修订模式、SSO、多语言），可以看看 [ayakaleaf-pro](https://github.com/ayaka-notes/ayakaleaf-pro)。labtex 走的是另一条路：为一个课题组的协作重新设计，舍掉了 Overleaf 的一部分广度。

</details>

<details>
<summary><b>架构与实测数字</b></summary>

```mermaid
flowchart LR
    W["浏览器<br/>React 19 · CodeMirror 6 · Yjs · pdf.js"] -- "HTTPS" --> C[Caddy]
    C --> Core["core · Node 24<br/>REST · SSE · Yjs WebSocket<br/>调度器 · git 历史 · MCP"]
    Core --- DB[("SQLite · blobs · git 仓库")]
    Core -- "HTTP" --> Worker["worker · Rust<br/>bubblewrap 沙箱 · latexmk / TeX Live"]
```

| 项目 | 结果 |
|---|---|
| 按键到下一帧 p95（3000 行，3 个人同时打字） | 16–24 ms |
| A 打字到 B 看见 p95（本机回环） | 6.7–8.3 ms |
| 2 核 VPS，一篇 10 页论文：预览 / 完整编译 | 2.1 s / 16.5 s |
| 测试 | 约 3000 个 Vitest、180 个 Rust、77 个 Playwright 端到端 |

规格在 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 和 [`docs/DESIGN.md`](docs/DESIGN.md)（中文）。

</details>

<details>
<summary><b>常见问题</b></summary>

**支持 Typst 吗？** 不支持，以 LaTeX 为主。

**手机上能用吗？** 频道完全可用；论文在手机上只读（PDF 和讨论）。

**组员在大陆、服务器在境外？** 线路好就行，晚高峰丢包比带宽更关键，[部署手册第 1 章](deploy/RUNBOOK.md#1-选线验收先测三个晚上再决定续费)讲了怎么连测三晚再买。

**数据在哪？** `/var/lib/labtex`：一个 SQLite 文件、按内容寻址的 blob、每篇论文一个 git 仓库。`labtex backup` / `restore` 搬家。

**开发** `npm run dev` · `npm test` · `npm run e2e` · `npm run ci`（类型检查、测试、构建、体积预算、端到端）。

</details>

## 致谢与许可

labtex 移植了 [Overleaf](https://github.com/overleaf/overleaf) 的语法、日志解析器、大纲和批注定位代码（见 [NOTICE](NOTICE.md)），并用到了 Yjs、Hocuspocus、CodeMirror、pdf.js、TeX Live、bubblewrap、Hono 和 Caddy。频道界面参考了 Twitch、Telegram 和 Zulip。

[AGPL-3.0](LICENSE)：修改后通过网络提供给别人用，就要向他们提供修改后的源码。
