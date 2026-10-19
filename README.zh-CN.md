<div align="center">

# labtex

**给课题组自建的 Overleaf。**<br/>
频道讨论 + 多人实时协同 LaTeX + 沙箱里的快速编译，全部跑在你自己的服务器上。

**简体中文** · [English](README.md)

[功能](#功能) · [与 Overleaf 对比](#与-overleaf-对比) · [部署](deploy/RUNBOOK.md) · [架构](#架构) · [常见问题](#常见问题)

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
![Node 24](https://img.shields.io/badge/node-24-339933?logo=nodedotjs&logoColor=white)
![Rust](https://img.shields.io/badge/worker-Rust-b7410e?logo=rust&logoColor=white)
![TeX Live 2026](https://img.shields.io/badge/TeX%20Live-2026-008080)
![Self-hosted](https://img.shields.io/badge/self--hosted-Debian%2012%2F13-a81d33?logo=debian&logoColor=white)

</div>

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-workspace-dark.png">
  <img alt="labtex 论文工作区：带合作者头像的文件树和大纲、有两个远程光标的 LaTeX 编辑器、编译出的 PDF，以及这篇论文的讨论话题" src=".github/assets/hero-workspace-light.png">
</picture>
<br/>
<sub>论文工作区：大纲和文件树上能看出谁在哪；两位合作者分别在 §3.2 和 §4.1 打字；PDF 在服务器上编译；右边是这篇论文在频道里的话题。</sub>
</p>

## 这是什么

labtex 是给 10–30 人规模课题组用的内部平台，把两样通常分开的东西放在了一起：

- **频道**：借鉴 Twitch 和 Telegram，用来代替微信群。每篇论文在频道里自动有一个话题，编辑器里选中的一段可以发到频道，从频道也能一键跳回那一段。
- **协同 LaTeX 工作区**：照着 Overleaf 做。多人同时改同一篇，看得到每个人在哪；论文在你自己的服务器上编译，编译超时由管理员自己定，没有会员档。

它已经在 PAIRS Lab 的生产环境里使用。

**适合**：凭邀请加入、彼此信任的课题组，有一台 Linux 服务器，用 LaTeX 写论文。<br/>
**不适合**：面向公众、匿名注册的服务；以 Typst 为主；现在就离不开修订模式或富文本编辑器的流程。

## 为什么做

来自组里最初提的硬需求：

1. **没有会员、没有编译限制。** 编译超时、项目数、协作者数都由管理员自己配。overleaf.com 免费版[现在超过 10 秒就停止编译](https://www.overleaf.com/blog/changes-to-free-compile-timeout)。
2. **多人同时改同一篇，并且看得到别人在改哪里。**
3. **能邀请组员，也能邀请组外合作者。**
4. **用频道讨论。** 比微信群有条理，还能从频道直接打开论文。
5. **编译要快。** 很多人同时改、同时编同一篇时也不浪费。以 LaTeX 为主，Typst 不是主线。
6. **编辑器像 Overleaf。** 要有大纲和批注，去掉可视化编辑器。

## 功能

### 💬 用频道代替微信群

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/channel-timeline-dark.png">
  <img alt="频道的“全部消息”时间线：带编译状态的论文话题、编译失败卡片、引用正文的锚点卡、KaTeX 公式，以及显示谁在编辑的频道侧栏" src=".github/assets/channel-timeline-light.png">
</picture>

- **频道 → 话题两层**，像 Telegram 论坛群。每篇论文自动有一个话题，论文换频道时话题跟着走。
- **“全部消息”时间线**把各话题的消息按时间交错排列。吸顶的分段头上有话题色、正在编辑的人和最近一次编译状态。
- **选中正文发到频道。** 消息带一张锚点卡（文件、行号、§节号、3 行源码），点“跳转”回到原处。原文改过时，卡片会标出来，并链接到引用时的版本。
- **Twitch 式 LIVE 列表**显示哪几篇论文正在被谁编辑、改到哪一节（“§3.2 · 张三”），点一下就进入工作区并跟随那个人。
- 消息支持：
  - Markdown，公式用到时才加载 KaTeX；
  - 回复、表情回应、置顶、@；
  - 附件，截图在浏览器里先压成 WebP；
  - 中文全文检索、未读计数、桌面通知。

### 👥 实时协同：看得到每个人在哪

<img alt="同一篇论文的两个窗口：一位合作者在 §3.2 打字，另一位实时看到光标、名签和淡色底，大纲上也有在场头像" src=".github/assets/coedit-live.gif">

- **Yjs CRDT + CodeMirror 6。** 多人同时输入自动合并，不用锁。每个已确认的修改先追加进 SQLite 再合并，服务端被 `kill -9` 也不丢已确认的字。
- **三处显示在场：**
  - 编辑器里有远程光标和名签；
  - 文件树上有头像，看得出谁在哪个文件；
  - 大纲上有头像，看得出谁在哪一节。
- **跟随模式**：跟着对方切文件、滚动。用 `?follow=` 链接打开，进来就在跟随。
- **别人最近插入的文字带淡色底**，10 分钟内逐渐变淡，离开一会儿回来也知道改了什么。
- **区分“正在编辑”和“在线”**：看最后一次输入，而不是开着标签页。

### ✍️ 像 Overleaf 的编辑器

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/outline-presence-dark.png">
  <img alt="带在场头像的文件树和大纲、带名签的远程光标，以及 gutter 上的错误标记" src=".github/assets/outline-presence-light.png">
</picture>

- LaTeX 和 BibTeX 的高亮、折叠、括号补全，语法移植自 Overleaf。
- **自动补全：**
  - 命令、环境、宏包、文档类；
  - `\ref` 补标签，`\cite` 补文献键，`\input` 补路径；
  - Overleaf 的“常用一百个”片段表。
- **大纲按整篇论文连续编号。** 沿 `\input`/`\include` 树往下数，`\appendix` 也算在内；双击还会在 PDF 里定位。
- 还有：工具栏和菜单栏；在 Web Worker 里跑的拼写检查和个人词典；中英文分开统计的字数统计；全项目搜索。
- 快捷键沿用 Overleaf，也可以切换成 Emacs 键位。⌘K 快速切换频道、话题、论文、人和文件。

### ⚡ 编译：快、共享、在沙箱里

<img alt="编译出错：日志面板里有中文提示和原始日志，编辑器 gutter 标出出错的行，文件树上显示错误数" src=".github/assets/compile-errors-light.png">

- **编一次，所有人都看到。** 缓存键是全部输入文件、引擎和编译选项的哈希。这篇论文已经编过、构建还留着的内容不再重编，每次的结果都推给开着这篇论文的人。
- **先出预览，再做完整编译。** 先用单遍编译很快出预览；latexmk 再在后台做完整编译（参考文献、交叉引用），换上新 PDF 时阅读位置误差在 ±20 px 以内。
- **常驻工作目录**：每篇论文一个，只同步改动过的文件，沿用上次的 `.aux` 和 `.bbl`。
- **导言区预编译**（pdflatex；xelatex 要管理员打开开关）：用 `mylatexformat` 把导言区 dump 成格式文件，只有导言区依赖的文件变了才重做。
- **TikZ 缓存**：用 `memoize`，没改的图不再重画。
- **`\includeonly` 快速预览范围**，对这篇论文的所有人生效。
- **调度**：每篇论文最多 1 个在跑、1 个在排队，排队位只留最新版本；不同论文之间公平调度，手动编译优先。
- **沙箱**：每个作业都在 [bubblewrap](https://github.com/containers/bubblewrap) 里运行：
  - 断网，禁止嵌套 user namespace；
  - `/usr` 只读，`/tmp` 限容量；
  - cgroup v2 限制内存、CPU 和进程数；
  - shell-escape 默认关闭。

  worker 用独立的系统用户，看不到数据库；8 项自检有一项不过就拒绝启动。
- **日志面板**：
  - 解析器移植自 Overleaf；
  - 错误和警告标在编辑器对应的行上；
  - 34 条规则配了中文提示；
  - SyncTeX 双向跳转。

### 📝 批注、历史与审阅

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/comments-review-dark.png">
  <img alt="对齐锚点的批注卡片、可以重新挂到选区的游离批注、回复线程，以及带“批注 / 发到频道”的选区浮层" src=".github/assets/comments-review-light.png">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/history-diff-dark.png">
  <img alt="历史视图：改动的文件、带词级高亮并折叠未改动行的 diff，以及带作者、改动的节和标签的快照列表" src=".github/assets/history-diff-light.png">
</picture>

- **锚定在文字上的批注。** 卡片对齐到锚点的高度（沿用 Overleaf 的定位算法），可以回复、@、标记已解决。原文删光后批注变成**游离**，可以重新挂到选区；撤销删除后自动挂回。
- 批注线程和频道消息可以互相转换。
- **评论者角色**：能选中、复制、加批注，但服务端让他改不了正文。
- **自动 git 历史。** 每篇论文一个 git 仓库，停止编辑 60 秒或连续编辑 10 分钟就存一个快照，合作者记为 `Co-authored-by`。
- **历史视图**：任意两版对比，可以并排或统一显示，并列出改动的 §节号。
- **恢复不会丢东西**：可以恢复整篇或只恢复勾选的文件，恢复前先给当前状态存快照。恢复和上传覆盖都只改有变化的行，别人的光标和批注锚点不受影响。
- 可以打**版本标签**（比如“投稿版”），论文话题里会出一张卡片；任意版本都能下载 zip。

### 📶 为弱网和断网设计

<img alt="一位合作者断网后继续打字并刷新标签页，修改没有丢，重连后合并到另一个窗口" src=".github/assets/offline-sync.gif">

- **本地优先。** 每个文件在 IndexedDB 里有本地副本，断网时关掉标签页也不丢修改，重连后自动合并。
- **消息发件箱。** 消息先写进 IndexedDB 再发，失败按退避重试；clientNonce 保证服务端只存一份，多个标签页同时排队也一样。
- **SSE 断线续传**：带 `Last-Event-ID` 补发漏掉的事件；心跳能穿过 Cloudflare 隧道和 CDN。
- **首屏快：**
  - 手写 Service Worker，发新版时只下载改动过的 chunk；
  - 查询缓存持久化，刷新后不等网络先画出页面；
  - PDF 用 Range 请求先出首屏；
  - CI 里卡 brotli 体积预算（入口 JS ≤ 120 KB，PDF 查看器 ≤ 180 KB）。
- 管理页能看每个成员到服务器的往返时延和 PDF 下载速率，选服务器时有据可依。

### 🔐 邀请、权限与管理

<img alt="论文 owner 在共享对话框里生成邀请链接，新成员打开链接、注册后直接进入这篇论文" src=".github/assets/invite-flow.gif">

- **只能凭邀请注册。** 邀请分站点、频道、论文三种，每种都可以设角色、有效期和次数；库里只存链接的哈希。**访客**（通过论文或频道邀请注册的人）只能看到被邀请进的那篇论文或那个频道。
- **三层角色：**
  - 站点：管理员 / 成员 / 访客；
  - 频道：管理员 / 成员；
  - 论文：所有者 / 编辑者 / 评论者 / 查看者。

  前后端共用同一个 `can()`。消息、事件、在场信息和搜索结果都按读者的权限裁剪。
- **管理页：**
  - 运行参数，改完不用重启就生效；
  - 成员管理：停用账号、重置密码；
  - 实时编译队列，可以终止作业；
  - 每个成员的网络质量；
  - 审计日志。
- **运维 CLI**：`labtex doctor` 检查权限、磁盘、worker、备份是否过期和预压缩。`labtex backup` 和 `labtex restore` 在服务运行中做增量备份：blob 硬链接，每篇论文一个 git bundle。

<details>
<summary><b>完整功能清单</b></summary>

**频道与消息**
- **频道 → 话题两层**：一个课题组下有多个公开或私有频道，每个频道都有一个固定的“一般”话题，此外还有论文话题和成员自建的讨论话题，话题面板仿照 Telegram 论坛群。
- **每篇论文自动对应一个话题**：在哪个频道建论文，就在那里建一个论文话题，标题跟随论文名；论文换频道时话题和消息一起搬走，两边各留一条系统行。
- **“全部消息”交错时间线**：频道的默认视图把各话题的消息按时间交错排列，话题一变就插入吸顶的分段头，分段头带话题色、正在编辑的人的头像和最近一次编译状态。
- **选中正文发到频道（锚点卡）**：在编辑器里选中文字后点“发到频道”，消息会带一张锚点卡（文件、行号、§节号、3 行源码），点“跳转”打开工作区并高亮那一段。原文改过时显示“已修改·查看引用时的版本”，删光后显示“游离”，没有权限的人只看到一句提示。
- **页边“来自频道”标记**：被频道消息引用过的行，页边有一个气泡，点开就是那条消息；标记位置随文字移动。
- **Markdown 与公式**：消息用 markdown-it 渲染（禁用原始 HTML），$…$ 和 $$…$$ 在需要时才加载 KaTeX 排版，arXiv 号和 DOI 自动变成链接胶囊。
- **输入框**：支持 @ / # / : 补全、回复、空输入框按 ↑ 编辑上一条、表情选择器、选区格式条和每个话题各自的草稿；Enter 发送和 Shift+Enter 换行可以在设置里互换。
- **消息操作**：每条消息都能回复、加表情回应、编辑、删除、置顶和复制链接，悬停时出现操作条，右键或长按出现同样的菜单。
- **附件与截图压缩**：附件可以粘贴、拖入或选择。截图在浏览器里先压成长边不超过 2560 px 的 WebP 再上传（可勾“原图”）；论文话题里的附件可以一键“加入论文”。
- **正在输入、未读、@我**：标题下显示“张三 正在输入…”；每个话题有未读数，时间线有“新消息”分隔线和带计数的回到底部按钮；左栏分“全部 / 未读 / @我”三个文件夹。
- **话题管理**：话题可以新建、置顶、关闭、标记已解决，也可以移动到别的频道，还能置顶一条消息；状态变化会在时间线里发一条系统行。
- **系统事件与生命周期卡片**：成员变动显示成居中的一行小标签。编译失败、新论文、版本标签用卡片显示，状态变了就在原卡上更新。批注按“同一人、5 分钟内”合并成一行摘要，不计入未读。
- **中文全文搜索**：用 SQLite FTS5 的 trigram 索引：3 个字及以上走索引，1–2 个字退回 LIKE。可以只搜当前话题、当前频道或全部，结果只包含读者能读的话题。
- **首页“最近会话”**：仿 Zulip 的最近会话表，列出“频道 › 话题”、未读数、参与者，以及论文列（正在编辑的人数、最近一次编译结果），可按频道、未读、我参与的、只看论文筛选。
- **右栏频道信息**：右栏显示频道卡片、邀请行、正在编辑的人，以及“论文 / 成员 / 文件”三个 tab；打开论文话题时改为显示论文卡、成员角色和最近 3 个快照。
- **浏览器通知**：被 @ 或所在频道设为“全部消息”时：标签页在后台弹系统通知，在前台弹应用内 Toast；网页标题显示未读数。每个频道可以分别设成 全部 / 只有 @我 / 不通知。
- **⌘K 快速切换**：按 Mod+K 同时搜频道、话题、论文和人，在工作区里还能搜文件；Enter 打开，Mod+Enter 在新标签页打开。
- **键盘操作与阅读位置**：Alt+↑↓ 切换频道或话题，F6 在各区域之间跳，? 打开快捷键表，Alt+单击预览话题而不标已读；回到话题时停在离开时读到的位置。

**论文工作区与编辑器**
- **Overleaf 式工作区**：左边是 40 px 的 rail（文件 / 搜索 / 批注 / 设置 / 快捷键）和文件树 + 大纲，中间是编辑器和 PDF，右边是 340 px 的讨论栏。分栏可以拖动，布局可切换为分屏、仅编辑器或仅 PDF。
- **LaTeX / BibTeX 语言支持**：语法用 lezer-latex 和 lezer-bibtex（移植自 Overleaf），提供高亮、代码折叠（包括 % { … % } 注释块）和括号自动闭合。
- **自动补全**：可以补全命令和环境（含 Overleaf 的“常用一百个”片段表）、宏包、文档类和参考文献样式；\ref 补标签、\cite 补 BibTeX 键（取自当前标签页打开的文件），\input 和 \include 补路径。
- **跨文件编号的大纲**：大纲沿主文件的 \input / \include 树连续编号（\appendix 也算在内），当前所在的节会高亮；单击跳到那一节，双击同时在 PDF 里定位。
- **格式工具栏与菜单栏**：工具栏有撤销重做、节标题、粗体斜体、数学、链接、\ref、\cite、figure 和 table、列表、缩进、查找；顶部另有 文件 / 编辑 / 插入 / 视图 / 格式 菜单，放不下的按钮收进 ⋯。
- **拼写检查与个人词典**：nspell 在 Web Worker 里只检查可见的行，错词画波浪线，右键给出建议或加入个人词典，新加的词在所有标签页里立刻生效；词典文件不打进编辑器的 chunk。
- **字数统计**：不计命令、注释和公式，英文单词和中文字符分开统计。
- **编辑细节**：软换行时保留悬挂缩进并显示缩进参考线；支持纵向多光标、行注释、删除或复制行、大小写转换，还可以切换到 Emacs 键位。
- **全项目搜索**：在所有文本文件里按字面子串搜索，可以区分大小写，结果按文件分组，最多返回 2000 条。
- **文件标签页**：每个标签上有正在看这个文件的人的色点；文件先从本地副本显示、还没和服务器合并时，标签上有同步图标。
- **讨论栏与独立窗口**：工作区右侧以紧凑行显示这篇论文的话题，取代 Overleaf 的项目内聊天；也可以弹到 /p/:id/chat，单独放在副屏。

**实时协作与在场**
- **Yjs CRDT 协同编辑**：每个文本文件对应一个 Y.Doc，用 CodeMirror 6 + y-codemirror.next 绑定，服务端是 Hocuspocus；多人同时输入时自动合并。
- **远程光标、选区与名签**：每人固定一种颜色（共 8 种）；名签在对方动过之后显示 3 秒，正在跟随的那个人的名签一直显示。
- **文件树与大纲上的头像**：文件树上能看出谁在哪个文件，大纲上能看出谁在哪一节（先按文件、再按节的行范围匹配）。
- **区分“正在编辑”与“在线”**：顶栏显示头像组和“● N 人在编辑”；是否算正在编辑看最后一次输入的时间，默认超过 60 s 没动就算空闲，阈值管理员可调。
- **跟随模式**：跟随某人后，跟着他切文件、滚动；自己一滚动就暂停，可以从横幅恢复，按 Esc 退出；用 ?follow= 链接可以直接以跟随状态打开。
- **别人最近插入的文字有淡色底**：插入记录存在 Y 文档里，所以后打开的人也看得到；底色在 10 分钟内分 3 档变淡（时长可调），个人设置里可以关掉。
- **频道侧栏 LIVE“正在编辑”**：仿 Twitch 的 LIVE 列表：每篇论文一行，带直播红点、人数和“§3.2 · 张三”；点一下直接进工作区并跟随那个人。话题行的第二行也显示谁在改哪一节。
- **在场汇总与按读者裁剪**：服务端汇总各人的在场信息，推给论文和所属频道的成员；对这篇论文没有权限的人只看到人数。
- **角色变化即时生效**：打字时被降成查看者或论文被归档，编辑器当场变成只读；离线期间因为角色变化而被拒绝的修改会被撤回，不会事后合并进去。
- **进程被 kill -9 也不丢已确认的字**：每个已确认的修改先追加写进数据库，之后再合并。
- **最小差异写回**：恢复历史版本或上传覆盖文本文件时，按行做 Myers diff，只改有变化的行，所以批注锚点和别人的光标位置不受影响。

**编译与 PDF**
- **按内容编译，一次结果推给所有人**：缓存键是 hash(全部输入文件 + 引擎 + 主文件 + latexmkrc / shell-escape / includeonly / memoize)。构建还留着的同样内容不再重编，结果推送给所有在线的人。
- **纯状态机调度器**：每篇论文最多 1 个作业在跑、1 个在排队，排队位只保留最新版本。不同论文之间按优先级加老化公平分配，手动编译优先，并留出手动专用槽位。
- **服务端触发自动编译**：停止输入 2.5 s 后触发；一直在输入时，至少每 5 s 也触发一次；至少有一人开着 PDF 才自动编译。每个人都可以选“我不触发自动编译”。
- **先出预览，再做完整编译**：先跑一遍单遍编译出预览，空闲时在后台用 latexmk 做完整编译并替换；编译期间旧 PDF 和阅读位置保持不变。
- **常驻工作目录与增量同步**：worker 为每篇论文保留一个工作目录，只同步有变化的文件，aux / bbl / toc 一直留着。上次成功编译的 .aux 留有快照，被取消的作业不会留下写了一半的 .aux；目录按 LRU 淘汰。
- **导言区预编译**：用 mylatexformat 把导言区 dump 成格式文件（pdflatex；xelatex 要管理员打开），只有导言区依赖的哈希变了才重新 dump；dump 失败就静默回退，并记 24 h 的负缓存。
- **TikZ 缓存（memoize）**：自动注入 memoize，没有改动的 TikZ 图不再重画；worker 自检时会真实跑一遍 memoize。
- **快速预览范围（\includeonly）**：可以只选几个 \include 章节做单遍预览，设置对所有人生效并显示提示条；完整编译照常编全文。
- **多引擎**：TeX Live（latexmk，pdflatex / xelatex / lualatex，biber）是主引擎，tectonic 作为备选，另有 fake 引擎供开发和测试；引擎和主文件可以按论文选。
- **编译按钮与状态**：分体按钮：编译中转圈，排队时显示时钟，有未编译改动时显示条纹。旁边的状态文字给出阶段、耗时、触发人和“已过期”；下拉菜单里有自动编译开关、单遍预览、强制重编、停止、清缓存。
- **日志面板与中文提示**：日志解析器移植自 Overleaf，按 全部 / 错误 / 警告 / 排版 分 tab，34 条规则配了中文提示。labtex 自己另加提示：格式缓存回退、ctex 文档类、“可以改用 pdflatex，预计快 N 倍”。可以下载 .log、.bbl 等输出文件。
- **错误标到编辑器上**：行号左边的 gutter 用圆点标错误、三角标警告，出错的行有淡红底，悬停 gutter 显示消息；点日志条目跳到对应行，文件树上显示每个文件的错误数。
- **SyncTeX 双向跳转**：在 PDF 上双击跳到源码；分隔条上的胶囊按钮做正向同步，并在 PDF 上闪烁对应位置。SyncTeX 解析器用 TS 按 synctex(5) 格式独立实现，worker 不在线也能跳转。
- **pdf.js 查看器**：首屏用 Range 请求加载，空闲时再补齐整个文件；换上新构建时保留阅读位置（误差 ±20 px），并做交叉淡入（正在打字时跳过淡入）。支持缩放、翻页、暗色 PDF 和下载。
- **编译失败卡片**：手动编译失败，或自动编译连续失败超过阈值（默认 2 分钟），就在论文话题里发一张卡片并原地更新，修好后变成“编译恢复”；卡片上的 [查看日志] 直接打开工作区的日志面板。

**批注与审阅**
- **选区浮层**：选中文字 120 ms 后出现“批注 / 发到频道”浮层，也可以用 Ctrl/⌘+Shift+C 直接加批注。
- **正文右侧的批注栏**：批注栏宽 230 px，卡片对齐到各自锚点的高度（沿用 Overleaf 的定位算法）；收起时是一条 24 px 的细条，上面有图标。可在“本文件 / 全部”之间切换，Mod+J 开关批注栏。
- **批注线程**：支持回复和 @ 提及（只通知能看这篇论文的人），可以解决或重新打开、删除；“已解决 (n)”里列出已解决的线程。
- **锚点与游离批注**：锚点用 Y.RelativePosition 记录。原文删光后批注变成“游离”，卡片上显示原文和快照链接，可以“重新挂到选区”；撤销删除后批注会自动挂回去。
- **批注与频道消息互转**：批注线程可以“发到频道讨论”，变成一条带线程胶囊的引用消息；频道里的引用消息也可以“转成批注”。
- **评论者角色**：评论者能选中、复制和加批注，但改不了正文：服务端把他的协同连接设为只读。
- **批注列表面板**：rail 上的批注面板列出整篇论文所有未解决的批注，游离的排在最前。
- **批注草稿不丢**：写批注时要批注的文字被合作者删掉，草稿仍然保留并给出提示，可以改挂到新的选区。

**历史与版本**
- **自动 git 快照**：每篇论文一个 git 仓库，停止编辑 60 s 或连续编辑满 10 min 就提交一个快照（时间可调）。作者是这段时间改过的人，其余人记为 Co-authored-by。
- **整页历史视图**：分三栏：改动的文件；diff（统一或并排，用 @codemirror/merge，没改的行折叠起来）；快照列表（按日期分组，显示作者头像组、增删行数和改动的节，如 §3.2）。
- **任意两版对比**：Shift+点击选一段范围，或者在顶栏选 from ↔ to；还有“有未快照的改动 [比较]”可以直接看当前改动。
- **安全恢复**：可以恢复整篇论文，也可以只恢复勾选的文件。恢复前先给当前状态存一个快照，恢复本身也记成一个新快照，所以什么都不会丢。
- **版本标签**：可以给快照打“投稿版”这样的标签，论文话题里会出现一张卡片。
- **下载任一版本的 zip**：用 git archive 打包任一版本的源码供下载。
- **历史深链**：/p/:id/history/:sha 一次请求就能打开；锚点卡上的“查看引用时的版本”会跳到对应的快照。

**项目与文件**
- **论文列表**：/projects 分 全部 / 已归档 / 回收站 三个 tab，可以筛选，可以按最近活动排序。
- **新建论文**：先选频道，再从 3 个模板（空白、article、中文 ctex + xelatex）里选一个，或者直接拖入 zip 导入。
- **安全的 zip 导入**：在 worker 线程里检查 zip-slip、zip 炸弹和条目数；跳过 __MACOSX 和 .git，只有一个顶层目录时自动剥掉；全部写完才让论文出现。
- **文件树操作**：支持新建文件和文件夹、上传（也可以从桌面拖进来）、重命名、拖动移动、删除；上传遇到同名文件会问是否覆盖。
- **下载**：可以下载源码 zip 和 PDF；图片等二进制文件在新标签页里打开。
- **论文设置**：可设置名称、频道、引擎、主文件、shell-escape、自动编译、导言区缓存、单遍预览、memoize、超时、拼写语言、频道成员的默认角色和归档；没有权限的项显示为只读文字。
- **归档与回收站**：删除是软删除，7 天内可以恢复，之后由 GC 清理；清理时论文话题转成普通讨论，聊天记录保留。

**邀请、成员与权限**
- **三层角色**：站点角色是管理员 / 成员 / 访客，频道角色是管理员 / 成员，论文角色是所有者 / 编辑者 / 评论者 / 查看者；前后端共用同一个 can() 权限函数。
- **邀请链接**：有站点、频道、论文三种邀请，可设角色、有效期（上限可配，默认 720 h）、可用次数和备注。链接只在生成时显示一次，库里只存它的 sha256；“重新生成”先建新链接，成功后再撤销旧的。
- **邀请接受页**：没登录的人当场注册（显示名、用户名、密码、颜色，颜色已预选好）；已登录的人一键接受；链接过期、被撤销或用完时，给一句话说明。
- **访客**：通过论文或频道邀请注册的组外人员。用论文邀请进来的，只能看到那篇论文和它的话题；用频道邀请进来的，可以看和参与那个频道，但看不到频道里的论文（除非另外被加进论文）。访客不能建频道，也不能建论文。
- **共享对话框**：可以直接添加组内成员、生成邀请链接、修改或移除成员角色、转让所有权，以及设置频道成员对这篇论文的默认权限。
- **频道成员**：成员可以加入或退出公开频道，频道管理员负责管理成员和生成频道邀请；频道里最后一个管理员不能退出。
- **按读者裁剪数据**：消息、SSE 事件、在场信息和搜索结果都按读者的权限裁剪，对论文没有权限的人只能看到标题或人数。

**账号与个人设置**
- **只能凭邀请注册**：没有公开注册入口。第一个管理员靠 core 首次启动时打印的引导链接创建，或者用 CLI `labtex admin:create`；会话 30 天滑动续期。
- **资料、颜色、密码与登录设备**：可以改显示名和邮箱（邮箱就是 git 作者地址），从 8 种颜色里选一种；改密码后其他设备全部下线；登录设备列表能看到真实 IP，可以把某台设备踢下线。
- **偏好设置**：包括主题（跟随系统 / 亮 / 暗）、动效、编辑器字号和行高、键位（默认或 Emacs）、拼写检查、编辑器始终用亮色、是否显示别人最近插入的淡色底、我是否触发自动编译、Enter 是否发送。选完立即生效。
- **个人词典**：可以增删单词，词典存在服务端，跟着账号走。

**管理后台与运维**
- **运行参数热生效**：/admin 里的参数分 编译 / 配额 / 历史与事件 / 站点 四组，保存后不用重启就生效（编译参数从下一次编译开始）；项目数、协作者数、文件数和项目总大小默认都是“不限”（没有会员档），上传大小、zip 导入和频率限制有默认值。
- **成员管理**：可以设为管理员、把访客升为成员、停用账号（立刻吊销全部会话并断开协同连接），也可以重置密码：生成一次性临时密码，首次登录必须改。
- **编译队列**：显示编译服务是否在线和槽位用量，引擎、沙箱、限制器等启动配置，以及在跑和排队的作业（可以终止）；每 2 s 刷新一次。
- **网络质量**：按 1 h / 24 h / 7 d 显示每位成员到服务器的往返 p50 / p95 和 PDF 下载速率 p50，用来判断线路好坏；数据只存在内存里。
- **审计日志**：记录修改设置、恢复版本、各种管理操作等，按时间倒序，滚动加载。
- **labtex 运维 CLI**：提供 doctor（检查权限、磁盘、worker、备份是否过期、预压缩）、verify、backup、backup:prune、restore、admin:create、user:create；加 --json 可输出机器可读结果。
- **健康检查**：/healthz 在数据库不应答、剩余磁盘不到 64 MiB 或最近写入失败时返回 503，worker 状态单独列出；写不进盘的编辑先留在内存里，每 15 s 重试一次。

**离线与弱网**
- **本地优先打开文件**：每个文件在 y-indexeddb 里有一份本地副本：打开时先显示本地副本，再和服务器只交换差异。断网时关掉或刷新标签页也不丢修改，重连后自动合并。
- **离线横幅**：断开后显示“连接已断开 · N 个文件有未同步的修改 · 正在重连…”，同步完成后变成“已重新连接”。
- **消息发件箱**：每条消息先写进 IndexedDB 再发送，失败按指数退避重试；clientNonce 让服务端只存一份，多个标签页同时排队也安全。
- **先探活再重连**：监听 online、网络切换和 pageshow 事件，先发一个 ping，不通才重连；SSE 用 fetch 读流，每次重连都带 Last-Event-ID，让服务端补发漏掉的事件。
- **能穿过隧道的心跳**：SSE 每 ≤ 25 s 发一条心跳，WebSocket 的 idleTimeout 设为 20 s，所以挂在 Cloudflare 隧道或 CDN 后面也不会因空闲被断开。
- **连接质量指示**：顶栏有 3 格信号图标，tooltip 里给出毫秒数，阈值和管理页“网络”一致。
- **持久化缓存与应用外壳**：TanStack Query 缓存存进 IndexedDB，刷新后不等网络先画出侧栏和最近话题；手写的 Service Worker 预缓存应用外壳，发新版时只下载改动过的 chunk，并提示“新版本可用 · 刷新”。
- **悬停预取**：鼠标在论文条目上停 150 ms，就预取它的 REST 数据和编辑器、PDF 的 chunk，但不会建 WebSocket。

**性能工程**
- **体积预算进 CI**：按 brotli 后的大小限额：入口 JS ≤ 120 KB、入口 CSS ≤ 70 KB、编辑器 ≤ 300 KB、PDF ≤ 180 KB；PDF 的 chunk 里不允许出现 @codemirror/*。
- **按需加载**：所有页面都懒加载，频道页不加载编辑器和 pdf.js，KaTeX 和拼写词典也是用到才加载；已加载过的页面再次打开时直接渲染，不闪加载圈。
- **字体不阻塞首屏**：优先用系统中文字体，Noto Sans SC 只作兜底，在首帧之后才加载。
- **预压缩与缓存头**：静态资源预先压缩成 br / zstd，/assets/* 设为 immutable，sw.js 和 index.html 设为 no-cache。
- **传输层调优**：Caddy 开 HTTP/2 和 HTTP/3；系统开 BBR + fq 并关掉 tcp_slow_start_after_idle；WebSocket 开 permessage-deflate。
- **延迟回归测试**：e2e 测两个指标：本地按键到下一帧 p95 < 32 ms，A 打字到 B 看见 p95 < 50 ms。

**安全与沙箱**
- **bubblewrap 编译沙箱**：每个编译作业都在 bwrap 里跑：断网（只剩 lo）、--unshare-all、禁止嵌套 user namespace、/usr 只读、/tmp 限容量、清空环境变量、NoNewPrivs。
- **资源限制与超时**：用 cgroup v2 子组限制内存、CPU 和进程数（没有 cgroup 时依次退到 systemd-run 或 rlimit）；超时就整组杀掉，OOM 时报告峰值内存，编译进程的 oom_score_adj 设为 1000。
- **shell-escape 默认关闭**：受限 shell-escape 可以按论文打开；完整 shell-escape 要管理员先放开，再由论文 owner 打开；执行论文自带的 latexmkrc 也要管理员开关。
- **不跟随符号链接**：文件操作都走 openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS)；收集产物时不复制符号链接，防止 output.pdf -> /etc/passwd 这类把戏。
- **worker 看不到数据库**：worker 用独立的系统用户和 systemd unit；TemporaryFileSystem 把数据目录换成只读 tmpfs，只绑回 blobs（只读）和 builds 两个目录。
- **自检不过就不启动**：worker 在 ExecStartPre 跑 8 项自检（userns、bwrap 参数、限制器、TeX、字体缓存、memoize、目录权限），任何一项失败就拒绝启动，从不退回无沙箱运行。
- **账号安全**：密码用 scrypt 存；登录限流 10 次/分钟（按 IP + 用户名），邀请查询限流 30 次/分钟/IP；在反向代理后面能拿到真实 IP；cookie 设 Secure、HttpOnly、SameSite=Lax。
- **内容安全**：Markdown 禁用原始 HTML；KaTeX 设 trust:false 并限制宏展开；搜索片段先转义再加高亮；不抓取链接预览（避免 SSRF）；不对外提供 source map。
- **路径与请求体**：文件路径拒绝 ..、绝对路径、.git 一类的路径段和保留名；请求体上限可配，默认 100 MB。

**部署与备份**
- **一条龙部署手册**：RUNBOOK 从选线验收开始（连测三晚，三家运营商各测回程 AS 和丢包），然后是 Debian 12/13 从零安装、TeX Live full、systemd、Caddy 自动 HTTPS、建管理员、发第一条邀请，最后是上线验收。
- **两个服务加 Caddy**：core（Node）和 worker（Rust，Delegate=yes）各一个 systemd 服务，前面是 Caddy；防火墙只开 22/80/443 和 UDP 443。unit、Caddyfile、nftables、sysctl 的配置文件都在 deploy/ 里。
- **在线增量备份**：`labtex backup` 可以在服务运行中备份：数据库用 VACUUM INTO 导出，blob 用硬链接做增量，每篇论文一个 git bundle（没变的直接硬链接上一份），最后写 manifest。systemd timer 每天跑一次，保留 7 份日备和 4 份周备。
- **异地备份与恢复演练**：异地备份可以由学校机器拉取（rrsync 只读）再做硬链接快照，也可以用 restic；手册里有 restore 命令和定期恢复演练的步骤。
- **迁移与替代入口**：手册覆盖：ICP 备案后迁到大陆多线 BGP；用闲置机器加 Cloudflare 命名隧道、Tailscale Funnel 或 frp 接入；Ubuntu 24.04 给 bwrap 放行 AppArmor；以及 Docker 部署（未验证）。
- **主机规格建议**：按 10–30 人算：4 核 8 GB 起步；编译槽位由核数和内存自动算出，4 核 8 GB 是 2 个，8 核 16 GB 是 4 个。
- **安全升级**：升级前先备份；有待执行的迁移时 CLI 拒绝写操作，core 拒绝打开比自己版本新的数据库。

**界面、主题与移动端**
- **亮色与暗色两套主题**：颜色 token 用 CSS light-dark() 写，主题可以跟随系统或强制指定；编辑器可以单独保持亮色。
- **一人一色**：每人固定 8 种颜色之一，光标、名字、头像、大纲徽标都用同一种颜色；这 8 种颜色在两套主题下都按 WCAG AA 算过对比度。
- **响应式布局**：共 5 个断点：≥ 1600 全部展开；1200 以下左栏收成 64 px 的 rail；600–899 时工作区用“编辑 / PDF”切换。
- **手机上能读能聊**：屏宽 < 600 时，频道一层层推入，可以看也可以发消息；论文只读，只有 PDF 和讨论两个 tab 加一条状态行，不建立协同连接。
- **可达性**：支持 F6 在区域间跳转、跳过链接、焦点环和减弱动效；屏幕阅读器只播报最终的编译结果，不播中间状态。
- **快捷键**：编辑器沿用 Overleaf 的键位（Mod+Enter / Mod+S 编译、Shift+Mod+Enter 只出预览、Mod+J 开关批注栏）；按 ? 打开快捷键表。

**开发与测试**
- **一条命令启动全栈**：`npm run dev` 同时启动 worker、core（node --watch）和 vite；用 fake 编译引擎时，做前端不需要 Rust 和 TeX。
- **一条命令跑 CI**：`npm run ci` 依次做 typecheck、vitest、cargo test、构建、体积预算，以及 fake 和 worker 两种 runner 的 e2e。
- **可切换的 e2e runner**：Playwright e2e 可以用 fake、worker、tectonic、texlive 四种 runner 跑；worker 的命令行用 golden 文件固定。
- **文档与代码一致**：ARCHITECTURE / DESIGN 里的契约代码块由测试和源码逐字比对，文档不会悄悄过时。

</details>

### 更多截图

<table>
<tr>
<td width="50%"><img alt="选中一句发到频道并附上评论，再从锚点卡跳回源码" src=".github/assets/quote-roundtrip.gif" width="100%"><br/><sub>选中正文发到频道，再从锚点卡跳回原处</sub></td>
<td width="50%"><img alt="在 PDF 上双击跳到源码行，正向同步按钮在 PDF 上闪烁对应位置" src=".github/assets/synctex.gif" width="100%"><br/><sub>SyncTeX 双向跳转</sub></td>
</tr>
<tr>
<td><img alt="暗色主题下的跟随横幅：跟着合作者切文件、滚动" src=".github/assets/follow-mode-dark.png" width="100%"><br/><sub>暗色主题与跟随模式</sub></td>
<td><img alt="⌘K 快速切换，列出话题、论文和人" src=".github/assets/quick-switcher-light.png" width="100%"><br/><sub>⌘K 快速切换</sub></td>
</tr>
<tr>
<td><img alt="编译下拉菜单和共享的 includeonly 快速预览范围" src=".github/assets/compile-menu-includeonly-light.png" width="100%"><br/><sub>编译菜单与共享的 <code>\includeonly</code> 预览范围</sub></td>
<td><img alt="新成员通过邀请页注册并加入论文" src=".github/assets/invite-register-light.png" width="100%"><br/><sub>邀请页：注册并加入</sub></td>
</tr>
<tr>
<td><img alt="管理后台的编译队列：编译服务状态、沙箱和限制器、在跑和排队的作业及终止按钮" src=".github/assets/admin-compile-queue-light.png" width="100%"><br/><sub>管理后台：实时编译队列</sub></td>
<td><img alt="管理后台的配额：项目数、协作者数、文件数和项目总大小默认不限" src=".github/assets/admin-settings-limits-light.png" width="100%"><br/><sub>管理后台：配额（项目数、协作者数、文件数、总大小默认不限）</sub></td>
</tr>
<tr>
<td><img alt="管理后台的网络页：每个成员的往返时延和 PDF 下载速率" src=".github/assets/admin-net-rtt-light.png" width="100%"><br/><sub>管理后台：每个成员的网络质量</sub></td>
<td><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/mobile-dark.png"><img alt="手机布局：话题列表、论文话题和只读的 PDF 视图" src=".github/assets/mobile-light.png" width="100%"></picture><br/><sub>手机上：频道、论文话题、PDF</sub></td>
</tr>
</table>

## 与 Overleaf 对比

|  | labtex | Overleaf 社区版（自建） | overleaf.com 免费版 |
|---|---|---|---|
| 多人实时协同 LaTeX | ✅ | ✅ | ✅ |
| 看到别人在改哪里 | ✅ 光标、文件树和大纲头像、跟随、LIVE 列表 | ✅ 光标、在线头像 | ✅ 光标、在线头像 |
| 批注 | ✅ 锚定、游离后可重挂、可转成频道消息 | ❌（[仅 Server Pro](https://docs.overleaf.com/on-premises/welcome/server-pro-vs.-community-edition)） | ✅ |
| 修订模式 | ❌ 第一版不做 | ❌ 仅 Server Pro | 💲 付费档 |
| 编译时长限制 | 管理员设（默认预览 60 s、完整 180 s） | 管理员设 | [10 s](https://www.overleaf.com/blog/changes-to-free-compile-timeout) |
| 沙箱编译 | ✅ bubblewrap + cgroup，断网 | ❌ 官方说社区版[只适合所有用户互相信任的场景](https://docs.overleaf.com/on-premises/welcome/server-pro-vs.-community-edition) | ✅ |
| 组内频道与话题 | ✅ | ❌（项目内聊天） | ❌（项目内聊天） |
| 断网编辑、关掉标签页不丢 | ✅ | ❌ | ❌ |
| 历史、标签、下载任意版本 | ✅ 基于 git | ✅ | ✅（免费版有限制） |
| Git / GitHub 同步 | ❌ 计划支持只读 `git clone`（每篇论文已经是 git 仓库） | ❌ 仅 Server Pro | 💲 付费档 |
| 可视化（富文本）编辑器 | ❌ 有意不做 | ✅ | ✅ |
| 模板库 | ❌（3 个内置模板 + zip 导入） | ❌ | ✅ |
| SSO / LDAP | ❌ | ❌ 仅 Server Pro | — |
| 界面语言 | 只有中文 | 多语言 | 多语言 |
| 部署 | 2 个 systemd 服务 + Caddy，SQLite | Docker、MongoDB、Redis | — |

## 本机体验

需要 Linux、Node ≥ 24 和 npm。Rust 可选，只在跑真实编译 worker 时才需要。

```bash
git clone <仓库地址> labtex && cd labtex
npm ci
npm run dev        # core + Vite，打开 http://localhost:5173
```

`labtex.dev.json` 默认用 **fake 编译引擎**模拟编译，不需要装 TeX。数据库为空时，core 第一次启动会在终端打印一个一次性的管理员邀请链接，打开它创建第一个账号。想在本机编出真实 PDF，还需要 Rust 和 bubblewrap ≥ 0.11：把 `labtex.dev.json` 的 `worker.runner` 改成 `"http"`；`worker.dev.json` 里要么保留 `"engine": "tectonic"` 并先跑一次 `npm run warm:tectonic`，要么改成 `"engine": "texlive"` 并把 `texlive.root`、`texlive.bin` 指向本机的 TeX Live。

## 部署

正式部署用 **Debian 12/13** 服务器，跑两个 systemd 服务（Node 写的 `labtex-core` 和 Rust 写的 `labtex-worker`）。前面放 **Caddy**，自动 HTTPS，支持 HTTP/2 和 HTTP/3；编译用 **TeX Live 2026**。

服务器规格：

- 小组用 2 核 4 GB 的 VPS 就够：我们这台上，一篇 10 页的论文预览约 2 秒出来，带参考文献的完整编译在后台约 16 秒。
- 10–30 人建议 4–8 核、8–16 GB。

**→ [完整部署手册（中文）](deploy/RUNBOOK.md)**：从零开始的完整流程，还包括：

- 给大陆成员选线路：三晚测回程和丢包；
- 每日备份、异地备份和恢复演练；
- 迁到大陆机房、闲置机器加隧道、常见故障。

**→ [Deployment guide (English)](deploy/README.md)**：精简的英文版。

> [!IMPORTANT]
> 编译沙箱需要非特权 user namespace 和 bubblewrap ≥ 0.11。Debian 13 直接可用；Ubuntu 24.04 自带的 bwrap 版本太低，AppArmor 还会拦 user namespace，要从源码装 bwrap 并装上仓库自带的 profile（[部署手册 2.16](deploy/RUNBOOK.md#216-只能用-ubuntu-2404-时放行-bwrap)）。`deploy/` 里的 Docker 文件还**没有**在生产环境验证过。

## 架构

```mermaid
flowchart LR
    subgraph 浏览器
      W["React 19 · CodeMirror 6 · Yjs<br/>y-indexeddb · pdf.js · Service Worker"]
    end
    W -- "HTTPS (HTTP/2, HTTP/3)" --> C[Caddy]
    C --> Core["core · Node 24<br/>Hono REST · SSE 事件<br/>Hocuspocus (Yjs WebSocket)<br/>调度器 · git 历史"]
    Core --- DB[("SQLite (WAL, FTS5)<br/>blobs · git 仓库")]
    Core -- "HTTP + Bearer" --> Worker["worker · Rust<br/>bubblewrap 沙箱 · cgroup v2<br/>latexmk / TeX Live · 格式缓存 · memoize"]
```

- **core**（`packages/server`）
  - 在 Node 24 上直接跑 TypeScript，不需要构建，第三方运行时依赖只有 8 个。
  - 提供 REST API、SSE 事件流和 Yjs 协同 WebSocket。
  - 管 SQLite 数据库（`node:sqlite`）、按内容寻址的 blob、每篇论文一个 git 仓库，负责编译调度；SyncTeX 也在这里用 TypeScript 解析，所以 worker 不在线时源码和 PDF 之间也能跳转。
- **worker**（`crates/labtex-worker`）
  - 用 Rust（tokio + axum）写的小服务，在 bubblewrap 里跑 latexmk。
  - 为每篇论文保留常驻工作目录，管理导言区格式缓存，抽取 memoize 的 extern。
  - 只能看到 blob（只读）和编译产物。
- **web**（`packages/web`）是 React 19 单页应用：CodeMirror 6 + y-codemirror.next；pdf.js；TanStack Query；手写的 Service Worker。
- **shared**（`packages/shared`）是 core 和 web 共用的代码：zod schema、权限函数、事件类型，以及移植自 Overleaf 的日志解析器。

详细规格见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 和 [`docs/DESIGN.md`](docs/DESIGN.md)。代码注释用 `ARCH §x.y` 引用它们，测试会逐字比对文档里冻结的契约代码块和源码。有些注释和规格里还引用了工作包说明（`docs/wp/…`）、调研笔记（`latency-verify.md`，G1–G18）或契约变更日志，这些开发过程记录没有公开，结论都已并入这两份规格。

## 实测数字

都是实测值，出处是测试用例和[生产验证清单](crates/labtex-worker/PRODUCTION-CHECKLIST.md)。

| 项目 | 结果 |
|---|---|
| 按键到下一帧 p95（3000 行文档，3 个远端同时打字） | 16–24 ms（预算 32 ms） |
| A 打字到 B 看见 p95（本机回环） | 6.7–8.3 ms（预算 50 ms） |
| 2 核 VPS 上一篇 10 页真实论文（pdflatex）：导言区 dump / 预览 / 完整编译 | 1.6 s / 2.1 s / 16.5 s |
| 开 permessage-deflate 后的协同首次同步 | 约小 2.2 倍 |
| brotli 后的体积（CI 预算） | 入口 JS 119 KB（≤ 120），编辑器 209 KB（≤ 300），PDF 查看器 180 KB（≤ 180） |
| 测试规模 | 约 3000 个 Vitest 测试、约 180 个 Rust 测试、77 个 Playwright 端到端测试，另有在生产机上跑的 TeX Live 集成测试 |

## 常见问题

**为什么不直接用 Overleaf 社区版？**<br/>
社区版没有批注、修订模式和沙箱编译，官方文档也说它只适合所有用户互相信任的场景；它也没有组内讨论。labtex 放弃了 Overleaf 的广度（富文本编辑器、模板、多语言），换来频道、在场感知、沙箱和编译速度。

**支持 Typst 吗？**<br/>
不支持。labtex 以 LaTeX 为主。tectonic 可以作为备选引擎，但主线是 TeX Live + latexmk。

**要什么配置的服务器？**<br/>
见[部署手册第 3 章](deploy/RUNBOOK.md#3-主机规格1030-人)。编译槽位按核数和内存自动算。

**组员在大陆、服务器在境外，能用吗？**<br/>
线路好就能用，晚高峰的丢包比带宽更关键。[部署手册第 1 章](deploy/RUNBOOK.md#1-选线验收先测三个晚上再决定续费)讲了下单前怎么连测三晚。协议本身也为丢包做了设计：HTTP/3、BBR、本地优先编辑、消息发件箱。

**手机上能用吗？**<br/>
频道在手机上完全可用。论文在手机上只读，有 PDF 和讨论两个 tab，不能改源码。

**数据在哪里，怎么迁移？**<br/>
都在 `/var/lib/labtex`：一个 SQLite 文件、按内容寻址的 blob、每篇论文一个 git 仓库。用 `labtex backup` 和 `labtex restore` 在机器之间搬。

## 路线图

- [x] 频道、话题、LIVE 在场、锚点卡
- [x] 协同编辑器、大纲、批注、历史
- [x] 编译结果共享、导言区格式缓存、memoize TikZ 缓存、沙箱
- [x] 断网编辑、消息发件箱、Service Worker
- [x] 生产部署、备份、运维 CLI
- [ ] 每篇论文支持只读 `git clone`（仓库已经在了）
- [ ] 全项目的 `\ref` / `\cite` 索引（目前补全只取标签页里打开的文件）
- [ ] 手机上的批注、大纲和源码视图
- [ ] 第二台编译机（worker 已经是独立服务；远程 worker 还要给协议加 blob 拉取和产物上传）

第一版不做、也还没有设计：修订模式。不打算做：富文本编辑器、模板库、符号面板、项目内聊天（由频道代替）。

## 开发

```bash
npm run dev            # worker（如果配置了）+ core（node --watch）+ Vite
npm test               # Vitest：shared、server、web
npm run test:worker    # Rust worker 的 cargo test
npm run e2e            # Playwright
npm run ci             # 类型检查、测试、构建、体积预算、两种 runner 的 e2e
```

真实 TeX Live 的测试默认 `#[ignore]`，在装了 TeX Live 的机器上跑：`cargo test -p labtex-worker -- --ignored texlive`。

## 致谢

labtex 移植了 [Overleaf](https://github.com/overleaf/overleaf) 的语法、日志解析器、大纲和批注定位代码（见 [NOTICE](NOTICE.md)）。它还用到了 [Yjs](https://github.com/yjs/yjs)、[Hocuspocus](https://github.com/ueberdosis/hocuspocus)、[CodeMirror](https://codemirror.net/)、[pdf.js](https://github.com/mozilla/pdf.js)、[TeX Live](https://tug.org/texlive/)、latexmk、[bubblewrap](https://github.com/containers/bubblewrap)、[Hono](https://hono.dev/) 和 [Caddy](https://caddyserver.com/)。频道界面参考了 Twitch、Telegram 和 Zulip 的设计。

## 许可证

[AGPL-3.0](LICENSE)。labtex 自己的代码按 AGPL-3.0-or-later 授权；移植自 Overleaf 的文件保持 AGPL-3.0（第 3 版，和 Overleaf 的发布方式一致），所以整个项目按 AGPL-3.0 分发。如果你修改了 labtex 并让别人通过网络使用，就必须向这些用户提供修改后的源码。第三方代码见 [NOTICE](NOTICE.md)。
