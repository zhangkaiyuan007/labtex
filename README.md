# labtex

自己部署的 LaTeX 协同写作平台，给课题组用。用法和 Overleaf 差不多，另外加了组内讨论频道、在线状态，并且能让 Claude Code / Codex 直接改论文。

[English](README.en.md) · [![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-workspace-dark.png">
  <img alt="论文工作区：左边文件树和大纲，中间编辑器，右边 PDF 和讨论" src=".github/assets/hero-workspace-light.png">
</picture>

## 主要特点

- **讨论和论文在一起**：组里有频道，每篇论文自动有一个讨论话题，不用再开微信群。正文里选中一段可以发到频道，点消息能跳回原文那一行。
- **能看到别人在改哪里**：编辑器里显示别人的光标；文件树和大纲上显示谁在哪个文件、哪一节；可以跟随某个人。多人同时改会自动合并。
- **编译快，不限时**：在服务器上编译，10 页的论文约 2 秒出预览，完整编译在后台进行。内容没变就不重新编译，结果所有人共用。超时时间由管理员设置。
- **AI 可以直接改论文**：Claude Code、Codex 通过 MCP 读写论文、编译、看报错、回复批注，改动实时显示在合作者的编辑器里。AI 只有你本人的权限。
- **支持 git**：可以 `git clone` 到本地写，`git push` 回来，和网页上同时进行的修改自动合并。
- **断网不丢内容**：断网后可以继续写，关掉页面也不丢，联网后自动合并。

另外还有：批注、自动保存的版本历史、沙箱编译、邀请组外合作者、管理后台。

## 本机试用

需要 Linux、Node 24 及以上：

```bash
git clone https://github.com/zhangkaiyuan007/labtex && cd labtex
npm ci
npm run dev
```

打开 http://localhost:5173 。第一次启动时终端会打印一个管理员邀请链接，用它注册第一个账号。本机默认是模拟编译，不需要装 TeX。

## 部署

需要一台 Debian 12/13 服务器。运行两个 systemd 服务，前面用 Caddy 做 HTTPS，数据存在 SQLite 和每篇论文一个 git 仓库里。小组用 2 核 4 GB 就够，10–30 人建议 4–8 核、8–16 GB。

步骤见 [部署手册](deploy/RUNBOOK.md)（[English](deploy/README.md)）。

## 接入 Claude Code / Codex

在 **个人设置 → 访问令牌** 新建令牌，勾选 MCP，页面上会给出要运行的命令。Claude Code 是：

```bash
claude mcp add --transport http -s user labtex https://你的域名/mcp --header "Authorization: Bearer <令牌>"
```

Codex：

```bash
export LABTEX_TOKEN=<令牌>
codex mcp add labtex --url https://你的域名/mcp --bearer-token-env-var LABTEX_TOKEN
```

## 用 git

论文菜单里的 **Git 克隆与推送** 给出地址，用户名随便填，密码填一个勾了 Git 权限的令牌：

```bash
git clone https://你的域名/git/<论文编号>.git
```

`git pull` 拿到网页上的最新内容，`git push` 直接更新网页上的论文。和网页上改到同一行时推送会被拒绝，先 pull 再推。

<details>
<summary><b>和 Overleaf 的对比</b></summary>

|  | labtex | Overleaf 社区版（自建） | overleaf.com 免费版 |
|---|---|---|---|
| 多人实时协同 | ✅ 光标、文件树和大纲上的在线状态、跟随 | ✅ 光标、在线头像 | ✅ |
| 批注 | ✅ | ❌ [仅 Server Pro](https://docs.overleaf.com/on-premises/welcome/server-pro-vs.-community-edition) | ✅ |
| 修订模式 | ❌ | ❌ 仅 Server Pro | 付费 |
| 编译时长 | 管理员设置 | 管理员设置 | [10 秒](https://www.overleaf.com/blog/changes-to-free-compile-timeout) |
| 沙箱编译 | ✅ | ❌ | ✅ |
| 组内频道 | ✅ | ❌ | ❌ |
| 断网编辑 | ✅ | ❌ | ❌ |
| git clone / push | ✅ | ❌ 仅 Server Pro | 付费 |
| Claude Code / Codex 直接改论文 | ✅ | ❌ | — |
| 可视化编辑器 | ❌ | ✅ | ✅ |
| 界面语言 | 中文 | 多语言 | 多语言 |
| 部署 | 2 个 systemd 服务 + Caddy | Docker、MongoDB、Redis | — |

需要修订模式、SSO 或多语言界面的话，可以用 [ayakaleaf-pro](https://github.com/ayaka-notes/ayakaleaf-pro)（Overleaf 社区版加上 Pro 功能）。

</details>

<details>
<summary><b>完整功能列表</b></summary>

**频道与消息**
- 频道下分话题；每篇论文一个话题，论文换频道时话题一起移动
- 选中正文发到频道，消息里带文件、行号、章节和原文，点"跳转"回到原处；原文改过会提示
- Markdown、KaTeX 公式、回复、表情、置顶、@、附件
- 中文全文搜索、未读数、桌面通知、⌘K 快速切换

**协同编辑**
- 基于 Yjs，多人同时输入自动合并；每次确认的修改先写入数据库
- 别人的光标和名字、文件树和大纲上的在线状态、跟随模式、别人刚插入的文字有底色
- LaTeX / BibTeX 语法高亮、补全（命令、环境、`\ref`、`\cite`、文件路径）、大纲、拼写检查、字数统计（中英文分开）、全项目搜索、Overleaf 快捷键

**编译**
- 按输入内容缓存，同样的内容不重复编译，结果推送给所有人
- 先出预览，再在后台做完整编译（含参考文献）
- 导言区格式缓存、TikZ 缓存、`\includeonly` 预览
- 每篇论文最多一个编译在跑、一个在排队，手动编译优先
- 在 bubblewrap 沙箱里编译：断网、限制内存和 CPU、默认关闭 shell-escape
- 错误标在行号上，有中文提示，SyncTeX 双向跳转

**批注与历史**
- 批注锚定在文字上，可回复、@、解决；被批注的文字删掉后可以重新挂上
- 每篇论文一个 git 仓库，停止编辑 60 秒或连续编辑 10 分钟自动保存一个版本
- 任意两个版本对比、恢复部分文件、版本标签、下载任意版本
- AI 改过的版本有标记

**Git 与 AI**
- 个人访问令牌：Git 拉取、Git 推送、MCP 三种权限，可随时吊销
- git push 和网页上的修改按行合并，冲突时拒绝并列出文件
- MCP 工具：读、搜索、修改、新建、删除、改名、编译、看日志、下载 PDF、批注、论文讨论；别人正在输入的那几行不会被改

**网络**
- 每个文件在浏览器里有本地副本，断网可写，关掉页面不丢
- 消息先存本地，联网后自动重发
- 断线重连后补发错过的事件

**权限与管理**
- 只能通过邀请链接加入；邀请分站点、频道、论文三种，可设角色、有效期、次数
- 组外合作者只能看到被邀请的那篇论文或那个频道
- 管理后台：设置、成员、编译队列、各成员网络情况、审计日志
- 命令行工具：`labtex doctor`、`backup`、`restore`、`verify`

</details>

<details>
<summary><b>架构</b></summary>

- **core**（Node 24，`packages/server`）：REST API、事件推送、Yjs 协同、编译调度、git 历史、MCP
- **worker**（Rust，`crates/labtex-worker`）：在 bubblewrap 沙箱里跑 latexmk / TeX Live
- **web**（React 19，`packages/web`）：CodeMirror 6、pdf.js
- 数据：SQLite、按内容存储的文件、每篇论文一个 git 仓库

详细设计见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 和 [`docs/DESIGN.md`](docs/DESIGN.md)。

开发命令：`npm run dev`、`npm test`、`npm run e2e`、`npm run ci`。

</details>

## 许可

[AGPL-3.0](LICENSE)。部分代码移植自 [Overleaf](https://github.com/overleaf/overleaf)，见 [NOTICE](NOTICE.md)。
