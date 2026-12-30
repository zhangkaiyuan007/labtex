# labtex 架构（定稿）

> 这是并行实现的**契约**。各工作包（§11）依据本文和 `docs/DESIGN.md` 开工，彼此不需要沟通；本文与 `docs/REQUIREMENTS.md` 冲突时以 REQUIREMENTS 为准，本文与提案（`docs/arch-proposals/*.md`）冲突时以本文为准。
> **本文与 `docs/DESIGN.md` 的分工（两份文档头部写的是同一段）**：视觉、交互和数值（px、色值、时长、字号、布局、组件规格、快捷键）以 DESIGN.md 为准；数据模型、端点、事件、权限、进程和文件归属以本文为准。DESIGN 里任何需要新数据的界面元素，都必须在本文有对应的字段、端点或事件（对照表见附录 D），否则标"v2"不实现。两边已知的冲突及裁决见 §0.6。
> 日期 2026-10-14。标 **UNVERIFIED** 的内容是本机无法验证（无 TeX Live、无 docker）或没有一手来源的；实现时先写测试确认。
> 本文里的 SQL（§3.3）已在本机 `node:sqlite`（SQLite 3.53.0）逐字执行并通过约束测试；bwrap 参数（§6.9）、cgroup 委派（§6.10）、tectonic 命令行（§6.8）均在本机实测。
> **修订（2026-10-15，WP0.5-docs）**：`docs/contract-changes.md` 里 WP0、WP0-fixer、WP0.5 各条已并入正文；标"原样落地"的代码块重新与落盘文件逐字节一致（§2.2 第 3 条）。REQUIREMENTS「部署目标定稿」「访问速度」带来的新工作项在 §11 各 WP 下标"（2026-10-14 追加）"；部署主线改为香港三网精品回程（§10）。
> **修订（2026-10-15，WP0.5-gate）**：WP1–WP10 开工前的把关做完了 WP0.5-docs 留给 WP0 owner 的三件事——`ADMIN_SECTIONS` 加 `'net'`（§8.1、§8.4）、会话快照与 `verified`（§8.3）、`--lt-z-toast` 改 3500（DESIGN §3.9、§3.11）；记录在 `docs/wp/WP0.5-gate.md` 与 contract-changes（"WP0.5-gate · …"）。
> **修订（2026-10-19，集成后的文档折叠）**：`docs/contract-changes.md` 里每一条带 "Integrator:" 的条目、集成者的 D13 选择和三条 "Integration · …"（服务端、web、gate round 1）都已并入本文和 DESIGN，本文描述的是集成后的实现；每条在 contract-changes 里加了一行 "→ folded 2026-10-18"，写明落在哪几节。标"逐字"的代码块由 `packages/server/src/testing/verbatim-blocks.test.ts` 守着（§2.2 第 3 条，属于 `npm test`）。核对清单与运行记录见 `docs/INTEGRATION.md`。

---

> **关于公开版本（2026-10-19）**：本文开发期间引用的 `docs/wp/`、`docs/research/`、`docs/arch-proposals/`、`docs/contract-changes.md`、`docs/INTEGRATION.md`（以及 `latency-verify.md` 的 N/C/G 编号、`telegram.md` 等调研文件的小节号）是开发过程记录，没有随仓库公开；它们的结论都已并入本文和 DESIGN。下文和代码注释里提到它们的地方保留原样，当作出处说明读即可。

## 0. 决策记录

### 0.1 评分

评分 1–10，权重按任务要求的五个维度设定。"Rust 偏好"一项奖励**把 Rust 用在确实划算的地方**，用在不划算的地方会扣分。

| 维度（权重） | minimal | rust | robust |
|---|:-:|:-:|:-:|
| 需求契合（25%） | **9**：需求逐条覆盖；"最近插入淡色底"存进 Y 文档，后打开的人也能看到；服务端触发自动编译 | **8**：覆盖完整，但淡色底只覆盖页面打开之后的插入；拼写检查、剪切粘贴重锚定推到 v1.1；`channel_role` 默认 viewer，与"从频道打开文章开始编辑"不符 | **9**：最完整，有崩溃不丢字、备份、多设备 |
| 在本环境由并行 agent 建成（25%） | **9**：一种语言，服务端 8 个依赖，不用构建；契约冻结、目录互斥。缺点是 WP4（编译）过大 | **5**：三个进程、两种语言、8 个内部端点、两个数据库、ts-rs 代码生成、vendored libgit2 与 C 版 synctex；npm 和 cargo 都要联网 | **7**：单语言，但 Fastify 加插件依赖多；worker 拨入协议带租约和重试，代码量大；分了 11 个包 |
| 本机可测（20%） | **9**：调度器是纯状态机；fake 引擎在进程内；tectonic 已实测 | **7**：`tokio::time::pause` 很好；但 collab 要桩 Rust 端点，e2e 要拉起 3 个进程 | **8**：`startTestCore` 支持 crash/restart，集成场景写得最细 |
| 课题组服务器的运维简单（15%） | **9**：1 个进程 + Caddy；用 linger 的 systemd 用户服务稍微少见 | **5**：3 个 unit、2 个系统用户、2 份密钥、2 个 DB | **7**：2 个 unit；自带备份、告警、指标，但配置面大 |
| Rust 偏好（只在值得处）（15%） | **2**：完全没有 Rust，编译执行器本来最适合用 Rust | **7**：worker 用 Rust 很合适；API 服务也用 Rust，换来 8 个跨语言端点，不划算 | **2**：完全没有 Rust |
| **加权总分** | **7.95** | **6.45** | **6.95** |

### 0.2 胜出：minimal，并把编译执行器换成 Rust

主干采用 **minimal**：一个 Node 24 进程（TypeScript 直接运行，不需要构建）承载 Hono HTTP API、`/api/events` SSE、`/collab` Hocuspocus、编译调度器和 git 历史；存储是单个 `node:sqlite` 文件加内容寻址的 blob 目录，每个项目一个裸 git 仓库。

在此基础上只改一处结构：**编译执行器单独成进程，用 Rust 写（`labtex-worker`）**。这正是 rust 提案自己评估过的"方案 B"（Node API 与 Hocuspocus 同进程，只有 worker 用 Rust），它也承认这是集成成本最低的 Rust 方案。理由如下：

1. **边界窄**。调度器给 worker 的只有一个作业请求（内容寻址的文件清单加限额），worker 回一个结果；文件经共享目录传递。整个协议约 12 个类型（§6.6），用 `fixtures/protocol/*.json` 做双语言契约测试，不需要代码生成。
2. **这一层是纯系统编程**：`pre_exec` 里设置 rlimit、`oom_score_adj`、进程组；cgroup v2 子组的建立、计量和 `cgroup.kill`；进程树的超时与取消；tmpfs 热目录的增量同步。这些正是 Rust 擅长的部分。本机已验证委派 cgroup 下的完整流程（§0.5 第 3 条）。
3. **隔离**。TeX 作业、文件同步、格式 dump 都不再占用协同和聊天所在的事件循环；worker 崩溃或 OOM 时，编辑和聊天不受影响（robust D1）。worker 可以用单独的系统用户运行，沙箱即使被逃逸也读不到 `labtex.db`。
4. **并行度**。minimal 的 WP4 过大，拆成 WP4（TS 调度与产物）和 WP5（Rust 执行器）两个包，各自用对方的假实现开发。
5. **用户偏好 Rust**，而这一块是全系统最"系统"的部分，用户以后自己维护也最顺手。

其余部分（API、协同、权限、频道、历史）留在 TS 里，因为它们都要直接读写 live Yjs 状态；放进 Rust 就会出现 rust 提案 §1.1 列出的 L1–L10 那些跨语言往返。

最终形态：

```
浏览器 ──HTTPS/HTTP2──► Caddy :443 ──► 127.0.0.1:3001  labtex-core（Node 24，TS 源码直跑）
                                         ├─ /api/*        Hono 路由
                                         ├─ /api/events   SSE（Last-Event-ID 续传）
                                         ├─ /collab       Hocuspocus 4.7.1（crossws，挂在同一个 http.Server 上）
                                         ├─ /             前端静态文件（Vite 构建产物）
                                         ├─ 编译调度器（纯状态机）、自动编译、日志解析、SyncTeX、git 历史
                                         └─ $dataDir/labtex.db（node:sqlite，WAL）
                                               │ HTTP JSON over 127.0.0.1:3101 + Bearer
                                               ▼
                                         labtex-worker（Rust，独立 systemd unit，Delegate=yes）
                                         ├─ tmpfs 热目录 + 增量同步 + aux 快照
                                         ├─ 限制器：cgroup v2 | systemd-run | rlimit
                                         ├─ bwrap 沙箱 → 引擎：texlive(latexmk) | tectonic | fake
                                         └─ 导言区格式缓存（mylatexformat）
共享目录：$dataDir/blobs（core 写、worker 读），$dataDir/builds（worker 写 .tmp，core 定稿）
```

### 0.3 嫁接清单（从落选提案拿来的）

| 来源 | 拿来的东西 | 落点 |
|---|---|---|
| robust | Yjs 更新**追加日志** `doc_updates`：`onChange` 同步写，`onStoreDocument` 合并成 `doc_state`，进程被 `kill -9` 也不丢已确认的字 | §3、§5.4 |
| robust | worker 独立进程；限制器三种模式（`cgroup` / `systemd-run` / `rlimit`），启动时自动探测 | §6.10 |
| robust | `aux-good` 快照：正常结束时备份 aux，取消或超时后恢复，被抢占的作业不会留下写了一半的 `.aux` | §6.7 |
| robust | 格式缓存的依赖校验：dump 时用 `-recorder` 记下读过的项目文件，命中时逐个比对哈希（比按名字猜依赖更准）；失败有 24 h 负缓存 | §6.11 |
| robust | `--unshare-user --disable-userns`（本机复核：`--disable-userns` 必须配 `--unshare-user`）；`--size` 必须写在 `--tmpfs` 之前；环境变量 `shell_escape` 作为命令行开关之外的第二道保险 | §6.9 |
| robust | 测试夹具 `crash()` / `restart()`；e2e 用的 `testids.ts`；`labtex backup`、`labtex verify` | §9、§10 |
| robust / rust | TanStack Query 管服务端数据（事件直接 patch 缓存，`resync` 时全部失效）；`react-resizable-panels` 做三栏 | §8 |
| rust | 手动编译前客户端先等 `provider.unsyncedChanges === 0`（最多 1 s），保证快照里有最后一个按键（Hocuspocus 在应用 update 之后才发确认，已核对源码） | §5.5、§8.6 |
| rust | 合并规则的例外：排队中的后台 full 遇到新的自动编译请求，降级为 fast（用户又在打字了）；保留 1 个手动专用槽位；冷工作区的 fast 完成后立即补一次 full | §6.4 |
| rust | 缓存键含 `engineImpl` 与 `rcHash`（来自 worker 的 health 上报），不同引擎、不同 latexmkrc 的结果不会混用；项目级超时，上限由管理员设 | §6.3 |
| rust | 保持 TeX Live 默认 `max_print_line`（79 列折行）：移植的 Overleaf 解析器会把长度恰好 79 的行和下一行拼接（已核对 `latex-log-parser.ts`）。minimal 设成 10000 会让这条逻辑误判 | §6.8 |
| buzz-zulip 调研 | 编译失败卡片：每个"失败期"只有一张卡，原位更新，修好后折叠；用 `messages.system_key` 做幂等 | §4.7、§6.13 |
| telegram 调研 | 附件（图片/文件）进消息表；`clientNonce` 乐观发送 | §3、§4 |

### 0.4 否决清单

| 否决 | 来源 | 理由 |
|---|---|---|
| Rust API 服务 + 独立 Node collab | rust | live Yjs 只能在 Node 里；API 的大半操作（快照、恢复、鉴权、活动）都要碰它，于是多出 8 个内部端点、两个 DB、ts-rs 生成链和 3 个 unit，换来的只是"业务代码是 Rust"。成本远大于收益 |
| yrs 自写协同服务器 | rust（它自己也否了） | 没有现成 crate 实现 Hocuspocus 协议，和已对齐方案冲突 |
| worker 主动拨入 WebSocket、租约、远程拉 blob、上传产物 | robust | v1 只有一台机器；共享目录 + 回环 HTTP 就够了。协议里留了 `protocol` 版本号；要加远程 worker 时再加 blob 拉取端点（§12 Q2） |
| SyncTeX 走内置 C 库（FFI + 子进程） | rust | 在 core 里用 TS 解析，worker 不在线也能跳转，三种引擎的产物都能用，不引入 C 构建。原计划移植 synctex-js（MIT）；离线拿不到它的源码，实际按 synctex(5) 的格式独立实现（§6.14） |
| Fastify + 7 个插件、prom-client、pino | robust | Hono 零依赖，Request/Response 与 Hocuspocus v4 一致；指标和结构化日志等真有需要再加（`/healthz` 与 JSON 行日志已足够） |
| ULID 文本主键 | rust、robust | 整数 rowid 更简单，消息分页游标天然单调；内部工具不在乎 ID 可枚举 |
| fast / full 两个独立热目录 | rust | tmpfs 和同步成本翻倍；单目录加 `aux-good` 恢复同样能防止 aux 被写坏 |
| react-router 8 | rust、robust | wouter 3.13.0 的 API 只有十来个，版本稳定；react-router 8 的 API 变化 **UNVERIFIED** |
| 消息列表虚拟化（`@tanstack/react-virtual`） | robust | KaTeX 和引用卡导致行高不定，虚拟化很容易出 bug；改为 DOM 中最多保留 400 条，加 IntersectionObserver 分页 |
| TOML 配置 | rust、robust | 两个进程都用 JSON，Node 和 serde_json 都不需要额外依赖 |
| 邀请 token 明文入库（含 DESIGN 初稿里"已有链接可再次复制"） | minimal、DESIGN 初稿 | 只存 `sha256(token)`，链接只在创建时显示一次，丢了就"重新生成"（rust、robust 的做法；实现上先建新链接、成功后再撤销旧的，WP1，§4.2）。加密保存以便再次取出会多一把需要轮换的服务器密钥，收益只是省一次点击 |
| `max_print_line=10000` | minimal | 理由见 §0.3 最后一行 |
| 编辑会话卡片 `edit_session` | buzz 调研、DESIGN 初稿 | 需要另一套生命周期状态机；v1 不做，类型里也不预留（§12 Q8）。DESIGN 已删掉相关规格 |
| 话题四档关注策略、用户自建频道文件夹、每人置顶频道、话题归档、头像上传、链接预览（服务端抓取外网）、复制项目、查看旧版本 PDF、草稿档、"在第一个错误处停止"、前端语法检查 | DESIGN 初稿 | v1 不做，DESIGN 已删除或标 v2（§0.6）。链接预览还有 SSRF 风险；"在第一个错误处停止"和按内容缓存、latexmk `-f` 冲突 |

### 0.5 本机实测事实（2026-10-14，汇总三份提案并补测）

1. **node:sqlite**：Node 24.16.0 自带 SQLite 3.53.0，支持 `STRICT`、`RETURNING`、`json_valid`，FTS5 的 `trigram` 分词器能做中文子串检索（`'编译优'` 能命中）。§3.3 的完整 schema 在本机执行通过。按 DESIGN 对齐修订后（2026-10-14 第二轮），从本文逐字抽出 SQL 重跑了 52 项约束测试（原 32 项加上色号、guest、general 话题、论文话题与项目的对应、`messages.channel_id`、`anchor_state`、`promoted_thread_id`、邀请次数上限、频道 RESTRICT、GC 前转换论文话题、表达式索引命中等），全部符合预期，最后 `foreign_key_check` 为空、`integrity_check = ok`。用例清单见 §9.8。
2. **bwrap 0.13.0**：
   - 只给 `--unshare-all` 再加 `--disable-userns` 会报错（`--disable-userns requires --unshare-user`）；加上 `--unshare-user` 后，沙箱里不能再嵌套建 userns。
   - `--size N --tmpfs /tmp` 能限住大小（写 2 MB 到 1 MiB 上限时失败）；`--size` 写在 `--tmpfs` 之后不会报错，但也不生效。
   - `--overlay-src X --tmp-overlay /texmf-var` 可用。
   - 沙箱里 `NoNewPrivs: 1`、`CapEff: 0`，网络只剩 `lo`。
3. **cgroup v2 委派**：在 `systemd-run --user --scope -p Delegate=yes` 里，进程可以先把自己移进 `supervisor/`，再在本 scope 的 `cgroup.subtree_control` 写入 `+memory +pids +cpu`，然后建 `job-1/` 并设置 `memory.max=64M`、`pids.max=64`、`cpu.max="50000 100000"`。往里面跑一个申请 200 MB 的进程，它被杀（退出码 137），`memory.events` 显示 `oom_kill 1`，`memory.peak = 67108864`；`cgroup.kill` 能杀光组内进程；结束后 `rmdir` 成功。
4. **oom_score_adj**：非特权进程能把自己的值写成 `1000`（只能调高），worker 在 `pre_exec` 里直接写，不需要 `choom`。
5. **tectonic 0.17.0**：用 §6.9 的完整 bwrap 参数，加 `systemd-run --scope` 和 `prlimit` 前缀，在断网环境下用 `--only-cached` 编译成功，连续三次 435–451 ms（含 systemd-run 开销）。`\write18` 被 `--untrusted` 拒绝，日志写 `runsystem(...)...disabled`。synctex 里的路径是 `Input:1:/work/main.tex`。缓存：`~/.cache/tectonic`（47 MB）和 scratchpad 里的 `tectest/cache`（42 MB）都已预热。
6. **Hocuspocus 4.7.1**（源码 commit `bd288a4`）：
   - `handleConnection(ws, Request, ctx)`；`onAuthenticate` 收到的 `connectionConfig.readOnly` 可以改写。
   - `onChange` 的载荷里有 `update: Uint8Array`、`transactionOrigin`、`context`；`document.onUpdate` 在 `onLoadDocument` **之后**才注册，所以加载时应用的 update 不会触发 `onChange`，也就不会被重复写进日志。
   - `beforeHandleAwareness` 的 `states` 可以原地修改。
   - 文档 origin 有三种：`{source:'connection'|'local'|'redis'}`。
   - `Server.ts` 用 crossws 接线，并监听原始 socket 的 `pong` 来调 `clientConnection.touch()`；minimal 的接线漏了这一步，§5.1 已补上。
   - provider 有 `unsyncedChanges` 计数和 `hasUnsyncedChanges`；共享 socket 时要手动 `attach()`。
7. **y-codemirror.next**（main 分支源码）：CSS 类名是 `cm-ySelection`、`cm-ySelectionCaret`、`cm-ySelectionCaretDot`、`cm-ySelectionInfo`、`cm-ySelectionLayer`。awareness 读 `user.{name,color,colorLight}`，没有 `colorLight` 时用 `color + '33'`，所以 `color` 不是 `#rrggbb` 时必须显式给 `colorLight`。颜色不经解析直接用：光标写进 inline style 字符串 `background-color: ${color}; border-color: ${color}`，选区写 `elt.style.backgroundColor = colorLight`（`src/y-remote-selections.js` 第 137、202、215 行，第二轮复核 commit `ceff0a4`），所以 `var(--lt-user-N)` 和 `color-mix(…)` 都能生效。WP7 核对了 0.3.6 发布版（`node_modules/y-codemirror.next/src/y-remote-selections.js` 第 87、193–226 行）：颜色同样不经解析直接写进 inline style，不需要 `userHex` 退路；0.3.6 还没有 `cm-ySelectionLayer`（选区是 mark decoration，光标是行内 widget）。labtex 最终自己画远端光标（§5.3 第 1 层）。
8. **Overleaf 日志解析器**：`LOG_WRAP_LIMIT = 79`，长度恰好 79 且下一行不以 `!` 开头时拼接；CLSI 只在设置了 `TEXLIVE_MAX_PRINT_LINE` 时才覆盖 `max_print_line`。
9. **工具链**：cargo / rustc 1.96.1；git 2.56；`systemd-run`、`prlimit`、`choom` 都在 `/usr/bin`；Chrome 150。cargo 缓存里没有 tokio 和 axum，WP0 必须联网 `cargo fetch`。
10. **git fast-import**（minimal 实测）：一次写出带 `Co-authored-by` trailer 的快照提交，能用 `%(trailers)` 读回；`data <n>` 的 n 必须是**字节数**。
11. **工具链与锁定版本（WP0 落盘后，2026-10-15 复核）**：
    - **不建 `rust-toolchain.toml`**（有意）。本机 rustup 只装了 `stable`（rustc 1.96.1）；目录里一旦有 `channel = "1.96"`，rustup 把它当成另一条名为 `1.96` 的工具链，任何 `cargo` 命令都先联网下载它，断网时 `cargo build --offline` 卡住。最低版本改由 `crates/labtex-worker/Cargo.toml` 的 `rust-version = "1.96"` 卡住（更旧的 cargo 直接拒绝编译），edition 2024 不变。要固定工具链时，先在能联网的环境 `rustup toolchain install 1.96 --component clippy rustfmt`，再建这个文件。
    - **`Cargo.lock` 实际解析到的版本**与 §1.3 的锁定版本有三处不同：tokio 1.53.3、serde_json 1.0.154、sha2 0.11.1（`~/.cargo/registry/cache` 里只有这三个较新的版本，`Cargo.toml` 写的是 `^` 区间）。构建、clippy、测试都在这三个版本上通过。联网后可以 `cargo update -p tokio --precise 1.53.1 -p serde_json --precise 1.0.151 -p sha2 --precise 0.11.0` 回到锁定版本，或者等它们满 14 天后直接采用（§1.1 第 4 条）。其余 crate 与 §1.3 一致。
    - 前端新增依赖 `y-indexeddb` 9.0.12（MIT），本地优先打开文件用（§5.5、§1.4）；`lucide-react` 1.57.0、`@floating-ui/react-dom` 2.1.9 是 WP0 当天选定的版本。

### 0.6 与 DESIGN.md 的对齐表

DESIGN.md 初稿是对着 `arch-proposals/minimal.md` 写的，和本文有一批冲突。下表逐条写明裁决和要改的契约文件；两份文档都已按裁决改完。分工原则见文首。

| # | 冲突点 | 裁决 | 落到哪些契约 |
|---|---|---|---|
| A1 | `tokens.css` 有两份（无前缀 Overleaf 灰 vs `--lt-` 前缀 Twitch 灰阶 + `light-dark()`） | 只用 DESIGN §3.11，WP0 逐字落盘；本文 §8.11 只保留 `colors.ts` 接口 | `web/src/app/styles/tokens.css`、`shared/colors.ts` |
| A2 | 人的颜色：连续色相 `color_hue` vs 8 个色号 | 8 个色号 `color_index` 0–7，每套主题各一个值（DESIGN §3.4）；awareness 里写 CSS 变量 | `0000-init.sql` users、`api.ts` 注册与 `PATCH /api/me`、`types.ts` UserSummary、`awareness.ts`、`events.ts` PresenceUser、`colors.ts` |
| A3 | awareness 的 `activeAt`（DESIGN）vs `lastInputAt`（本文） | 用 `lastInputAt`；DESIGN 改名 | `awareness.ts` |
| A4 | 频道成员对频道内论文的默认权限（DESIGN 选项里没有"编辑"） | 4 档 `none/viewer/commenter/editor`，默认 `editor`（Q1），只有 owner 能改；同时用 guest 角色和显式加入收住影响面（A11） | DESIGN §2.8 |
| A5 | shell-escape 默认值（本文曾为 `restricted`，REQUIREMENTS 是"默认关"） | 默认 `off`；memoize 抽取、EPS 转换改由 worker 在沙箱里用 argv 执行，不依赖 shell-escape（§6.7、§6.8）；`restricted` 保留为项目选项 | `0000-init.sql` projects.shell_escape |
| A6 | 话题模型：DESIGN 有 `general/paper/discussion`、"全部消息"时间线、已解决 | 采用 DESIGN 的结构；"已归档"改用已关闭 | `0000-init.sql` topics、messages.channel_id；`api.ts` #89；`types.ts` Topic、Channel |
| A7 | 论文可以不属于频道（本文）vs 论文属于频道（DESIGN） | 论文必须属于频道；换频道 = 移动论文话题 | `0000-init.sql` projects.channel_id NOT NULL；`contracts.ts` `ChannelService.moveProjectTopic` |
| A8 | 布局：讨论区抽屉 vs 右侧 340 栏；编译按钮位置；行式 vs 气泡；断点 | 一律按 DESIGN §2.0–2.4、§4.6；本文 §8.2 只引用 | `contracts.ts`（web）注册表槽位；导出名 `ProjectChatPanel` |
| A9 | 路由表两份 | §8.1 一张表，WP0 冻结；锚点只用 `?quote=` / `?thread=` | `router.tsx`、`testids.ts` |
| A10 | 邀请链接能否再次复制；落地页字段 | 不能再次复制（§0.4）；`InviteLookup` 补字段 | DESIGN §2.3、§2.8；`types.ts` |
| A11 | 邀请来的组外人员权限过大（提权链） | 新增 `site_role = 'guest'`；公开频道改为显式加入 | `0000-init.sql`、`types.ts`、`permissions.ts` |
| A12 | 编译菜单选项、自动编译开关的作用域 | §8.6 一份菜单；项目级 `auto_compile` + 个人 `EditorPrefs.autoCompileTrigger`；草稿档、首错停止、语法检查 v1 不做 | `types.ts` |
| A13 | "有改动未编译 / 已过期 / N 秒后自动编译 / 谁触发的 / 页数"没有数据 | 新事件 `compile.state`；`BuildView` 加 `requestedBy`、`pageCount`、`timeoutMs` | `events.ts`、`compile.ts` |
| A14 | `\includeonly` 快速档的语义 | 项目级手选列表 + 对所有人显示的提示条；full 永远编全文 | `0000-init.sql` include_only_by；DESIGN §2.6 |
| A15 | 管理页设置项和 `RuntimeSettings` 对不上 | §10.5 为唯一表，每个键带 label/help/min/max/unit；DESIGN §2.9 引用键名 | `settings.ts` |
| A16 | 系统事件类型名不一致，DESIGN 用了已否决的编辑会话卡 | 用本文的 snake_case 类型集（§4.7），补 `topic_moved` 等；删编辑会话 | `types.ts` SystemEvent |
| A17 | 批注 ⇄ 频道"互相提升"的语义相反 | 提升 = 新建一条普通 `quote` 消息并关联线程（计未读）；转为批注 = 移动原消息 | `0000-init.sql` messages.promoted_thread_id；`types.ts` Message |
| A18 | 引用卡三种状态、编辑器页边"来自频道"没有数据 | 服务端算 `messages.anchor_state`；新端点 `GET …/quotes` | `0000-init.sql`；`api.ts` #98 |
| A19 | 游离批注无法自动恢复；"查看快照"没有 sha | detach.ts 每次 store 双向判定并按原文唯一匹配重挂；线程存 `snapshot_sha` | `0000-init.sql` comment_threads |
| A20 | 拼写检查没有界面规格 | DESIGN §2.4 补"拼写检查"一节和 `--lt-spell` token | DESIGN |
| A21 | 通知没有规格；批注里的 @ 表达不了 | §8.12 通知规格；`mention` 事件带 `container` | `events.ts` |
| A22 | 全站在线状态没有契约 | `user.presence` 事件；`UserSummary.online/lastSeenAt` | `events.ts`、`types.ts` |
| A23 | LIVE 区需要的字段不全 | `PresenceUser` 补节编号、`lastInputAt`；`presence.project` 补 `projectName`、`topicId` | `events.ts`、`awareness.ts` |
| A24 | 频道交互：置顶消息、正在输入、话题解决、话题移动、文件夹、关注策略 | 前四项 v1 做；后两项和话题归档、每人置顶频道 v2 | `0000-init.sql` topics；`api.ts` #36、#90–#92 |
| A25 | 首页：跳到上次频道（本文）vs 最近会话表（DESIGN） | 最近会话表 | `api.ts` #94 |
| A26 | 历史快照默认间隔；改动的节；旧版本 zip / PDF；"当前"条目 | 60 s / 10 min；`CommitView.sections`；加 zip 端点；旧版本 PDF v2；"当前"先打快照再比较 | `types.ts`、`api.ts`、BINARY |
| A27 | 移动端范围 | Q7 默认：频道页响应式 + 论文只读（PDF、讨论两个 tab） | DESIGN §2.10 |
| A28 | 快捷键表两份；正向 SyncTeX 键在 macOS 是浏览器保留键 | DESIGN §6.3 为唯一表；正向 SyncTeX 不设默认键 | §8.5、§8.6 |
| A29 | 编辑器默认字号、远程光标、最近插入淡色底的数值 | 按 DESIGN（14 px、6×6 旗、名签 3 s、选区 22%/28%、淡色底 10%/16% × 三档） | `types.ts` EditorPrefs |
| A30 | DESIGN 需要的前端依赖不在冻结表里 | 加 `lucide-react`、`@floating-ui/react-dom`；中文字体用非可变的 Noto Sans SC（WP0.5 起改为系统中文字体优先、Noto 只作兜底并在首帧后加载，DESIGN §3.7） | §1.4 |
| A31 | 多个 feature 共用的 UI 组件没有归属 | WP0 交付完整清单；`AnchorQuoteCard` 归 WP2 | §11 WP0、§8.4 |
| A32 | 日志提示语言 | 中文（本文）；DESIGN 改 | DESIGN §4.13 |
| A33 | SyncTeX 可用性 | 本机已实测 tectonic 能产出 synctex；前端按 `build.artifacts` 判断 | DESIGN §2.4 |
| A34 | 管理员重置密码：一次性链接 vs 临时密码 | 临时密码（不新增 token 表） | DESIGN §2.9 |
| A35 | DESIGN 初稿缺少的界面：论文列表 / 新建 / 导入、论文设置对话框、`/settings` 的登录设备和个人词典、管理页的审计和 worker 只读信息 | DESIGN 补 §2.9、§2.11、§2.12，字段逐项对到 `ProjectSettings`、`SETTINGS_META`、#7–#11、#23 | — |
| A36 | 站点级 TikZ 缓存开关：DESIGN 初稿有，另一条评审意见认为"memoize 由文档自己加载，服务端关不掉"要删 | 保留：worker 现在会主动注入 memoize（§6.8），站点开关 `compile.memoize` 和项目开关 `memoize` 都有实际作用 | `settings.ts`、`0000-init.sql` projects.memoize |

---

## 1. 技术栈与版本

### 1.1 原则

1. 能用 Node 内置就不加依赖：`node:sqlite`、`node:crypto`（scrypt、sha256、随机 token）、`node:zlib`（synctex.gz）、`node:child_process`（git）、`node:worker_threads`（大 synctex 和大日志的解析）。
2. 能用系统二进制就不用库：git、bwrap、systemd-run、tectonic、TeX Live。
3. core 用 TS，worker 用 Rust，前端用 TS。core 直接运行 `.ts`，不需要构建；前端只有 Vite 一个构建步骤；worker 用 `cargo build --release`。
4. 版本锁定规则：npm 用 `--save-exact`，提交 `package-lock.json`；cargo 依赖写成 `"x.y"` 区间，提交 `Cargo.lock`。发布不满 14 天的版本锁到它的上一个补丁版本（下表已按这条规则选好）。
5. 版本号是 2026-10-14 从 `registry.npmjs.org/<pkg>/latest` 和 `crates.io/api/v1/crates` 读到的。沙箱里 npm 和 cargo 的 registry 可能连不上，WP0 第一步就请用户批准在沙箱外执行 `npm i` 和 `cargo fetch`（§12 R12）。

### 1.2 core 运行时依赖（`packages/server` + `packages/shared`，共 8 个）

| 包 | 版本 | 许可 | 用途 |
|---|---|---|---|
| `@hocuspocus/server` | 4.7.1 | MIT | Yjs 服务端（已对齐方案）；v4 用 Web 标准的 `Request/Headers`，要求 Node ≥ 22 |
| `yjs` | 13.6.33 | MIT | CRDT；服务端做持久化、`replaceText`、锚点游离检测 |
| `y-protocols` | 1.0.7 | MIT | Hocuspocus 的 peer 依赖 |
| `crossws` | 0.4.15 | MIT | `crossws/adapters/node`：把 `/collab` 挂到我们自己的 `http.Server` 上 |
| `hono` | 4.13.13 | MIT | 路由；`app.request()` 不监听端口也能测；自带 `streamSSE`、`parseBody` |
| `@hono/node-server` | 2.1.5 | MIT | 挂到 `node:http`；`serve-static` 托管前端 |
| `zod` | 4.6.7 | MIT | 请求体校验；schema 放在 shared，前端表单也复用 |
| `fflate` | 0.8.3 | MIT | zip 导入导出 |

测试专用：`packages/server` 的 devDependencies 有 `@hocuspocus/provider` 4.7.1（§9.2 `connectDoc` 用），不算这 8 个运行时依赖。`packages/shared/package.json` 声明 `"sideEffects": false`，前端打包时没用到的 shared 模块整个丢掉（§8.9）。

### 1.3 worker（`crates/labtex-worker`，Rust 1.96，edition 2024）

| crate | 版本（`Cargo.toml` 锁定 / `Cargo.lock` 实际） | 用途 |
|---|---|---|
| `tokio` | 1.53.1（1.53.2/1.53.3 不满 14 天）/ **1.53.3** | features `rt-multi-thread, macros, process, fs, io-util, net, signal, time, sync` |
| `axum` | 0.8.9 / 0.8.9 | HTTP API（`/v1/*`） |
| `serde` | 1.0.229（features `derive`）/ 1.0.229 | 协议类型 |
| `serde_json` | 1.0.151（1.0.152–154 不满 14 天）/ **1.0.154** | 协议与配置（JSON） |
| `libc` | 0.2.190 / 0.2.190 | `pre_exec` 里调用 `setrlimit`、`setpgid`、`prctl`、`write` |
| `sha2` | 0.11.0 / **0.11.1** | 格式缓存键、deps 摘要 |
| `flate2` | 1.1.10 / 1.1.10 | fake 引擎写 `output.synctex.gz` |
| `regex` | 1.13.1 / 1.13.1 | 导言区拆分、日志粗扫 |
| `tracing` / `tracing-subscriber` | 0.1.44 / 0.3.23（features `json, env-filter`）；同左 | JSON 行日志到 stdout（journald 收集） |
| `anyhow` / `thiserror` | 1.0.104 / 2.0.21；同左 | 错误处理 |
| dev：`tempfile` | 3.27.0 / 3.27.0 | 测试临时目录 |
| dev：`reqwest` | 0.13.5（`default-features = false, features = ["json"]`）/ 0.13.5 | HTTP 端到端测试 |

worker 不依赖 Yjs，也不依赖 git。`Cargo.toml` 里写的是 `^` 区间，断网时 cargo 解析到了本机缓存里较新的三个补丁版本（加粗），原因和回到锁定版本的命令见 §0.5 第 11 条。工具链：`rust-version = "1.96"`，不建 `rust-toolchain.toml`（同上）。

### 1.4 前端运行时（`packages/web`）

| 包 | 版本 | 许可 | 用途 |
|---|---|---|---|
| `react` / `react-dom` | 19.3.0 | MIT | UI |
| `wouter` | 3.13.0 | Unlicense | 路由（API 很小，见 §0.4） |
| `@tanstack/react-query` | 5.104.2 | MIT | 服务端数据缓存；事件 patch 缓存 |
| `zustand` | 5.0.15 | MIT | UI 状态与 live 状态（presence、编译、编辑器） |
| `react-resizable-panels` | 4.14.5 | MIT | 编辑页三栏和抽屉 |
| `@codemirror/state` / `view` / `language` / `commands` / `search` / `autocomplete` / `lint` | 6.7.6 / 6.43.14 / 6.13.1 / 6.11.1 / 6.7.2 / 6.20.3 / 6.9.7 | MIT | 编辑器。`lint` 装着但没有代码用它：编译错误的行标记由 WP9 用 `view` 自己画（§8.6，集成者决定 D1） |
| `@codemirror/merge` | 6.12.2 | MIT | 历史 diff 视图 |
| `@lezer/lr` / `@lezer/common` / `@lezer/highlight` | 1.4.11 / 1.5.3 / 1.2.5 | MIT | lezer-latex / lezer-bibtex 运行时 |
| `yjs` | 13.6.33 | MIT | 与服务端同版本 |
| `y-codemirror.next` | 0.3.6 | MIT | 已对齐方案 |
| `@hocuspocus/provider` | 4.7.1 | MIT | 一条 `HocuspocusProviderWebsocket` 承载所有文档 |
| `y-protocols` | 1.0.7 | MIT | `Awareness` 类型（`app/contracts.ts`）和 `FakeCollabSession`；原先只是 provider 的 peer 依赖，WP0 补了显式声明 |
| `y-indexeddb` | 9.0.12 | MIT | 每个文件 provider 配一个 `IndexeddbPersistence`：本地先渲染、断网关页不丢未同步的修改（REQUIREMENTS「部署与校外使用」第 2 条，§5.5）。WP0.5 加入（2026-10-14 追加） |
| `pdfjs-dist` | 6.4.299 | Apache-2.0 | `web/pdf_viewer.mjs` 加 `PDFViewer` |
| `markdown-it` | 15.0.2 | MIT | 消息渲染，`html: false` |
| `katex` | 0.19.0 | MIT | 消息里的 `$…$` / `$$…$$` |
| `nspell` / `dictionary-en` | 2.1.5 / 4.0.0 | MIT / MIT AND BSD | 拼写检查，放在 Web Worker 里 |
| `@fontsource-variable/inter` | 5.3.0 | OFL-1.1 | UI 西文 |
| `@fontsource-variable/jetbrains-mono` | 5.3.0 | OFL-1.1 | 编辑器等宽字体（代替 Overleaf 字体栈里的专有字体 Monaco） |
| `@fontsource/noto-sans-sc` | 5.3.1 | OFL-1.1 | UI 中文的**兜底**字体（非可变字体，字体族名 `"Noto Sans SC"`）。只引 400、600 两个字重；按 `unicode-range` 分片（每个字重约 100 片，浏览器只下载用到的，WP0 已核实）。系统中文字体排在它前面（DESIGN §3.7）；它的 `@font-face` 不进入口 CSS：`app/styles/fonts-cjk.css` 单独成块，`app/fonts.ts` 在首帧之后、空闲时动态 import，并且只在没有自带中文字体的平台（实际是没装 CJK 字体的 Linux 桌面）加载；字体文件不内联成 base64（§8.9） |
| `lucide-react` | 1.57.0 | ISC | 图标（DESIGN §3.7）；WP0 当天按 §1.1 第 4 条选定 |
| `@floating-ui/react-dom` | 2.1.9 | MIT | 菜单、悬停卡、tooltip 的定位（`right-start` 等，DESIGN §2.2、§4.3）；同上 |

emoji 选择器不加依赖：v1 只有 4 个预设反应（DESIGN §2.3）加一份约 200 个常用 emoji 的静态 JSON，放在 `web/src/features/channels/emoji.json`（WP2）。

### 1.5 开发依赖（根 `package.json`）

| 包 | 版本 | 说明 |
|---|---|---|
| `typescript` | 7.0.2 | 只跑 `tsc --noEmit`。**UNVERIFIED**：TS 7（Go 实现）对 `erasableSyntaxOnly`、`verbatimModuleSyntax` 的支持；不行就退回 `typescript@6.0.3` |
| `vite` / `@vitejs/plugin-react` | 8.3.4 / 6.1.2 | 前端构建 |
| `vitest` | 5.0.4 | 单元和集成测试，跑在 Node `^24` |
| `happy-dom` | 21.0.1 | web 单测的 DOM |
| `@playwright/test` | 1.64.0 | 安装时设 `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`，用本机 `/usr/bin/google-chrome-stable`（150）。**UNVERIFIED**：两者的 CDP 兼容性 |
| `@lezer/generator` | 1.8.1 | 生成语法 |
| `@types/react` / `@types/react-dom` | 19.3.0 / 19.3.0 | |
| `@types/node` | 24.19.2 | 和运行时一致，不用 26.x |
| `@types/markdown-it` | 14.2.0 | |
| `@testing-library/react` / `@testing-library/dom` | 16.3.3 / 10.4.2 | web 的组件测试（happy-dom） |

### 1.6 系统二进制

| 二进制 | 版本 | 用途 |
|---|---|---|
| node | 24.x（本机 24.16.0） | core |
| git | ≥ 2.32（本机 2.56）；2.32 起才认 `GIT_CONFIG_GLOBAL`（§7.1） | 历史 |
| bubblewrap | ≥ 0.11（本机 0.13.0）；需要 `--disable-userns`、`--overlay-src/--tmp-overlay`、`--size`。0.11 这个下限是 **UNVERIFIED**，以 `labtex-worker selftest` 的实测结果为准 | 沙箱 |
| systemd-run | 本机 systemd | `systemd-run` 限制器模式，以及开发时为 worker 申请委派 cgroup |
| TeX Live 2026 scheme-full | 生产，`/usr/local/texlive/2026` | `latexmk`、`pdflatex`、`xelatex`、`lualatex`、`mylatexformat.ltx`、`memoize`；**UNVERIFIED**（本机没有） |
| tectonic | 0.17.0（`/usr/bin/tectonic`） | 开发和真实编译测试 |

### 1.7 前端框架为什么选 React

1. 要照抄的 Overleaf 前端就是 React（`services/web/frontend/js/features/*`）。outline、review panel（卡片定位 `position-items.ts`）、日志列表、pdf-preview 的组件拆法可以逐个对照移植，许可 AGPL-3.0。
2. 9 个 agent 并行、彼此不互审时，React 的出错率比 Solid 低得多。Solid 的典型坑（解构 props 丢失响应性、`<For>` 和 `map` 混用）在这种情况下风险最高。
3. 性能敏感的 CodeMirror 6 和 pdf.js 本来就是命令式库，挂在 ref 上，和框架快慢无关。
4. React 多出约 40 KB gzip，在公网部署下也只占入口的一小部分（入口 JS br 约 90 KB，§8.9 的体积预算）。

---

## 2. 仓库布局与文件归属

### 2.1 目录树（`[WPn]` = 唯一 owner；一个路径只能有一个 owner）

```
labtex/
├── package.json                  [WP0] npm workspaces = ["packages/*"]；scripts 见 §9.1
├── package-lock.json             [WP0] 依赖由 WP0 一次装齐，其他 WP 不改
├── Cargo.toml  Cargo.lock        [WP0] [workspace] members = ["crates/*"]；不建 rust-toolchain.toml，工具链下限是 crate 的 rust-version = "1.96"（§0.5 第 11 条）
├── tsconfig.base.json            [WP0]
├── tsconfig.json                 [WP0] solution：references shared / server / web / e2e / tools，`npm run typecheck` = `tsc -b`
├── tsconfig.tools.json           [WP0] 检查 vitest.config.ts、playwright.config.ts、packages/web/vite.config.ts（带 Node 类型）
│                                       各项目的 tsBuildInfoFile 都写到 node_modules/.cache/tsbuild/，源码树里不留 *.tsbuildinfo
├── vitest.config.ts              [WP0] projects: shared(node) / server(node) / web(happy-dom)
├── playwright.config.ts          [WP10]
├── labtex.dev.json               [WP0] core 开发配置（§10.4）
├── worker.dev.json               [WP0] worker 开发配置（engine: "tectonic"）
├── scripts/
│   ├── dev.mjs                   [WP0] 同时起 core(--watch)、vite、worker（`systemd-run --user --scope -p Delegate=yes cargo run -p labtex-worker -- serve`），零依赖
│   ├── precompress.mjs           [WP0] 给 dist 里的 js/mjs/css/svg/json/html/wasm 写 .br / .zst / .gz（零依赖，§8.9）；`build:web` 在 vite build 之后调用
│   ├── warm-tectonic.mjs         [WP5] 在沙箱外联网把 fixtures/tex/* 各编一遍，预热 tectonic 缓存；第二遍按 `labtex-worker tectonic-argv`
│   │                                   打印的沙箱 argv 在沙箱里 --only-cached 复核（§6.8）
│   ├── gen-grammar.mjs           [WP7] lezer-generator → latex.mjs / latex.terms.mjs / bibtex.mjs（生成物提交进仓库）
│   └── ci.sh                     [WP10] typecheck → test（vitest）→ worker（cargo test）→ build（build:web）→ budget（§11 WP10）
│                                       → e2e-fake（全部 spec）→ e2e-worker（smoke，Rust worker）
├── fixtures/
│   ├── protocol/                 [WP0] worker 协议样例 JSON（§6.6），TS 与 Rust 双方的契约测试都读它
│   └── tex/                      [WP0] 内容见 §9.7（minimal / refs-bib / multi-file / error / xelatex-fonts / zh-ctex / includeonly /
│                                       memoize-tikz / eps / fake-directives / fake-symlink）；WP4、WP5 只读不改
├── deploy/                       [WP10] labtex-core.service, labtex-worker.service, Caddyfile, core.example.json,
│   │                                    worker.example.json, texlive.profile, Dockerfile.core, Dockerfile.worker, compose.yaml, RUNBOOK.md,
│   │                                    nftables.conf, sysctl-labtex.conf（§10.0）, apparmor-bwrap（Ubuntu 24.04 放行 bwrap）,
│   │                                    labtex（/usr/local/bin/labtex 包装脚本）, labtex-backup.{service,timer,sh}（§10.6）,
│   │                                    docker/core.json, docker/worker.json.in, Dockerfile.{core,worker}.dockerignore
│   └── latexmkrc                 [WP5]
├── e2e/
│   ├── tsconfig.json             [WP0] 继承 base，加 DOM lib 和 Node 类型；各 WP 的 spec 自动纳入 `tsc -b`
│   ├── harness/                  [WP10] 全局 setup：临时 dataDir、种子用户、runner 选择（fake / worker / tectonic / texlive）。WP0 先交付最小版本
│   │                                    （§9.6），WP10 在其上扩展
│   ├── smoke.spec.ts             [WP10]
│   ├── auth/ [WP1]   channels/ [WP2]   projects/ [WP3]   history/ [WP6]      各 spec 打 @integration 标签（§11.0）
│   ├── editor/ [WP7] comments/ [WP8]   compile/ [WP9]
├── crates/
│   └── labtex-worker/
│       ├── Cargo.toml            [WP0] 依赖一次写齐（§1.3）
│       ├── src/protocol.rs       [WP0] 冻结：§6.6 的 serde 类型
│       ├── src/**（其余）         [WP5] WP0 先放桩：main.rs 的 `serve` 返回 501
│       └── tests/                [WP5]
└── packages/
    ├── shared/                   @labtex/shared（前后端共用；运行时只依赖 zod；package.json 声明 "sideEffects": false）
    │   └── src/
    │       ├── index.ts          [WP0] re-export
    │       ├── types.ts          [WP0] 领域类型（§4.7）
    │       ├── api.ts            [WP0] 路由类型表 Api（§4.6）
    │       ├── routes.ts         [WP0] 路由键拆分与路径参数校验（BUILD_ID_RE、GIT_SHA_RE；server 的 route()、web 的 api()、测试夹具共用）
    │       ├── schemas.ts        [WP0] zod 请求体 schema（每个 Api 键一个）
    │       ├── netq.ts           [WP0] 连接质量：NetPing / NetPong、NET_PING_*、netQuality()、GET /api/admin/net 的类型（§5.5、§4.4 #102）
    │       ├── anchors.ts        [WP0] reattachCollapsedQuote()：收拢的锚点紧挨原文时重新挂上（web 的 anchors.ts 与 WP8 的 detach.ts 共用，§8.7）
    │       ├── events.ts         [WP0] ServerEvent 联合（§5.6）
    │       ├── awareness.ts      [WP0] FileAwareness / ProjectPresenceState / RecentEdit（§5.3）
    │       ├── permissions.ts    [WP0] 角色、动作、矩阵、can()（§4.3；不 import settings.ts，两项缺省值是字面量 CAN_DEFAULTS）
    │       ├── docnames.ts       [WP0] file: / presence: 文档名
    │       ├── paths.ts          [WP0] 路径规范化与校验、保留名、git 存不了的段（isGitDirName）、文本扩展名表（§3.4）
    │       ├── compile.ts        [WP0] 编译相关类型（§6.2）
    │       ├── worker-protocol.ts[WP0] worker 协议类型 + zod（§6.6）
    │       ├── settings.ts       [WP0] RuntimeSettings 默认值与 zod（§10.5）
    │       ├── errors.ts         [WP0] ErrorCode、HttpError
    │       ├── colors.ts         [WP0] awarenessColors(colorIndex)、pickColorIndex()（§8.11）
    │       ├── sections.ts       [WP0] extractSections(text)、numberSections(items)、findAppendix(text)：轻量的节标题提取与编号，
    │       │                           `\appendix` 用同一次扫描找（WP6 写快照、WP7 的大纲和节编号共用，§7.4、§5.3、§8.5）
    │       ├── constants.ts      [WP0] MESSAGE_DOM_LIMIT = 400、MESSAGE_PAGE_SIZE = 50、TYPING_TTL_MS = 5000 等跨模块常量
    │       └── latex/            [WP4] log-parser.ts、bib-log-parser.ts（移植 Overleaf，AGPL-3.0）
    ├── server/
    │   └── src/
    │       ├── main.ts           [WP0] 组合根：按依赖顺序构造服务、挂路由、listen（之后不再改）
    │       ├── contracts.ts      [WP0] 跨模块服务接口（§2.3）
    │       ├── log.ts            [WP0] JSON 行日志
    │       ├── config/           [WP0] 启动配置、SettingsStore
    │       ├── db/               [WP0] db.ts、migrate.ts、repos/messages.ts、migrations/0000-init.sql
    │       │   └── migrations/   各 WP 只能新增自己号段的文件：WPn → `0n00-*.sql`…`0n99-*.sql`，WP10 → `1000-*`…`1099-*`
    │       │                     现有：0000-init、0200-topic-participants（WP2，§3.4 话题参与者）、0300-wp3-files-autoincrement、0400-compile-episodes、0401-compiles-view、0800/0801（WP8 索引）
    │       ├── http/             [WP0] app.ts、route.ts（route()；测试用的 testRoutes() 只在 /api/__test/ 下，§4.5）、errors.ts、
    │       │                           middleware（session/csrf/origin）、range.ts、static.ts（预压缩变体；*.map、/.vite/* 一律 404，§8.9）、
    │       │                           client-ip.ts（clientIp / clientIpOf，§4.1）、body-limit.ts（全局请求体上限，§4.5）
    │       ├── netq/             [WP0] NetStatsService 的内存实现 InMemoryNetStats、GET /api/admin/net（§2.3、§4.4 #102）
    │       ├── access/           [WP0] AccessService；redact.ts（redactMessage，以及 presence 汇总的唯一过滤 presenceForViewer，§5.7）
    │       ├── events/           [WP0] EventHub（SSE、重放缓冲）
    │       ├── storage/          [WP0] BlobStore（§2.3），WP2/WP3/WP4/WP6 共用
    │       ├── testing/          [WP0] startTestServer、fakes.ts、factories.ts、permissions.ts（权限表驱动框架，§9.2）、
    │       │                           worker-process.ts（测试和 e2e 的 worker 绑端口 0，§9.2）、verbatim-blocks.test.ts（§2.2 第 3 条）
    │       ├── auth/             [WP1]
    │       ├── channels/         [WP2]
    │       ├── projects/         [WP3] 项目、成员、文件 API、zip
    │       ├── collab/           [WP3] hocuspocus.ts、docs.ts（DocService）、presence.ts
    │       ├── compile/          [WP4] scheduler、autotrigger、cachekey、worker-client、fake-worker、buildstore、synctex/、episodes、routes
    │       ├── history/          [WP6]
    │       ├── comments/         [WP8]
    │       └── cli/              [WP10] `labtex admin:create | user:create | backup | restore | backup:prune | verify | doctor`（§10.6）；
    │                                   bundle-budget.ts（CI 体积预算，§11 WP10）
    └── web/
        ├── index.html  vite.config.ts            [WP0] 两个入口（index.html、src/sw.ts → /sw.js），§8.9
        └── src/
            ├── main.tsx          [WP0]
            ├── sw.ts             [WP0] 应用外壳 Service Worker（§8.9）
            ├── app/              [WP0] router.tsx、layout/、api.ts、sse.ts、query.ts（含缓存持久化）、kv.ts（IndexedDB 键值）、net.ts（网络变化）、
            │                           netping.ts（NetPing 循环）、fonts.ts（延迟加载中文字体）、sw/（routing.ts、client.ts）、
            │                           contracts.ts、registry.ts、anchors.ts、testids.ts、links.ts（§8.1 的链接与查询参数）、
            │                           stores/session.ts、stores/net.ts（连接质量）、browser-keys.ts（几个 feature 共用的浏览器存储名，§8.3）、
            │                           local-edits.ts（"刚在本地编辑过"的信号，§8.6）、
            │                           notify.ts（§8.12）、ui/（完整清单见 §11 WP0 第 8 条，另加 ConnectionIndicator）、
            │                           styles/tokens.css（= DESIGN §3.11 逐字）、styles/fonts-cjk.css
            └── features/
                ├── auth/         [WP1] Login / InviteAccept / Settings / Admin / InviteDialog（含 InviteLinkSection）
                ├── channels/     [WP2] HomePage（最近会话）/ ChannelSidebar / LivePapers / TopicList / MessageList / Composer / Search /
                │                       ProjectChatPanel / QuoteToChannelDialog / AnchorQuoteCard / emoji.json
                ├── projects/     [WP3] ProjectList / NewProject / ProjectPage（编辑页布局、菜单栏、窄屏只读模式）/ FileTree /
                │                       CollabSessionImpl / ProjectSettings / ShareDialog / ProjectSearchPanel
                ├── history/      [WP6] HistoryPage / DiffView / RestoreDialog
                ├── editor/       [WP7] EditorPane / lang-latex / lang-bibtex / outline / presence / follow / recent-edits / spelling / EditorBusImpl
                ├── comments/     [WP8] ReviewPanel / 批注装饰扩展 / AddCommentTooltip
                └── pdf/          [WP9] PdfPane / CompileButton / LogsPane / synctex 交互 / IncludeOnlyMenu
```

### 2.2 并行纪律（保证互不沟通也能合并）

1. **路径独占**：只改自己名下的路径。WP0 交付时给每个模块建好**桩文件**，导出名和签名定死（实现为空或抛 `NotImplemented`），之后由对应 WP 填实现。
2. **依赖冻结**：WP0 一次装齐 §1 的 npm 和 cargo 依赖。其他 WP 不改 `package.json`、`package-lock.json`、`Cargo.toml`、`Cargo.lock`。真缺依赖时追加写进 `docs/contract-changes.md`（只许追加），由集成者处理。
3. **契约冻结**：`packages/shared/src/*`（`latex/` 除外）、`server/src/contracts.ts`、`web/src/app/contracts.ts`、`crates/labtex-worker/src/protocol.rs`、`fixtures/protocol/*`、`db/migrations/0000-init.sql` 归 WP0，冻结后其他 WP 不改。需要新类型时在自己目录里写 `local-types.ts`，并在交付说明里列出。
   - **代码块与文件逐字节一致**：本文标"原样落地 / 逐字 / 定稿"的代码块（§2.3、§3.3、§4.6、§4.7、§5.2、§5.3、§5.5、§5.6、§6.2、§6.6、§8.4、§8.10、§8.11、§9.6、§10.5，以及部署文件：§6.8 的 `deploy/latexmkrc`、§10.0 的 `deploy/nftables.conf` 与 `deploy/sysctl-labtex.conf`、§10.1 的两个 unit 和 `deploy/Caddyfile`）和 DESIGN §3.11，都是对应文件里**一段连续的原文**，逐字节相同；文件开头的说明注释和 import 可以不在块里。实现由文件给出、本文只列签名的函数和常量，写在标"签名"的单独代码块或正文里，不参与比对。契约变更（`docs/contract-changes.md`）落进文件后，集成者把代码块同步成文件的样子，而不是反过来。`packages/server/src/testing/verbatim-blocks.test.ts`（`npm test`，server 项目）逐块比对这 23 个代码块（按所在小节、代码语言和第一行定位，行号可以变），哪块和文件不一致就失败并指出第一处不同；新增逐字块时在它的 `BLOCKS` 表里加一行。
4. **数据库增量**：要加列或加表，在 `db/migrations/` 新建**自己号段**的文件（例如 `0300-wp3-file-etag.sql`）。迁移按文件名字典序执行，每个文件一个事务，记入 `schema_migrations`（迁移器在每个文件的事务里重查它，两个进程同时迁移不会重跑）。迁移在开着外键的 `BEGIN IMMEDIATE` 事务里执行，文件里的 `PRAGMA foreign_keys = OFF` 不生效，SQLite 文档的 12 步重建表会在 `DROP TABLE` 时按 `ON DELETE CASCADE` 删光子表：所以含 `DROP TABLE` 或 `PRAGMA foreign_keys` 的迁移文件必须以注释行 `-- labtex: foreign-keys-off` 开头，否则迁移器拒绝执行；声明了的文件在事务外关外键，提交前跑 `PRAGMA foreign_key_check`（有违例就回滚），之后重新打开外键。
5. **组合点只有两个**：`server/src/main.ts` 和 `web/src/app/router.tsx`，都由 WP0 写好后不再改。它们只 import 各模块入口文件里固定的导出名（§2.4）。
6. **跨模块调用一律走接口**：服务端走 `contracts.ts`，前端走 `app/contracts.ts` 和注册表。测试用 `testing/fakes.ts` 里的假实现。
7. **代码约定**：
   - TS 只用 ESM；相对导入写 `.ts` 后缀；打开 `erasableSyntaxOnly`（不用 `enum`、`namespace`、参数属性）和 `verbatimModuleSyntax`（类型导入写 `import type`）。
   - 时间一律是 `number` 毫秒；ID 一律是 `number`（SQLite rowid），只有 `buildId` 是字符串。
   - 服务端错误抛 `HttpError(code, message, details?)`。
   - Rust：`cargo clippy -- -D warnings` 必须通过；`unsafe` 只允许出现在 `sandbox/preexec.rs`。
8. **交付说明**：每个 WP 交付时附一份 `docs/wp/<WPn>.md`（只能新建这一个文件），写明对契约的偏离和新增的本地类型。
9. **UI 数值以 DESIGN.md 为准**：做界面的 WP（WP1–WP3、WP6–WP9）的尺寸、颜色、字号、动效、文案和快捷键一律取 DESIGN.md；组件只引用 `--lt-*` token（例外只有作用域变量 `--u`、`--o`、`--o-top`，以及几个带 `--lt-` 前缀、不在 `tokens.css` 里的作用域变量：`--lt-toast-bottom`（有底部输入框的页面设，DESIGN §4.16）、`--lt-stack-bg`（头像叠放的描边环取容器底色，DESIGN §4.4）、`--lt-half-leading`（编辑器容器按字号和行高算出，DESIGN §2.5）、`--lt-ws-fab-preview` / `--lt-ws-fab-canvas`（工作区"展开讨论"按钮给 PDF 窗格顶部的横条让位，WP3 的 `workspace.css`，DESIGN §2.4））。本文里出现的 UI 数值只作说明，与 DESIGN 不一致时以 DESIGN 为准。DESIGN 某个元素在附录 D 里找不到数据来源时，不实现，记进交付说明。

### 2.3 服务端跨模块接口（`packages/server/src/contracts.ts`，WP0 定稿）

下面是文件从第一行 import 起的全文。WP0 和 WP0.5 的增量（全部是新增成员或可选参数，原有名字和签名不变）在文件里标着 "WP0 addition" / "WP0 change" / "WP0.5 addition"，来历见 `docs/contract-changes.md`：`BootConfig` 由 `config/boot.ts` 的 zod schema 推导（§10.4）；`requireChannel` 的 `ctx.ownTopic`（频道矩阵里 member 的 `topic.manage` 只限自己建的话题）；`Audience` 的 `'topic'`（话题里的消息一律用它，论文话题自动并上项目受众；`'channel'` 只是频道受众）；`EventHub.onPresence`（WP1 据此发 `user.presence`、写 `last_seen_at`）；`Sessions.refresh`（改名、改色、改站点角色后丢掉 LRU 条目）；`redactMessage` 另外裁剪论文话题系统行里的论文内容；`NetStatsService` 与 `Deps.netStats`（§5.5 的连接质量样本）。

```ts
import type * as Y from 'yjs';
import type * as T from '@labtex/shared';
import type * as W from '@labtex/shared/worker-protocol';
import type { BootConfig } from './config/boot.ts';

export type { BootConfig };

export interface Deps {
  config: BootConfig;          // config/（§10.4）
  settings: SettingsStore;     // config/：管理员可调参数，热更新
  db: Db;                      // db/
  blobs: BlobStore;            // storage/
  access: AccessService;       // access/
  events: EventHub;            // events/
  sessions: Sessions;          // http/session.ts
  messages: MessageRepo;       // db/repos/messages.ts（WP2 与 WP8 共用一张表）
  auth: AuthService;           // WP1
  channels: ChannelService;    // WP2
  projects: ProjectService;    // WP3
  docs: DocService;            // WP3
  presence: PresenceService;   // WP3
  collab: CollabAdmin;         // WP3
  compile: CompileService;     // WP4
  history: HistoryService;     // WP6
  comments: CommentService;    // WP8
  netStats: NetStatsService;   // WP0.5 addition — netq/：连接质量样本（WP3 在 onStateless 里 record，管理端读）
}

// ---------- 基础设施（WP0 实现） ----------
export type SqlParam = string | number | bigint | null | Uint8Array;
export interface Db {
  get<R>(sql: string, ...p: SqlParam[]): R | undefined;
  all<R>(sql: string, ...p: SqlParam[]): R[];
  run(sql: string, ...p: SqlParam[]): { changes: number; lastInsertRowid: number };
  tx<R>(fn: () => R): R;                       // BEGIN IMMEDIATE … COMMIT / ROLLBACK；嵌套时用 SAVEPOINT
}

export interface SettingsStore {
  get(): T.RuntimeSettings;
  patch(p: T.DeepPartial<T.RuntimeSettings>, by: number): T.RuntimeSettings;   // zod 校验；写 audit_log
  onChange(cb: (s: T.RuntimeSettings) => void): () => void;
}

export interface BlobStore {                   // $dataDir/blobs/<h0h1>/<h2h3>/<sha256hex>，只写一次，文件权限 0440
  put(bytes: Uint8Array, opts?: { mime?: string; durable?: boolean }): Promise<{ hash: string; size: number }>;
  // durable=true 时 upsert blobs 表（二进制文件、附件）；false 时只写文件（编译用的文本快照），已存在则 utimes 刷新 mtime
  has(hash: string): boolean;
  path(hash: string): string;
  read(hash: string): Promise<Buffer>;
  gc(isReferenced: (hash: string) => boolean, minAgeMs: number): Promise<{ removed: number; bytes: number }>;
}

export interface AccessService {
  projectRole(userId: number, projectId: number): T.ProjectRole | null;
  requireProject(userId: number, projectId: number, action: T.ProjectAction): T.ProjectRole; // 无角色 → 404；角色不够 → 403
  channelAccess(userId: number, channelId: number): { canRead: boolean; isMember: boolean; role: T.ChannelRole | null };
  requireChannel(userId: number, channelId: number, action: T.ChannelAction,
                 ctx?: { ownTopic?: boolean }): void;   // WP0 addition: ctx.ownTopic decides the 'own' cell of topic.manage
  topicAccess(userId: number, topicId: number): { canRead: boolean; canPost: boolean };   // 论文话题另有项目角色这条路（§4.3）
  usersForProject(projectId: number): number[];          // 事件扇出用（显式成员 ∪ 频道派生 ∪ 站点管理员），带缓存
  usersForChannel(channelId: number): number[] | 'all';  // 公开频道 = 'all'（EventHub 解析时排除 guest，§4.3）
  invalidate(scope: { projectId?: number; channelId?: number; userId?: number }): void;
}

export type Audience =
  | { kind: 'users'; userIds: number[] }
  | { kind: 'project'; projectId: number }
  | { kind: 'channel'; channelId: number }               // WP0 change: 频道受众（不含项目受众）。话题里的消息一律用 { kind: 'topic', topicId }
  | { kind: 'projectAndChannel'; projectId: number }       // presence 汇总：项目受众 ∪ 项目所在频道受众，按接收者裁剪（§5.7）
  | { kind: 'topic'; topicId: number }                     // WP0 addition: 话题所在频道的受众；论文话题再并上项目受众（§4.3、§5.6）
  | { kind: 'all' };                                       // 全部未禁用的非 guest 用户
export interface PublishOptions {
  /** 按接收者裁剪：返回 null = 不发给他；返回改写后的事件 = 发改写版。回放缓冲存原事件，补发时同样逐人执行（§5.6） */
  redact?: (userId: number) => T.ServerEvent | null;
}
export interface EventHub {
  readonly epoch: number;                                // 进程启动时刻（ms）：SSE hello 与 GET /api/auth/me 带同一个值（§5.6）
  publish(ev: T.ServerEvent, audience: Audience, opts?: PublishOptions): void;
  closeSession(sessionId: number): void;
  connectedUserIds(): number[];                          // user.presence 用（§5.6）
  /** WP0 addition: online=true when a user's first SSE connection opens; online=false when the last one has been
   *  closed for 30 s with no new connection (§5.6 user.presence). WP1 publishes the event and writes last_seen_at. */
  onPresence(cb: (userId: number, online: boolean) => void): () => void;
}

export interface Sessions {                              // WP0：中间件、WS 鉴权、测试夹具都要用
  create(userId: number, meta: { userAgent: string | null; ip: string | null }): { token: string; sessionId: number };
  lookup(token: string): SessionInfo | null;             // sha256(token) 查表；内存 LRU 60 s / 500 条（键 = token 哈希，另维护 userId → Set<哈希>）；顺带滑动续期
  destroy(sessionId: number): void;                      // 同步删 LRU 条目；同时调用 events.closeSession 和 collab.disconnectSession
  destroyAllForUser(userId: number, exceptSessionId?: number): void;   // 同步删该用户全部 LRU 条目（禁用、改密、重置密码都走这里）
  /** WP0 addition: forget the user's cached SessionInfo (display name, colour, site role changed) without ending sessions. */
  refresh(userId: number): void;
}
export interface SessionInfo { sessionId: number; userId: number; user: T.UserSummary }

export interface NewMessageRow {
  container: T.MessageContainer; authorId: number | null; kind: T.MessageKind; body: string;
  anchor?: T.TextAnchor; system?: T.SystemEvent; systemKey?: string; replyToId?: number;
  clientNonce?: string; mentions?: number[]; attachmentIds?: number[];
  promotedThreadId?: number;                             // 从批注提升来的 quote 消息（§3.4）
}
export interface PageQuery { before?: number; after?: number; around?: number; limit: number }
// around = 目标消息 + 它之前的 floor(limit/2) 条 + 之后的其余条数
export type MessagePage = { messages: T.Message[]; hasMoreBefore: boolean; hasMoreAfter: boolean };
export interface MessageRepo {                           // 只管 SQL：不含权限、裁剪和事件（由调用方负责）
  insert(m: NewMessageRow): T.Message;                   // 同一事务里维护 topics/threads 计数、messages.channel_id 冗余列，绑定附件；nonce 重复时返回已有那条
  get(id: number): T.Message | null;
  bySystemKey(key: string): T.Message | null;
  listByTopic(topicId: number, q: PageQuery): MessagePage;
  listByChannel(channelId: number, q: PageQuery): MessagePage;   // "全部消息"时间线：走 messages_channel 索引
  listQuotes(projectId: number, fileId?: number): T.Message[];   // kind='quote' 且锚点指向该项目（表达式索引）
  listByThread(threadId: number): T.Message[];
  update(id: number, patch: { body?: string; system?: T.SystemEvent; deletedAt?: number; editedAt?: number;
                              anchorState?: T.AnchorState; anchor?: T.TextAnchor }): T.Message;
  moveToThread(id: number, threadId: number): T.Message; // topic_id、channel_id → NULL，thread_id → threadId
  retargetTopic(topicId: number, channelId: number): void;       // 话题换频道：UPDATE messages SET channel_id=? WHERE topic_id=?
  toggleReaction(id: number, userId: number, emoji: string): T.Message;
}
/** 读者没有该项目 project.read 时，序列化前裁剪。实现在 `access/redact.ts`（WP0），HTTP 响应（#37、#46、#47、#89、#93、#98）和 SSE 都用它：
 *  quote 消息的 anchor 置 quotedText=''、pathHint=''、section=null、lineHint=0、redacted=true；promotedThread=null；
 *  compile_failed 系统事件去掉 firstError。签名：
 *  redactMessage(m: T.Message, canReadProject: (projectId: number) => boolean): T.Message */
// WP0 addition: redactMessage also clears compile_failed.mainPath, comments_digest.sections and the names in
// history_restored.paths (same kind of paper content, in system lines of the paper topic).

/** WP0.5 addition: one ping's measurements as the client reported them (@labtex/shared netq.ts). */
export interface NetSample { rtt: number | null; dlKbps: number | null }
/** WP0.5 addition: connection-quality samples per user, in memory (nothing survives a restart). */
export interface NetStatsService {
  /** WP3 calls this for every NetPing on a presence document (Hocuspocus onStateless), with `at` = Date.now().
   *  Invalid numbers count as null; a sample with neither value is ignored. */
  record(userId: number, sample: NetSample, at: number): void;
  /** Per-user aggregate of the samples in (now − windowMs, now]; windowMs is capped at 7 days. */
  stats(windowMs: number, now: number): T.NetStatsResponse;
}

// ---------- 业务模块 ----------
export interface AuthService {                           // WP1
  bootstrapIfEmpty(): string | null;                     // 用户表为空时生成管理员邀请 URL 并返回
  /** phase two（§7.6）：个人访问令牌是谁的。不存在、已吊销、用户已禁用 → null；同一 IP 一分钟内猜错 10 次后抛 rate_limited。
   *  顺带更新 last_used_at（每个令牌每分钟最多写一次） */
  verifyAccessToken(secret: string, ip: string | null): TokenInfo | null;
}
export interface TokenInfo { tokenId: number; userId: number; user: T.UserSummary; scopes: T.TokenScope[] }   // phase two

export interface ChannelService {                        // WP2
  addMember(channelId: number, userId: number, role: T.ChannelRole, by: number): void;  // 只升不降
  generalTopicId(channelId: number): number;              // 每个频道恰好一个 kind='general' 的话题（建频道时同一事务里建）
  ensureProjectTopic(projectId: number, channelId: number, title: string, by: number): number; // 返回 topicId（kind='paper'）
  renameProjectTopic(projectId: number, title: string): void;
  /** 论文换频道（WP3 的 PATCH channelId 在同一事务里调用）：UPDATE topics.channel_id、messages.retargetTopic，
   *  两个频道各发一条 topic_moved，发 topic.upsert 和两条 channel.upsert */
  moveProjectTopic(projectId: number, toChannelId: number, by: number): void;
  postSystem(topicId: number, ev: T.SystemEvent, systemKey?: string): T.Message;        // 发 message.created
  upsertSystem(systemKey: string, topicId: number, ev: T.SystemEvent): T.Message;       // 有则原位更新（发 message.updated），无则新建
  publishMessageUpdated(messageId: number): void;         // 重新序列化（含 promotedThread、anchorState）并按读者裁剪后发 message.updated；WP8 用
  publishMessageCreated(messageId: number): void;         // 别的模块经 MessageRepo 插入的话题消息（WP8 的 promote）：按读者裁剪发 message.created，再发 topic.upsert；不发 mention
}

export interface ProjectService {                        // WP3
  get(projectId: number): T.ProjectRow | null;
  addMember(projectId: number, userId: number, role: Exclude<T.ProjectRole, 'owner'>, by: number): void; // 检查 maxCollaboratorsPerProject（只计显式成员）；只升不降
  topicIdOf(projectId: number): number | null;
  pathOf(fileId: number): { projectId: number; path: string; kind: T.FileKind } | null;
}

export interface SnapshotFile {
  fileId: number; path: string; kind: 'text' | 'binary';
  hash: string;           // sha256 hex（文本按 UTF-8 字节）
  size: number;
  text?: string;          // kind=text
}
export interface ProjectSnapshot { projectId: number; takenAt: number; mainPath: string | null; files: SnapshotFile[] }  // 不含 folder
export type ChangeOrigin = { userId: number | null; reason: 'edit' | 'restore' | 'upload' | 'import' | 'tree' | 'push' | 'agent' };  // phase two: push、agent
export interface DocService {                            // WP3
  getText(fileId: number): string;                       // 已加载的 Y.Doc 优先；否则 doc_state.text（有未合并的 doc_updates 时先重放）
  getProjectSnapshot(projectId: number): ProjectSnapshot; // 同步执行：同一个 tick 内取完，保证各文件一致
  ensureBlobs(s: ProjectSnapshot): Promise<void>;         // 把文本写成非持久 blob（BlobStore.put durable=false）
  readBytes(f: SnapshotFile): Promise<Buffer>;
  replaceText(fileId: number, text: string, origin: ChangeOrigin): Promise<{ changed: boolean }>; // 逐行 diff（Myers；超界时用唯一行锚点），每段改动单独删+插，未改动的行保留原 item
  /** phase two：只在当前全文仍等于 `expected` 时替换（检查和写入在同一个事务里）；否则什么都不改，返回 stale。
   *  git push 与 MCP 先读、再算、再写，中间有人打字时用它重算，不会把别人刚打的字覆盖掉 */
  replaceTextIf(fileId: number, expected: string, text: string, origin: ChangeOrigin): Promise<{ changed: boolean; stale: boolean }>;
  writeFile(projectId: number, path: string,
            content: { kind: 'text'; text: string } | { kind: 'binary'; bytes: Uint8Array; mime: string | null },
            origin: ChangeOrigin): Promise<T.FileEntry>;  // 不存在就创建
  deleteFile(fileId: number, origin: ChangeOrigin): Promise<number[]>;   // 返回被删的 id（文件夹含子树）
  moveFile(fileId: number, newPath: string, origin: ChangeOrigin): T.FileEntry[];  // phase two：改名或移动（文件夹连同子树），返回路径变了的条目
  onProjectChanged(cb: (ev: { projectId: number; fileId: number | null; userId: number | null; kind: 'edit' | 'tree'; chars: number;
                              reason: ChangeOrigin['reason'] /* phase two；编辑器里的输入是 'edit' */ }) => void): () => void;
  onDocStored(cb: (ev: { projectId: number; fileId: number; doc: Y.Doc; text: string }) => void): () => void;  // 批注游离检测用
}
export interface PresenceService {                       // WP3
  get(projectId: number): T.PresenceUser[];
  /** §5.7 唯一的过滤与裁剪（SSE 的 presence.project 与 GET /api/live 共用）：有项目角色 → 全部 users；没有角色但能读频道 → users = null；
   *  否则、论文已删除或没有论文话题 → null */
  forViewer(viewerId: number, projectId: number): T.ProjectPresence | null;
  activeProjectIds(): number[];
  pdfViewerCount(projectId: number): number;
  onChanged(cb: (projectId: number, pdfViewers: { before: number; after: number }) => void): () => void;
}
export interface CollabAdmin {                           // WP3
  disconnectUser(projectId: number | null, userId: number): void;  // 角色变化后客户端重连，拿到新的 readOnly
  disconnectSession(sessionId: number): void;
  closeFile(fileId: number): void;                       // 文件删除时
  shutdown(): Promise<void>;                             // flush 所有挂起的 onStoreDocument
}

export interface CompileService {                        // WP4
  // manual 默认 mode='chain'（先 fast 再 full，§6.4）；auto 的 mode 由 project.fast_pass 决定；userId 是请求人，auto 时是最近一次改动的人
  request(r: { projectId: number; userId: number | null; trigger: 'manual' | 'auto'; mode?: T.CompileMode; force?: boolean }): T.CompileAccepted;
  stop(projectId: number, userId: number): void;
  status(projectId: number): { build: T.BuildView | null; job: T.CompileJobView | null; state: T.CompileStateView };
  queueView(): Promise<T.CompileQueueView>;
  clearCache(projectId: number): Promise<void>;          // worker 删热目录（格式候选跨项目共享，不删）；compiles 行保留
  artifactPath(projectId: number, buildId: string, name: T.ArtifactName): string | null;
  synctexCode(projectId: number, buildId: string, q: { fileId: number; line: number; column?: number }): Promise<T.PdfPosition[]>;
  synctexPdf(projectId: number, buildId: string, q: { page: number; h: number; v: number }): Promise<T.CodeLocation | null>;
  purge(projectId: number): Promise<void>;               // 项目物理删除时：删 builds 目录、通知 worker
  shutdown(): Promise<void>;                             // 不再接新作业，取消运行中的作业
}

export interface WorkerPort {                            // WP4 提供两个实现：worker-client.ts（HTTP → Rust）与 fake-worker.ts（进程内）
  health(): Promise<W.WorkerHealth>;
  run(req: W.JobRequest, signal: AbortSignal): Promise<W.JobResult>;      // abort → POST /v1/jobs/:jobId/cancel
  format(req: W.FormatRequest, signal: AbortSignal): Promise<W.FormatResult>;
  dropProject(projectId: number): Promise<void>;
}

export interface HistoryService {                        // WP6
  snapshot(projectId: number, trigger: T.SnapshotTrigger, opts?: { label?: string; by?: number }): Promise<T.CommitView | null>;
  /** 建引用消息或批注时调用：history_state.dirty_since 非空就先打一个 'anchor' 快照；返回此后的 head sha（项目还没有快照时为 null） */
  ensureSnapshot(projectId: number): Promise<string | null>;
  purge(projectId: number): Promise<void>;
  shutdown(): Promise<void>;                             // 给所有脏项目做 shutdown 快照（总预算 20 s）
}

export interface CommentService {                        // WP8
  createFromMessage(messageId: number, by: number): T.CommentThread;   // WP2 的 "转为批注" 端点调用
  // phase two（MCP，§7.7）：#64、#66、#67 背后的同一份实现；调用方先查好 comment.read / comment.write
  list(userId: number, projectId: number, q: { status?: 'open' | 'resolved' | 'all'; fileId?: number }): T.CommentThread[];
  reply(userId: number, threadId: number, req: { body: string; clientNonce: string }): { message: T.Message; ignoredMentions: number[] };
  patch(userId: number, role: T.ProjectRole, threadId: number, req: { resolved?: boolean; anchor?: T.AnchorInput }): T.CommentThread;
}
```

`main.ts` 的构造顺序：`config → db(migrate) → settings → blobs → events → access → sessions → messages → netStats → auth → channels → projects → docs/presence/collab → comments → compile → history → http app → listen → attachCollab(server)`。`netStats`（`InMemoryNetStats`，`server/src/netq/`）排在所有业务模块之前，WP3 的 `createCollab(deps)` 构造时就能拿到；`ServiceOverrides.netStats` 可以替换它。存在循环引用时，先把 `deps` 对象传进去，再逐个赋值（晚绑定）。

几条实现层面的约定（不在类型里，WP0 的实现和测试已覆盖）：

- **`redactMessage`**（`access/redact.ts`）裁剪的完整清单：quote 消息的 `anchor`（`quotedText=''`、`pathHint=''`、`section=null`、`lineHint=0`、`redacted=true`）、`promotedThread=null`；系统事件里 `compile_failed.firstError` 置 null、`compile_failed.mainPath` → `''`、`comments_digest.sections` → `[]`、`history_restored.paths` 里每个路径 → `''`（保留个数，"把 2 个文件恢复到 a1b2c3d"仍然成立；`paths: null` 表示整篇论文，不变）。`version_labeled.label` 不裁剪。`needsRedaction` 对这三种系统事件返回 true。原因：不是 guest 的人能读公开频道里的论文话题而没有 `project.read`，这些字段和 quote 的 `pathHint`、`section` 是同一类信息。DESIGN §4.8 的系统行在字段缺失时省掉对应部分。
- **集成时的增量**（2026-10-18，contract-changes "Integration · contract changes applied by the server integration"）：`ChannelService.publishMessageCreated(messageId)` 是别的模块经 `MessageRepo` 插入话题消息之后的唯一出口：WP2 按读者裁剪发 `message.created`，再发 `topic.upsert`，不发 `mention`；WP8 的"提升到频道"（`comments/service.ts promote`）插入 quote 消息后调用它，自己不再发事件（D3）。`PresenceService.forViewer(viewerId, projectId)` 见 §5.7（D2）。`EventHub.epoch` 是事件序号的纪元，WP1 直接读它。`clearCache` 只删 worker 的热目录（格式候选跨项目共享，不删），`compiles` 行保留。
- **`NetStatsService`**（`netq/stats.ts`）：每个用户一个环形缓冲（最多 2000 个样本，丢弃 7 天前的），只在内存里，core 重启后清空；`record` 把非有限或负数当 null，两项都是 null 的样本忽略。`stats(windowMs, now)` 取窗口 `(now − windowMs, now]` 内的全部样本，`windowMs` 夹到 [0, 7 天]；百分位按最近秩线性插值（Hyndman–Fan type 7，即 numpy 默认），秩用整数算，只算非 null 值；窗口内没有样本的用户不出现，按 userId 升序。要长期留存（按小时汇总落库）时由 WP1 / WP10 另加迁移。

### 2.4 各模块入口的固定导出名（WP0 先放桩）

| 文件 | 导出 |
|---|---|
| `server/src/auth/index.ts` | `createAuth(deps): AuthService`、`authRoutes(app, deps)` |
| `server/src/channels/index.ts` | `createChannels(deps): ChannelService`、`channelRoutes(app, deps)` |
| `server/src/projects/index.ts` | `createProjects(deps): ProjectService`、`projectRoutes(app, deps)` |
| `server/src/collab/index.ts` | `createCollab(deps): { docs: DocService; presence: PresenceService; collab: CollabAdmin; attachCollab(server: http.Server): void }` |
| `server/src/compile/index.ts` | `createCompile(deps, worker: WorkerPort): CompileService`、`createWorkerPort(deps): WorkerPort`、`compileRoutes(app, deps)` |
| `server/src/history/index.ts` | `createHistory(deps): HistoryService`、`historyRoutes(app, deps)` |
| `server/src/comments/index.ts` | `createComments(deps): CommentService`、`commentRoutes(app, deps)` |
| `server/src/mcp/index.ts`（第二阶段） | `mcpRoutes(app, deps)`：§7.7 的 MCP 端点；`main.ts` 在 `historyRoutes` 之后挂载，这是 WP0 之后唯一加进组合根的一行 |
| `server/src/cli/main.ts` | 可执行入口（WP10） |
| `server/src/netq/index.ts`（WP0，不是桩） | `InMemoryNetStats`（`NetStatsService` 实现）、`netStatsRoutes(app)`（由 `createApp` 注册，不经 `main.ts`） |
| `web/src/features/*/index.ts` | 见 §8.4 |

---

## 3. 数据模型

### 3.1 磁盘布局

```
$dataDir/                                 core 的数据根；默认 /var/lib/labtex，开发时 ./.data
├── labtex.db  (-wal, -shm)               唯一的 SQLite 文件（0600，属主 labtex）。core 启动时 process.umask(0o077)；db.ts 在库文件不存在时先
│                                         fs.openSync(path, 'a', 0o600) 建空文件再交给 SQLite 打开，-wal/-shm 沿用主库权限
├── blobs/<h0h1>/<h2h3>/<sha256>          内容寻址，只写一次不再改。目录 2750 labtex:labtex，文件 0440（写 tmp → fsync → chmod → rename），worker 通过组权限只读
│                                         持久 blob（blobs 表有行）= 二进制文件、消息附件
│                                         临时 blob（无行）= 编译时写出的文本快照；GC 规则见 §3.4
├── builds/<projectId>/<buildId>/         编译产物（§6.12）；目录 2770 labtex:labtex，文件 0660。core 的 umask 是 0077，所以它在这里新建目录和文件时
│                                         显式 chmod；worker 用 UMask 0007（worker 写 .tmp，core 写 log.json/meta.json 后 rename 定稿）
├── git/<projectId>.git/                  每个项目一个裸仓库（§7），0700
├── git-home/                             git 子进程的 HOME（隔离宿主的 ~/.gitconfig）
└── tmp/                                  zip 导入解压、备份中间文件，0700
除 blobs/ 和 builds/ 外，$dataDir 下的一切对 labtex 组都不可读；labtex doctor 检查这一点。worker 的 unit 另用
TemporaryFileSystem= 把数据目录遮成只读的空 tmpfs、只绑回 blobs/ 和 builds/（§10.1），selftest 第 8 项在生产 unit 里看不到别的文件。

worker 一侧（labtex-worker 独占，§6.7）：
$workRoot/   （tmpfs，默认 /var/lib/labtex-work，8 GiB）
├── projects/<projectId>/src/             沙箱里的 /work：源文件 + aux/bbl/toc/fdb_latexmk/memoize 产物
├── projects/<projectId>/state.json       已同步文件的 {path: hash}、stamps（写入后的 size + mtime）、epsFailed、engineImpl、compiler、
│                                         mainPath、killed
├── projects/<projectId>/aux-good/        上次正常结束后的 aux 快照
└── fmtbuild/<uuid>/                      格式 dump 用的硬链接副本（用完即删）
$cacheRoot/  （磁盘，默认 /var/cache/labtex-worker）
├── fmt/<engineImpl>/<baseKey>-[p<projectId>-]<deps8>/   preamble.fmt、deps.json、status.json、dump.log（带 p<id> 的只给该项目用，§6.11）
└── texmf-var-seed/                       预热好的 TEXMFVAR（luaotfload 缓存）和 cache/fontconfig（XDG_CACHE_HOME），沙箱里以 overlay 只读挂载（§10.1）
```

### 3.2 Y.Doc 结构（常量在 `shared/awareness.ts`）

| 名称 | 类型 | 内容 |
|---|---|---|
| `YDOC_TEXT = 'content'` | `Y.Text` | 文件全文 |
| `YDOC_RECENT = 'recent'` | `Y.Array<RecentEdit>` | 最近 N 分钟的插入区间，用来画"别人最近插入的文字淡色底"（§5.3）。写在文档里，所以后来才打开文件的人也能看到 |

### 3.3 完整 schema（`packages/server/src/db/migrations/0000-init.sql`，WP0 原样落盘）

每条连接打开时执行（`db.ts`）：

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

迁移器自己建表 `schema_migrations(name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at INTEGER NOT NULL) STRICT`。迁移按文件名字典序执行，每个文件一个事务；已执行过的文件如果内容变了（sha256 不同），拒绝启动；`schema_migrations` 里有本地没有的文件（库被更新的版本迁移过）同样拒绝启动，错误里列出这些文件并指向 RUNBOOK 附录 B.1，紧急时 `LABTEX_ALLOW_NEWER_SCHEMA=1` 只警告（§10.6）。

```sql
-------------------------------------------------------------------- 用户与会话
CREATE TABLE users (
  id                   INTEGER PRIMARY KEY,
  username             TEXT NOT NULL UNIQUE COLLATE NOCASE
                       CHECK (length(username) BETWEEN 2 AND 32),           -- 应用层再校验 ^[a-z0-9][a-z0-9_.-]*$
  display_name         TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 64),
  email                TEXT,                                                 -- 可空；只用于 git 作者邮箱与展示
  password_hash        TEXT NOT NULL,                                        -- 'scrypt$16384$8$1$<salt b64>$<hash b64>'
  site_role            TEXT NOT NULL DEFAULT 'member' CHECK (site_role IN ('admin','member','guest')),   -- guest：经项目或频道邀请注册的组外人员（§4.3）
  color_index          INTEGER NOT NULL CHECK (color_index BETWEEN 0 AND 7),  -- DESIGN §3.4 的 8 个色号；注册时缺省取使用人数最少的色号，平局取最小
  editor_prefs         TEXT NOT NULL DEFAULT '{}',                           -- JSON EditorPrefs
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0,1)),
  disabled_at          INTEGER,
  created_at           INTEGER NOT NULL,
  last_seen_at         INTEGER
) STRICT;

CREATE TABLE sessions (
  id            INTEGER PRIMARY KEY,
  token_hash    BLOB NOT NULL UNIQUE,                 -- sha256(token)；token 只在 cookie 里
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER NOT NULL,                     -- 最多每小时写一次
  expires_at    INTEGER NOT NULL,                     -- 滑动 30 天
  user_agent    TEXT,
  ip            TEXT
) STRICT;
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE access_tokens (                          -- 第二阶段：git clone 个人令牌；表先建好
  id            INTEGER PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  token_hash    BLOB NOT NULL UNIQUE,
  scopes        TEXT NOT NULL DEFAULT '["git:read"]',
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  revoked_at    INTEGER
) STRICT;

CREATE TABLE user_dictionary (
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  word     TEXT NOT NULL CHECK (length(word) BETWEEN 1 AND 64),
  PRIMARY KEY (user_id, word)
) STRICT, WITHOUT ROWID;

-------------------------------------------------------------------- 频道 / 话题
CREATE TABLE channels (
  id           INTEGER PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE CHECK (length(slug) BETWEEN 1 AND 48),  -- ^[a-z0-9][a-z0-9-]*$
  name         TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  description  TEXT NOT NULL DEFAULT '',
  visibility   TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','private')),
  position     INTEGER NOT NULL DEFAULT 0,
  created_by   INTEGER NOT NULL REFERENCES users(id),
  created_at   INTEGER NOT NULL,
  archived_at  INTEGER
) STRICT;

CREATE TABLE channel_members (
  channel_id  INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  notify      TEXT NOT NULL DEFAULT 'mentions' CHECK (notify IN ('all','mentions','none')),
  joined_at   INTEGER NOT NULL,
  PRIMARY KEY (channel_id, user_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX channel_members_user ON channel_members(user_id);

CREATE TABLE topics (
  id                 INTEGER PRIMARY KEY,
  channel_id         INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL DEFAULT 'discussion' CHECK (kind IN ('general','paper','discussion')),
  title              TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  project_id         INTEGER UNIQUE REFERENCES projects(id) ON DELETE SET NULL,  -- 论文话题：一篇论文一个（物理删除项目前 GC 先把话题改成 discussion，§3.4）
  pinned             INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1)),
  pinned_message_id  INTEGER REFERENCES messages(id) ON DELETE SET NULL,          -- 话题置顶消息（置顶条）
  created_by         INTEGER REFERENCES users(id),
  created_at         INTEGER NOT NULL,
  last_message_id    INTEGER,
  last_message_at    INTEGER,
  message_count      INTEGER NOT NULL DEFAULT 0,
  closed_at          INTEGER,                                                    -- 已关闭：不能再发言
  resolved_at        INTEGER,                                                    -- 已解决：仍可发言，列表里进"已解决"分组
  CHECK ((kind = 'paper') = (project_id IS NOT NULL)),
  CHECK (kind <> 'general' OR (closed_at IS NULL AND resolved_at IS NULL))
) STRICT;
CREATE INDEX topics_channel_activity ON topics(channel_id, pinned DESC, last_message_at DESC);
CREATE UNIQUE INDEX topics_general ON topics(channel_id) WHERE kind = 'general';

CREATE TABLE topic_reads (
  user_id               INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  topic_id              INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  last_read_message_id  INTEGER NOT NULL,
  PRIMARY KEY (user_id, topic_id)
) STRICT, WITHOUT ROWID;

-------------------------------------------------------------------- 项目 / 文件 / 协同文档
CREATE TABLE projects (
  id                 INTEGER PRIMARY KEY,
  name               TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  channel_id         INTEGER NOT NULL REFERENCES channels(id) ON DELETE RESTRICT,  -- 论文必须属于频道；频道只能归档，不能删
  channel_role       TEXT NOT NULL DEFAULT 'editor' CHECK (channel_role IN ('none','viewer','commenter','editor')),
  main_file_id       INTEGER REFERENCES files(id) ON DELETE SET NULL,
  compiler           TEXT NOT NULL DEFAULT 'pdflatex' CHECK (compiler IN ('pdflatex','xelatex','lualatex')),
  shell_escape       TEXT NOT NULL DEFAULT 'off' CHECK (shell_escape IN ('off','restricted','full')),   -- REQUIREMENTS：默认关
  auto_compile       INTEGER NOT NULL DEFAULT 1 CHECK (auto_compile IN (0,1)),
  format_cache       INTEGER NOT NULL DEFAULT 1 CHECK (format_cache IN (0,1)),
  fast_pass          INTEGER NOT NULL DEFAULT 1 CHECK (fast_pass IN (0,1)),
  memoize            INTEGER NOT NULL DEFAULT 1 CHECK (memoize IN (0,1)),          -- worker 注入 memoize 做 TikZ 缓存（§6.8）
  include_only       TEXT CHECK (include_only IS NULL OR (json_valid(include_only) AND json_type(include_only) = 'array')),  -- fast 档的 \includeonly 列表（JSON string[]），NULL = 不用
  include_only_by    INTEGER REFERENCES users(id),                                 -- 最近一次设置 include_only 的人（提示条"张三设置"）
  compile_timeout_ms INTEGER CHECK (compile_timeout_ms IS NULL OR compile_timeout_ms >= 500),   -- NULL = 站点默认；上限 settings.compile.maxProjectTimeoutMs
  spell_lang         TEXT NOT NULL DEFAULT 'en' CHECK (spell_lang IN ('en','off')),
  created_by         INTEGER NOT NULL REFERENCES users(id),
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  last_activity_at   INTEGER NOT NULL,
  archived_at        INTEGER,
  deleted_at         INTEGER                                  -- 软删除；7 天后 GC 物理删除
) STRICT;
CREATE INDEX projects_channel ON projects(channel_id) WHERE deleted_at IS NULL;

CREATE TABLE project_members (
  project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('owner','editor','commenter','viewer')),
  added_by    INTEGER REFERENCES users(id),
  added_at    INTEGER NOT NULL,
  PRIMARY KEY (project_id, user_id)
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX project_single_owner ON project_members(project_id) WHERE role = 'owner';
CREATE INDEX project_members_user ON project_members(user_id);

CREATE TABLE blobs (                                         -- 持久 blob（二进制文件、附件）；编译用的临时文本 blob 只有文件、没有行
  hash        TEXT PRIMARY KEY CHECK (length(hash) = 64),    -- sha256 hex；文件在 $dataDir/blobs/<h0h1>/<h2h3>/<hash>
  size        INTEGER NOT NULL,
  mime        TEXT,
  created_at  INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE files (
  id            INTEGER PRIMARY KEY,
  project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path          TEXT NOT NULL CHECK (path <> '' AND substr(path,1,1) <> '/' AND instr(path,'//') = 0),
  kind          TEXT NOT NULL CHECK (kind IN ('text','binary','folder')),
  blob_hash     TEXT REFERENCES blobs(hash),                 -- 仅 binary
  content_hash  TEXT,                                        -- text：最近一次 store 的 sha256(UTF-8)；binary：= blob_hash；folder：NULL
  size          INTEGER NOT NULL DEFAULT 0,
  created_by    INTEGER REFERENCES users(id),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (project_id, path),
  CHECK ((kind = 'binary') = (blob_hash IS NOT NULL)),
  CHECK (kind <> 'folder' OR content_hash IS NULL)
) STRICT;
CREATE INDEX files_blob ON files(blob_hash) WHERE blob_hash IS NOT NULL;

CREATE TABLE doc_state (                                     -- 文本文件的 Yjs 合并点
  file_id     INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  ystate      BLOB NOT NULL,                                 -- Y.encodeStateAsUpdate(doc)
  text        TEXT NOT NULL,                                 -- getText('content').toString()
  text_hash   TEXT NOT NULL,                                 -- sha256 hex
  last_seq    INTEGER NOT NULL DEFAULT 0,                    -- 已并入 ystate 的最大 doc_updates.seq
  updated_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE doc_updates (                                   -- 追加日志：每个入站 Yjs update 同步写入（崩溃不丢字）
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  payload     BLOB NOT NULL,                                 -- Yjs update v1
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL, -- NULL = 系统（恢复/导入/上传覆盖）
  created_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX doc_updates_file ON doc_updates(file_id, seq);

-------------------------------------------------------------------- 批注线程 + 消息（共用一张消息表）
CREATE TABLE comment_threads (
  id                   INTEGER PRIMARY KEY,
  project_id           INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file_id              INTEGER REFERENCES files(id) ON DELETE SET NULL,   -- 文件被删 → NULL → 游离
  anchor_from          BLOB NOT NULL,                       -- Y.encodeRelativePosition(from)，assoc 0
  anchor_to            BLOB NOT NULL,                       -- Y.encodeRelativePosition(to)，assoc -1
  quoted_text          TEXT NOT NULL CHECK (length(quoted_text) <= 4000),
  line_hint            INTEGER NOT NULL CHECK (line_hint >= 1),
  path_hint            TEXT NOT NULL,
  detached_at          INTEGER,                             -- 服务端在 onStoreDocument 后双向判定：from >= to 或解析失败 → 设；又能解析 → 清（§8.7）
  snapshot_sha         TEXT CHECK (snapshot_sha IS NULL OR length(snapshot_sha) = 40),  -- 创建时 history.ensureSnapshot 的结果（"查看快照"）
  created_by           INTEGER NOT NULL REFERENCES users(id),
  created_at           INTEGER NOT NULL,
  resolved_at          INTEGER,
  resolved_by          INTEGER REFERENCES users(id),
  promoted_message_id  INTEGER REFERENCES messages(id) ON DELETE SET NULL,  -- 提升到频道后生成的那条 quote 消息（最近一次）
  origin_message_id    INTEGER,                             -- 由频道引用消息转来时的原消息 id（消息已被移入本线程）
  last_message_at      INTEGER NOT NULL,
  message_count        INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX comment_threads_project ON comment_threads(project_id, resolved_at, file_id);

CREATE TABLE messages (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,    -- 单调递增：分页游标、未读计数
  topic_id            INTEGER REFERENCES topics(id) ON DELETE CASCADE,
  channel_id          INTEGER REFERENCES channels(id) ON DELETE CASCADE,   -- 冗余：= 所在话题的 channel_id；"全部消息"时间线用；话题换频道时一起改
  thread_id           INTEGER REFERENCES comment_threads(id) ON DELETE CASCADE,
  author_id           INTEGER REFERENCES users(id),         -- system 为 NULL
  kind                TEXT NOT NULL CHECK (kind IN ('text','quote','system')),
  body                TEXT NOT NULL DEFAULT '' CHECK (length(body) <= 16384),   -- Markdown 子集
  anchor              TEXT,                                 -- kind=quote：JSON TextAnchor
  anchor_state        TEXT CHECK (anchor_state IN ('ok','modified','detached')), -- kind=quote：服务端在 store 后判定（§8.7）
  system              TEXT,                                 -- kind=system：JSON SystemEvent
  system_key          TEXT UNIQUE,                          -- 可原位更新的系统卡片幂等键，如 'compile_failed:12:1760430000000'
  reply_to_id         INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  promoted_thread_id  INTEGER REFERENCES comment_threads(id) ON DELETE SET NULL,  -- 由批注"提升到频道"生成的 quote 消息
  client_nonce        TEXT,
  created_at          INTEGER NOT NULL,
  edited_at           INTEGER,
  deleted_at          INTEGER,                              -- 软删除：body 置 ''，保留占位
  CHECK ((topic_id IS NULL) <> (thread_id IS NULL)),
  CHECK ((topic_id IS NULL) = (channel_id IS NULL)),
  CHECK ((kind = 'quote')  = (anchor IS NOT NULL)),
  CHECK (kind = 'quote' OR anchor_state IS NULL),
  CHECK ((kind = 'system') = (system IS NOT NULL)),
  CHECK ((kind = 'system') = (author_id IS NULL)),
  CHECK (kind <> 'system' OR topic_id IS NOT NULL),
  CHECK (system_key IS NULL OR kind = 'system'),
  CHECK (promoted_thread_id IS NULL OR (kind = 'quote' AND topic_id IS NOT NULL))
) STRICT;
CREATE INDEX messages_topic   ON messages(topic_id, id)   WHERE topic_id   IS NOT NULL;
CREATE INDEX messages_channel ON messages(channel_id, id) WHERE channel_id IS NOT NULL;
CREATE INDEX messages_thread  ON messages(thread_id, id)  WHERE thread_id  IS NOT NULL;
CREATE UNIQUE INDEX messages_nonce ON messages(author_id, client_nonce) WHERE client_nonce IS NOT NULL;
-- 引用消息按项目 / 文件查找（页边"来自频道"、store 后的锚点判定）；查询必须逐字使用同一个表达式
CREATE INDEX messages_quote_project ON messages(json_extract(anchor, '$.projectId')) WHERE kind = 'quote';
CREATE INDEX messages_quote_file    ON messages(json_extract(anchor, '$.fileId'))    WHERE kind = 'quote';

CREATE TABLE message_reactions (
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji       TEXT NOT NULL CHECK (length(emoji) BETWEEN 1 AND 16),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
) STRICT, WITHOUT ROWID;

CREATE TABLE message_mentions (
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, user_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX message_mentions_user ON message_mentions(user_id, message_id);

CREATE TABLE message_attachments (
  id           INTEGER PRIMARY KEY,
  message_id   INTEGER REFERENCES messages(id) ON DELETE CASCADE,   -- 上传后、发送前为 NULL；24h 未绑定由 GC 删除
  blob_hash    TEXT NOT NULL REFERENCES blobs(hash),
  filename     TEXT NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
  mime         TEXT NOT NULL,
  size         INTEGER NOT NULL,
  width        INTEGER,
  height       INTEGER,
  uploaded_by  INTEGER NOT NULL REFERENCES users(id),
  created_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX message_attachments_message ON message_attachments(message_id);

-- 全文搜索：trigram 分词支持中文子串（查询 ≥3 字符；1–2 字符退回 LIKE + LIMIT 200）
CREATE VIRTUAL TABLE messages_fts USING fts5(body, content='messages', content_rowid='id', tokenize='trigram');
CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
END;
CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
END;
CREATE TRIGGER messages_fts_au AFTER UPDATE OF body ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
  INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
END;

-------------------------------------------------------------------- 邀请
CREATE TABLE invites (
  id          INTEGER PRIMARY KEY,
  token_hash  BLOB NOT NULL UNIQUE,                         -- sha256(token)；token = 32 字节随机数的 base64url；明文只在创建响应里出现一次
  kind        TEXT NOT NULL CHECK (kind IN ('site','channel','project')),
  channel_id  INTEGER REFERENCES channels(id) ON DELETE CASCADE,
  project_id  INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  role        TEXT NOT NULL,
  note        TEXT,
  max_uses    INTEGER CHECK (max_uses IS NULL OR max_uses >= 1),   -- NULL = 不限
  use_count   INTEGER NOT NULL DEFAULT 0,
  expires_at  INTEGER NOT NULL,
  created_by  INTEGER NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  revoked_at  INTEGER,
  CHECK (max_uses IS NULL OR use_count <= max_uses),
  CHECK (
    (kind = 'site'    AND channel_id IS NULL     AND project_id IS NULL     AND role IN ('admin','member')) OR
    (kind = 'channel' AND channel_id IS NOT NULL AND project_id IS NULL     AND role IN ('admin','member')) OR
    (kind = 'project' AND project_id IS NOT NULL AND channel_id IS NULL     AND role IN ('editor','commenter','viewer'))
  )
) STRICT;
CREATE INDEX invites_channel ON invites(channel_id) WHERE channel_id IS NOT NULL;
CREATE INDEX invites_project ON invites(project_id) WHERE project_id IS NOT NULL;

CREATE TABLE invite_uses (
  invite_id  INTEGER NOT NULL REFERENCES invites(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  used_at    INTEGER NOT NULL,
  PRIMARY KEY (invite_id, user_id)
) STRICT, WITHOUT ROWID;

-------------------------------------------------------------------- 编译记录
CREATE TABLE compiles (
  id              INTEGER PRIMARY KEY,
  project_id      INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  build_id        TEXT NOT NULL UNIQUE,                     -- '<ms base36>-<4 位 base36 随机>'，按时间排序
  cache_key       TEXT NOT NULL,                            -- §6.3
  stage           TEXT NOT NULL CHECK (stage IN ('fast','full')),
  trigger         TEXT NOT NULL CHECK (trigger IN ('manual','auto','background')),
  requested_by    TEXT NOT NULL DEFAULT '[]',               -- JSON number[]
  engine          TEXT NOT NULL,                            -- engineImpl：'texlive-2026' | 'tectonic-0.17.0' | 'fake-1'
  compiler        TEXT NOT NULL CHECK (compiler IN ('pdflatex','xelatex','lualatex')),
  main_path       TEXT NOT NULL,
  format_state    TEXT NOT NULL CHECK (format_state IN ('used','missing','failed','fallback','disabled','unsupported')),
  cold_start      INTEGER NOT NULL DEFAULT 0 CHECK (cold_start IN (0,1)),
  outcome         TEXT NOT NULL CHECK (outcome IN ('ok','errors','failed','timeout','cancelled','internal')),
  outcome_reason  TEXT,                                     -- 'oom' | 'preempted' | 'worker_down' | ...
  has_pdf         INTEGER NOT NULL CHECK (has_pdf IN (0,1)),
  error_count     INTEGER NOT NULL DEFAULT 0,
  warning_count   INTEGER NOT NULL DEFAULT 0,
  pdf_size        INTEGER,
  queued_at       INTEGER NOT NULL,
  started_at      INTEGER NOT NULL,
  finished_at     INTEGER NOT NULL,
  timings         TEXT NOT NULL DEFAULT '{}',               -- JSON JobTimings
  artifacts       TEXT NOT NULL DEFAULT '[]'                -- JSON ArtifactName[]；产物被清理后置 '[]'
) STRICT;
CREATE INDEX compiles_project ON compiles(project_id, id DESC);
CREATE INDEX compiles_key ON compiles(project_id, cache_key);

-------------------------------------------------------------------- git 快照索引
CREATE TABLE history_commits (
  project_id     INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sha            TEXT NOT NULL CHECK (length(sha) = 40),
  parent_sha     TEXT,
  author_id      INTEGER REFERENCES users(id),
  coauthor_ids   TEXT NOT NULL DEFAULT '[]',
  trigger        TEXT NOT NULL CHECK (trigger IN ('idle','interval','manual','pre-restore','restore','import','shutdown','anchor')),
  label          TEXT,
  message        TEXT NOT NULL,
  sections       TEXT NOT NULL DEFAULT '[]',               -- JSON string[]：改动涉及的节，如 ["3.2 Setup","4 Results"]（§7.4）
  files_changed  INTEGER NOT NULL,
  additions      INTEGER NOT NULL,
  deletions      INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (project_id, sha)
) STRICT, WITHOUT ROWID;
CREATE INDEX history_commits_time ON history_commits(project_id, created_at DESC);

CREATE TABLE history_state (
  project_id      INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  head_sha        TEXT,
  tree_files      TEXT NOT NULL DEFAULT '{}',              -- JSON {path: gitBlobSha1}
  dirty_since     INTEGER,
  last_change_at  INTEGER,
  dirty_authors   TEXT NOT NULL DEFAULT '{}'               -- JSON {userId: 权重(字符数)}，每 10s 落盘
) STRICT;

-------------------------------------------------------------------- 设置与审计
CREATE TABLE settings (
  key         TEXT PRIMARY KEY,                            -- 只有一行：'runtime'
  value       TEXT NOT NULL,                               -- JSON RuntimeSettings（完整对象）
  updated_by  INTEGER REFERENCES users(id),
  updated_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE audit_log (
  id       INTEGER PRIMARY KEY,
  user_id  INTEGER REFERENCES users(id),
  action   TEXT NOT NULL,
  target   TEXT,
  data     TEXT,
  at       INTEGER NOT NULL
) STRICT;
CREATE INDEX audit_log_at ON audit_log(at DESC);
```

### 3.4 语义说明

- **外键有环**：`topics.project_id → projects`、`topics.pinned_message_id → messages`、`projects.channel_id → channels`、`projects.main_file_id → files`、`comment_threads.promoted_message_id → messages`、`messages.thread_id / promoted_thread_id → comment_threads`。SQLite 在执行语句时检查外键，只要插入顺序对就没问题：先插 project，再插 file，最后 `UPDATE projects SET main_file_id`。
- **`files.id` 永不复用**：WP3 的迁移 `0300-wp3-files-autoincrement.sql` 把 `files.id` 改成 `INTEGER PRIMARY KEY AUTOINCREMENT`（§3.3 的 0000 块不改，它已执行过）。浏览器的本地副本按 file id 存（§5.5），引用消息的锚点带 `fileId`，id 复用会把一篇论文的本地状态并进另一篇的新文件。
- **话题参与者**（WP2 的迁移 `0200-topic-participants.sql`，final review 2026-10-19）：表 `topic_participants(topic_id, user_id, posted, live)`（`WITHOUT ROWID`，主键 `(topic_id, user_id)`），每个（话题，作者）记发过几条（`posted`，含已删除的）和其中没删的几条（`live`）。三个 `messages` 上的触发器（`topic_participants_ai` / `_ad` / `_au`：插入、硬删除和级联、`topic_id` / `author_id` / `deleted_at` 的更新——软删除、恢复、转为批注都走这里）维护它，迁移时从历史回填；计数降到 0 不删行，话题自己的级联删除它们。`Topic.participantCount` = `live > 0` 的行数，#94 的 `participated` = 有 `posted > 0` 的行；`participantIds` 每个参与者一次索引查找（`messages_topic_author`）。同一迁移还建了 `messages_topic_time(topic_id, created_at)`，供上面的未读数用。
- **话题种类**：每个频道恰好一个 `kind='general'` 的话题（`POST /api/channels` 在同一事务里建，标题固定"一般"，不能改名、关闭、解决或移动）；`kind='paper'` 与 `project_id` 一一对应（CHECK 保证）；用户新建的是 `discussion`。没选话题就发的消息、频道邀请的 `member_joined` 都落到"一般"。
- **频道冗余列**：`messages.channel_id` = 所在话题的频道（线程消息为 NULL），由 `MessageRepo.insert` 写入；话题换频道时 `retargetTopic` 一起改；转为批注时置 NULL。"全部消息"时间线（#89）只按它分页。
- **文本文件的事实来源**：live 内容在 Hocuspocus 内存里的 Y.Doc；持久化分两层（robust D3）：
  - `doc_updates`：`onChange` 里**同步**插入，WAL 下进程崩溃不丢；
  - `doc_state`：`onStoreDocument`（防抖 2 s，最长 10 s）里合并，`last_seq` 记录合并点，同一事务里删除 `seq <= last_seq` 的日志行。
  - 加载：`ystate`，再按 `seq` 顺序 apply 所有 `seq > last_seq` 的日志行。
  - `files.content_hash/size` 在 store 时同步更新。
- **文本与二进制的判定**（`shared/paths.ts`）：扩展名在白名单内 `{tex bib sty cls bst bbx cbx dbx lbx def cfg clo fd ldf ltx dtx ins txt md tikz pgf csv dat json yml yaml Rnw lua latexmkrc}`、是合法 UTF-8、不含 NUL、大小 ≤ `limits.maxTextFileMb`（默认 4 MiB），三条都满足才是 `text`，否则是 `binary`。
- **路径规则**（`shared/paths.ts`）：
  - 相对路径，NFC 归一化，`/` 分隔；不得以 `/` 开头，不得有空段、`.` 或 `..` 段，不得含 `\`、NUL、换行或其他控制字符和不可见的格式字符（Unicode `Cc`、`Cf`，以及 U+2028/2029；ZWNJ/ZWJ U+200C/U+200D 除外，波斯文、印度系文字和 emoji 序列要用）；每段 ≤ 128 字节，总长 ≤ 512 字节，深度 ≤ 10。大小写敏感。拒绝 `Cf` 是为了挡住双向控制字符（U+202A–202E、U+2066–2069、U+061C、U+200E/200F：`a/<U+202E>gnp.exe` 会显示成 `a/exe.png`）、零宽空格 U+200B、U+2060、BOM U+FEFF、软连字符 U+00AD 这类看不见的字符，错误码 `control_char`。
  - git 存不了的段（2026-10-18 集成，`PathProblem 'git_dir'`，`isGitDirName()`）：匹配 `/^(?:\.git|git~1)[. ]*(?::|$)/i` 的段，即 `.git`、`.GIT`、`.git.`、`.git `、`git~1`、`.git:x`（git 的 `core.protectNTFS` 在所有平台默认开，fast-import 拒绝它们，项目的每次快照都会失败）。`.gitignore`、`.gitattributes`、`.gitmodules`、`git~2` 照常可用。zip 导入跳过带这种段的条目（导入一个 git 工作副本照样能成功）；WP6 的 `gitRefusesPath` 仍给规则生效前就存在的文件兜底（快照跳过它们，记一条 warn）。
  - 保留名（API 拒绝，worker 再查一遍）：**主文件所在目录**下的 `output.*`（即 `<mainDir>/output.*`，因为编译的 cwd 是 `/work/<mainDir>`）；任何位置以 `.labtex` 开头的段；`<mainDir>/latexmkrc`，除非管理员开了 `compile.allowProjectLatexmkrc`。改 `mainFileId` 时，如果新的 mainDir 下已有这些名字，返回 409 `conflict`，`details.files` 列出冲突的路径。
- **有效项目角色**：见 §4.3。
- **消息共表**：`topic_id` 和 `thread_id` 恰好一个非空。`kind`：
  - `text`：普通消息；
  - `quote`：带锚点的"发到频道"，`anchor` 是 `TextAnchor` JSON，`anchor_state` 由服务端判定（§8.7）；
  - `system`：系统事件，`system` 是 `SystemEvent` JSON，只能出现在话题里。需要原位更新的卡片（编译失败期、批注汇总）用 `system_key` 做幂等。
- **"转为批注"就是移动这一行**：把它的 `topic_id`、`channel_id` 置 NULL、`thread_id` 设成新线程，并在原话题里留一条 `moved_to_comment` 系统消息（前端渲染成一行 chip"张三 把一条消息转为批注 ↗"）。
- **"提升到频道"= 新建一条普通的 `quote` 消息**：作者是提升者，`anchor` 取线程的锚点，`body` 是提升时附的一句话，`promoted_thread_id` 指向线程；线程的 `promoted_message_id` 回指它。它是完整的对话消息，**计未读**。序列化时服务端顺带填 `Message.promotedThread = {replyCount, participantIds, resolved, preview}`（`preview` 是线程第一条批注去格式后的前 64 个字符）；线程有新回复、被解决或重开时，WP8 调 `channels.publishMessageUpdated(promotedMessageId)` 原位刷新；首条批注被编辑或删除时（走 #40、#41，归 WP2），WP2 自己刷新同一条消息。在频道里"回复"这条消息就是普通的话题回复（`reply_to_id`），不写进批注线程；要进线程，点消息上的"批注线程 · N 条回复"胶囊跳到批注卡里回复。
- **未读数** = 已读标记之后、未删除、`kind <> 'system'` 的消息数（系统事件不计未读，见 buzz 调研 §5.1），**每个话题最多数到 `UNREAD_COUNT_MAX` = 100**（`channels/views.ts readCounts`；界面超过 99 显示 99+，100 就是"100 或更多"），所以一次列表请求的代价受这个上限约束，和话题历史长短无关（final review 2026-10-19；原先是整段 `count(*)`，20 万条消息时一个话题列表 ~170 ms）。从已读标记之后数；从没打开过这个话题的成员从 `joined_at` 当时或之后的第一条消息开始数（经 `messages_topic_time` 找到，物化 CTE），计数本身走 `messages_topic`（`+m.created_at` 让规划器不改用时间索引）。未读 @ 数从读者自己的 `message_mentions_user` 出发（CROSS JOIN 固定外层），不扫话题的消息。频道的"全部消息"视图不单独记已读：`Channel.unread` 是各话题未读之和，打开"全部"视图时客户端对屏幕上出现过的话题逐个 `POST …/read`。
- **编译作业只在内存里**（调度器），完成后才写一行 `compiles`；core 重启后队列丢失，客户端收到 `hello.epoch` 变化后重新拉状态，有需要时自动编译会重新触发。
- **GC**（WP3 的 `projects/gc.ts`，每天 04:00 跑一次，另外启动 5 分钟后跑一次）：
  1. `deleted_at` 超过 7 天的项目物理删除：先 `compile.purge`，再 `history.purge`，最后在一个事务里 `UPDATE topics SET kind='discussion', project_id=NULL WHERE project_id=?`（保留聊天记录；不先改会被 topics 的 CHECK 拒绝）并 `DELETE FROM projects`；
  2. `message_attachments.message_id IS NULL` 且超过 24 h 的行删除；已删除消息（`deleted_at` 非空）的附件行也删除（final review 2026-10-19），它们的 blob 在第 3 步按 24 h 规则跟着走（和未删除消息共用的 blob 仍被引用，留着）；
  3. `blobs.gc(isReferenced, 24h)`：被引用 = 哈希出现在 `files.blob_hash` 或 `message_attachments.blob_hash` 里。没有被引用、且文件 mtime 超过 24 h 的 blob 文件删除；同时删除 `blobs` 表里没有被引用、`created_at` 超过 24 h 的行。编译用的临时文本 blob 每次 `ensureBlobs` 都会刷新 mtime，所以正在用的不会被删；
  4. `sessions.expires_at < now` 的行删除；
  5. 每个项目只保留最近 500 行 `compiles`。

---

## 4. HTTP API、认证与权限

### 4.1 约定

- 前缀 `/api`；请求体和响应体都是 JSON（上传用 multipart）；时间是毫秒整数；ID 是整数（`buildId` 和 git sha 除外）；字段一律 camelCase。
- 错误统一格式：`{ "error": { "code": ErrorCode, "message": string, "details"?: unknown } }`。

  | code | HTTP | 场景 |
  |---|---|---|
  | `unauthenticated` | 401 | 没有会话或会话过期 |
  | `forbidden` | 403 | 角色不够、CSRF 头缺失、Origin 不对 |
  | `not_found` | 404 | 不存在，或者**无权知道它存在**（项目、私有频道一律返回 404） |
  | `conflict` | 409 | 路径重名、slug 重复 |
  | `invalid` | 422 | zod 校验失败（`details` 是 zod issues） |
  | `gone` | 410 | 邀请过期、撤销或用满（`details.reason`） |
  | `too_large` | 413 | 超过上传、文本文件或 `http.maxBodyBytes`（§10.4）上限；`details.maxBytes` 是生效的上限（zip 导入据此提示"压缩包超过 N MB"）。消息："请求体超过 N MB 的上限"，multipart 为"上传超过 N MB 的上限" |
  | `limit_reached` | 403 | 管理员设的数量上限（项目数、协作者数、文件数）；0 表示不限 |
  | `rate_limited` | 429 | 登录 10 次/分钟/（IP+用户名）；邀请 lookup 30 次/分钟/IP；正在输入 1 次/3 s/（用户+话题）——这三条是防滥用，写死在代码里，其中的 IP 一律是 `clientIp(c)`（见下）。发消息 `limits.messagesPer10s`（默认 30）条/10 s/用户；手动编译 `limits.manualCompilesPer10s`（默认 6）次/10 s/用户——这两条管理员可调，0 = 不限。带 `Retry-After` |
  | `unavailable` | 503 | 编译 worker 不在线（手动编译不入队，直接 503），或者正在关机 |
  | `internal` | 500 | |

- **CSRF**：所有非 GET/HEAD 请求必须带 `X-Labtex-Csrf: 1` 头。我们不开 CORS，跨站请求带不了自定义头，再配合 cookie 的 `SameSite=Lax`。有 `Origin` 头时，它必须等于 `config.publicUrl` 的 origin，开发时另外允许 `config.devOrigins`。
- **分页**：消息用 `before`/`after`/`around` 消息 ID 作游标（`around` = 目标消息 + 它之前的 `floor(limit/2)` 条 + 之后的其余条数）；历史用 `before=<createdAt>:<sha>` 组合游标，排序 `ORDER BY created_at DESC, sha DESC`（同一毫秒的两个提交顺序也确定）。
- **路径参数校验**：`buildId` 必须匹配 `^[0-9a-z]{8,11}-[0-9a-z]{4}$`；git sha 必须匹配 `^[0-9a-f]{40}$`；其余 ID 是正整数。不匹配一律 404，在查库和拼路径之前就拒绝（§6.12、§7.5）。
- **下载文件名**：`Content-Disposition: attachment; filename="<ASCII 回退：可打印 ASCII 以外的字符和 " \ 换成 _>"; filename*=UTF-8''<encodeURIComponent(原名)>`。上传时拒绝含控制字符（含 CR、LF、NUL）的文件名（422）。
- **真实客户端 IP**（`http/client-ip.ts`，WP0.5）：生产部署时 core 总在反向代理或隧道后面（Caddy、cloudflared、frpc），socket 对端是代理。凡是要用客户端 IP 的地方（登录限流、邀请 lookup 限流、`Sessions.create({ ip })`、审计）一律调 `clientIp(c)`；没有 Hono 上下文的原始请求（WP3 的 `/collab` upgrade）用 `clientIpOf(req, deps.config)`。规则（与 Express 的 trust proxy 列表相同）：
  - socket 对端**不在**启动配置 `http.trustedProxies`（IP 或 CIDR，缺省 `["127.0.0.1", "::1"]`，§10.4）里 → 返回对端地址，`X-Forwarded-For` 被忽略，直连 core 的客户端不能自选地址；
  - 在 → 从右往左走 `X-Forwarded-For`（每一跳代理把它收到请求的来源地址追加在末尾），返回第一个不在信任表里的一跳；全部可信 → 最左一跳；遇到不是 IP 的一跳 → 停在上一个可信代理担保的地址；
  - 地址规范化：`::ffff:a.b.c.d` → `a.b.c.d`，去掉端口、方括号、IPv6 zone，IPv6 小写，同一个客户端只有一种写法（限流按它做键）；没有 socket（进程内 `app.request()`）时返回 null。
  - **不读 `CF-Connecting-IP`**：Cloudflare 边缘会把客户端追加进 `X-Forwarded-For`，Tunnel 的 cloudflared 跑在本机（缺省就信任环回）；橙云直连时把 Cloudflare 公布的网段加进 `trustedProxies` 即可。多读一个头只会多一条可被伪造的路径。REQUIREMENTS「部署目标补充」里写的配置项 `trustProxy` 就是这里的 `http.trustedProxies`（一张表，不是布尔值）。
- **请求体上限**（`http/body-limit.ts`，WP0.5）：`createApp` 在所有路径上挂 `bodyLimit(config.http.maxBodyBytes)`（缺省 100 MiB = Cloudflare 免费版的上传上限）。Content-Length 超限直接 413，不进 handler；没有 Content-Length 的 chunked 请求体换成边读边数的流，超限时读取方拿到 413 的 `HttpError`，handler 吞掉这个错误时响应仍被改回 413。`route()` 和不经过 `route()` 的原始 handler（zip 导入、附件、git）都被兜住；路由只能收紧（`route()` 的单路由上限，或再挂一个 `bodyLimit(n)`），不能放宽。顺带修掉的 keep-alive 问题：@hono/node-server 2.1.5 在请求体被读了一半时排不干净，500 ms 后强制关闭连接，复用它的下一个请求（浏览器或 Caddy 上游连接池）会 "socket hang up"；所以 `bodyLimit` 只在 handler 真正读取时才打开原始请求体，读到一半被放弃时在后台丢弃剩余部分（最多 64 MiB）。
- **二进制端点**（PDF、原始文件、附件、zip、历史文件）不进 `Api` 类型表，单独列在 `BINARY` 里。它们支持 `Range` 和 `ETag`（例外：历史 zip #100 流式生成，只有弱 ETag `W/"zip1-<sha>"` 和 304，`Accept-Ranges: none`；WP6），并统一带 `X-Content-Type-Options: nosniff`。用户上传的内容（`/raw`、附件、历史文件）中，除了 `image/png|jpeg|gif|webp` 和 `application/pdf`，一律加 `Content-Disposition: attachment` 和 `Content-Security-Policy: sandbox`。

### 4.2 认证、会话、邀请流程

1. **首次启动**：用户表为空时，`auth.bootstrapIfEmpty()` 生成一个管理员邀请（`kind=site, role=admin`，24 h 过期，只能用 1 次），把 `<publicUrl>/invite/<token>` 打印到 stdout。引导邀请**只在 core 进程内存里**，不进 `invites` 表（`invites.created_by` 引用 users，用户表为空时插不进；core 重启会打印一个新 URL，旧的失效）；它的 lookup 是 `kind = 'site'`、`role = 'admin'`、`inviterId = 0`、`inviterName = 'labtex'`，注册时在事务里再查一次"用户表为空"（WP1）。也可以用 CLI：`labtex admin:create --username kai --password-stdin`。
2. **登录**：`POST /api/auth/login`。
   - 用 `crypto.scrypt(password, salt16, 64, { N: 16384, r: 8, p: 1, maxmem: 64 MiB })`，再用 `timingSafeEqual` 比较。密码先做 NFC 规范化再进 scrypt（macOS 输入法常给 NFD）；WP1 的 `auth/password.ts` 和 CLI 的 `cli/users.ts` 都这样做，`cli/main.test.ts` 交叉检查两边。
   - 生成 32 字节随机 token（base64url），设置 `Set-Cookie: labtex_sid=<token>; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000[; Secure]`。库里只存 `sha256(token)`。cookie 名保持 `labtex_sid`，不加 `__Host-` 前缀：只有一个我们自己的主机，改名会让所有人掉线，纯 HTTP 的开发环境还得另用一个名字（集成者 D13）。
   - 限流键是 `clientIp(c)` + 用户名（§4.1）；`Sessions.create(userId, { userAgent, ip: clientIp(c) })`，登录设备列表（#7）显示的就是这个地址。公网部署下这一条才有意义：不按真实 IP 记，所有人在限流器眼里都是 `127.0.0.1`（Caddy）。
3. **请求鉴权**：中间件读 cookie，查 `sessions`（内存 LRU 缓存 60 s、500 条）。滑动过期：`last_used_at` 距今超过 1 h 就更新，并把 `expires_at` 设为 now + 30 天。用户被禁用时，会话视为无效。
4. **WebSocket 鉴权**：
   - 浏览器同源 WS 握手会自动带上 cookie，Provider 的 `token` 传空串。`onAuthenticate` 先看 `token`，是空串时再从 `requestHeaders.get('cookie')` 取 `labtex_sid`。
   - Node 测试里没有 cookie，就直接把会话 token 传给 Provider 的 `token`。两条路都走同一个 `sessions.lookup()`。
   - upgrade 时检查 `Origin`，防跨站 WebSocket 劫持：有 Origin 时必须在白名单里，不在就 403。
5. **SSE 鉴权**：cookie。
6. **邀请**：
   - **生成**：`POST /api/invites {kind, targetId, role, expiresInHours (1..settings.limits.inviteMaxHours), maxUses|null, note?}` → `{ invite, url }`。token 是 32 字节随机数的 base64url。`url` **只在这一次响应里出现**；库里只存 `sha256(token)`。前端没有"再次复制已有链接"，只有"重新生成"（§0.4）：先用同样的角色和剩余有效期（截到当前的 `inviteMaxHours`）生成新链接，成功后再撤销旧链接，这样管理员调低上限后不会出现"旧链接已撤销、新链接 422"（WP1，DESIGN §2.8）。
   - **打开链接**：`/invite/:token` → 前端调 `GET /api/invites/lookup/:token`（不需要登录；按 `clientIp(c)` 限流 30 次/分钟），拿到 `InviteLookup`（§4.7：邀请人、目标名、目标所在频道、成员数、角色、过期时间、剩余次数、当前登录者在目标里的角色，以及有效邀请才有的 `targetId`（[打开论文] / [打开频道]）和 `suggestedColorIndex`（注册表单预选的色号，与下面注册的缺省规则是同一个 `pickColorIndex`）），显示"X 邀请你以 editor 身份加入《论文名》，72 小时内有效"。当前角色低于邀请角色时页面照常给 [接受邀请]（只升不降），不低于时给"你已经是…"和 [打开论文]（DESIGN §2.1）。页面上的 [拒绝] 只是跳到 `/`，没有端点。
   - **已登录**：`POST /api/invites/accept/:token`。服务端按 kind 调 `projects.addMember`、`channels.addMember` 或修改 `site_role`，并发出 `member_joined` 系统消息（项目邀请发在论文话题，频道邀请发在该频道的"一般"话题）。返回 `redirect`（`/p/<id>` 或 `/c/<channelId>`）。项目邀请**不再**顺带把用户加进项目所在的私有频道：有项目角色的人本来就能读写这一篇的论文话题（§4.3 `topicAccess`），不需要看到频道里的其他话题。已经在 `invite_uses` 里的用户再次接受不递增次数。
   - **未登录**：在同一页面注册，`POST /api/auth/register {inviteToken, username, displayName, password, colorIndex?}`。`colorIndex` 缺省时取全站使用人数最少的色号，平局取最小。站点邀请注册成 `member`（或 `admin`）；**项目邀请和频道邀请注册成 `guest`**（§4.3），只有站点邀请或管理员能把 guest 升为 member。然后直接登录。
   - **次数的并发安全**：scrypt 是异步的，所以顺序固定为：① 先算 scrypt（此时没有任何副作用）；② 在 `db.tx` 里执行 `UPDATE invites SET use_count = use_count + 1 WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND (max_uses IS NULL OR use_count < max_uses)`，`changes = 0` 就返回 410 `gone`；③ 同一事务里 `INSERT users`、`INSERT invite_uses`、授予角色。accept 同理（没有 scrypt，直接第 ② 步）。schema 另有 `CHECK (max_uses IS NULL OR use_count <= max_uses)` 兜底。验收：对同一个 `max_uses = 1` 的邀请并发两次 register，恰好一个 200、一个 410。
   - **规则**：
     - 过期、撤销、用满都返回 `410`（`code=gone`，`details.reason ∈ expired | revoked | used_up`）；
     - 同一个用户重复接受是幂等的；
     - **只升不降**：已有更高角色就保留原角色。
7. **退出**：删除会话行，调 `collab.disconnectSession(sessionId)` 和 `events.closeSession(sessionId)`。
8. **忘记密码**：不做邮件。管理员调 `POST /api/admin/users/:id/reset-password` 得到一个 16 字符的临时密码，并置 `must_change_password = 1`。用户用它登录后会被强制改密，其他会话同时全部吊销。强制改密有两道（2026-10-18 集成）：
   - **服务端门**（WP1，`auth/password-gate.ts`，`authRoutes()` 最先挂的中间件，所以在全部模块路由之前）：会话所属账号 `must_change_password = 1` 时，只放行 `GET /api/auth/me`、`POST /api/auth/logout`、`POST /api/me/password` 和公开端点，其余一律 403 `forbidden`、`details.reason = 'must_change_password'`。不在门内的：WP0 在模块路由之前注册的 `/api/events`、`/api/admin/net`，以及不经过 Hono 的 `/collab`。门留在 `authRoutes` 里，不挪进会话查找（D13：它已经覆盖全部 REST 模块路由，最简单）。
   - **前端会话门**（D6，`app/layout/RequireAuth.tsx`）：会话经 `GET /api/auth/me` 确认（`verified`）且 `me.mustChangePassword` 时，`replace` 跳到 `/login?next=<当前路径>`，由 WP1 的登录页完成改密；恢复出来还没确认的快照不看这个标志。

### 4.3 权限模型

**有效项目角色**（`AccessService.projectRole`，按顺序判断）：

```
if project 不存在 或 project.deleted_at          → null（端点返回 404）
if user.disabled_at                              → null
if user.site_role == 'admin'                     → 'owner'   （管理员兜底；同一管理员、同一项目每天写一次 audit_log 'admin.override'）
explicit = project_members.role（可能为 null）
derived  = (user.site_role != 'guest' && project.channel_role != 'none' && 频道未归档 && 用户是该频道成员)
           ? project.channel_role : null
return max(explicit, derived)                    （rank：viewer 1 < commenter 2 < editor 3 < owner 4）
```

也就是说，**加入频道就能访问频道里的论文**，默认是 editor，对应需求里的"从频道打开文章开始编辑"。只有 owner（`project.admin`）可以把 `channel_role` 调成 `commenter`、`viewer` 或 `none`。

**guest（组外人员）**：经项目邀请或频道邀请注册的账号是 `site_role = 'guest'`，用来给外部合作者、审稿人建号，又不让一个邀请变成"能改组里所有论文"的通行证：

- 没有频道派生角色，只有显式授予的项目角色；
- `GET /api/channels` 只返回自己已是成员的频道；不能 `channel.join`，不能建频道，不能建项目（`POST /api/projects` 返回 403）；
- `GET /api/users` 只返回和自己同项目或同频道的人；`user.presence` 事件也只收这些人的；
- 事件受众 `'all'` 不包含 guest；
- 站点邀请或管理员（`PATCH /api/admin/users/:id {siteRole:'member'}`）能把 guest 升为 member。

**归档项目只读**：`archived_at` 非空时，`file.write`、`settings.compile`、`history.write`、`invite.create` 一律不允许（collab 连接 `readOnly = true`），`compile.run` 仍然允许（按内容去重，不浪费）；`project.admin` 仍然允许，用来取消归档。

**恢复删除**（#54）不走 `requireProject`（已删除的项目 `projectRole` 返回 null）：单独检查 `project_members.role = 'owner'` 或站点管理员。

**项目权限矩阵**（`shared/permissions.ts` 中的 `PROJECT_ACTION_MIN_ROLE`）：

| ProjectAction | 说明 | viewer | commenter | editor | owner |
|---|---|:-:|:-:|:-:|:-:|
| `project.read` | 看项目、文件树、源码、PDF、日志、历史；下载 zip | ✓ | ✓ | ✓ | ✓ |
| `collab.connect` | 连 Yjs 文档（viewer 和 commenter 只读），广播自己的光标 | ✓ | ✓ | ✓ | ✓ |
| `compile.run` | 触发编译、SyncTeX 查询（按内容去重，viewer 触发也不浪费） | ✓ | ✓ | ✓ | ✓ |
| `compile.stop` | 停止当前编译、清编译缓存 | ✗ | ✗ | ✓ | ✓ |
| `comment.read` | 看批注 | ✓ | ✓ | ✓ | ✓ |
| `comment.write` | 发批注、回复；解决、重开、删除**自己发起**的线程（删除要求还没有别人回复） | ✗ | ✓ | ✓ | ✓ |
| `comment.moderate` | 解决或重开任意线程、重新锚定游离批注、删除任意线程或批注消息 | ✗ | ✗ | ✓ | ✓ |
| `file.write` | 在 Yjs 里写正文；新建、上传、改名、移动、删除文件 | ✗ | ✗ | ✓ | ✓ |
| `settings.compile` | 改 compiler（必须在 `compile.allowedCompilers` 里）、主文件、auto_compile、format_cache、fast_pass、memoize、include_only、compile_timeout_ms、shell_escape（只能设 off 或 restricted）、spell_lang | ✗ | ✗ | ✓ | ✓ |
| `history.write` | 打快照、命名版本、恢复 | ✗ | ✗ | ✓ | ✓ |
| `invite.create` | 生成角色 ≤ 自己的项目邀请（editor 只有在 `settings.limits.editorsCanInvite` 为真时可以，默认为真） | ✗ | ✗ | ✓* | ✓ |
| `members.manage` | 直接添加组内成员、改别人的角色、移除成员、撤销任何人发的项目邀请 | ✗ | ✗ | ✗ | ✓ |
| `project.admin` | 改名、换频道（另需对目标频道有 `C:message.post`）、改 `channel_role`、归档、删除、转让 owner | ✗ | ✗ | ✗ | ✓ |
| `shell.full` | 把 `shell_escape` 设成 `full`（还要求管理员打开了 `compile.allowFullShellEscape`） | ✗ | ✗ | ✗ | ✓ |

`can(role, action, ctx)` 的 `ctx` 带 `archived` 和两项开关（`editorsCanInvite`、`allowFullShellEscape`）；不传开关时用 `CAN_DEFAULTS`（`true` / `false`）。`permissions.ts` 有意不 import `settings.ts`，缺省值写成字面量，`permissions.test.ts` 断言它们等于 `DEFAULT_RUNTIME_SETTINGS` 的对应项：否则每个调 `can()` 的前端 chunk 都会带上管理页才用的 `SETTINGS_META` 和校验 schema（PDF 一行因此少了约 3.4 KB，§11 WP10；集成者决定 D1）。

**频道权限矩阵**（`CHANNEL_ACTION_RULES`）：

| ChannelAction | 非成员·公开 | 非成员·私有 | guest 非成员 | member | channel admin | site admin |
|---|:-:|:-:|:-:|:-:|:-:|:-:|
| `channel.read`：列表里可见、读消息、搜索 | ✓ | ✗（404） | ✗（404） | ✓ | ✓ | ✓ |
| `channel.join` | ✓（显式加入，§8.8 的确认框写明会得到几篇论文的什么权限） | ✗（只能通过邀请） | ✗ | — | — | ✓ |
| `message.post`：发消息、建话题、加表情回应、上传附件、正在输入 | ✗（先加入） | ✗ | ✗ | ✓ | ✓ | ✓ |
| `message.editOwn` / `message.deleteOwn` | — | — | — | ✓ | ✓ | ✓ |
| `message.moderate`：删他人消息 | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ |
| `topic.manage`：改名、置顶话题、置顶消息、关闭、解决、移动话题 | ✗ | ✗ | ✗ | 只限自己建的话题 | ✓ | ✓ |
| `channel.manage`：改名、描述、可见性、归档、成员、频道邀请 | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ |
| 建新频道 | 所有 member 都可以（`settings.limits.membersCanCreateChannels`，默认为真）；guest 不可以 ||||||

guest 成为频道成员后按 member 那一列算（但没有论文的派生角色）。公开频道不再"发言时自动加入"：加入会带来频道里所有论文的派生角色，必须是显式动作。

**论文话题的额外通道**（`AccessService.topicAccess`）：对 `kind='paper'` 的话题，`canRead = 频道 channel.read || 项目角色 ≥ viewer`，`canPost = 频道 message.post || 项目角色 ≥ commenter`。这样经项目邀请进来的人（包括 guest）能在工作区讨论栏里读写这一篇的话题，而不必加入频道、看到频道里别的话题。论文话题消息的 SSE 受众 = 频道受众 ∪ 项目受众。其余话题只按频道规则。

另有两条额外要求：发引用消息时，发送者对该项目至少是 viewer；读者没有该项目的 `project.read` 时，服务端在序列化时裁剪引用卡的原文、路径和节（`redactMessage`，§2.3），前端显示"你没有这篇论文的访问权限"，不能跳转。

### 4.4 端点总表

权限列：`auth` = 已登录；`P:<action>` = 项目动作；`C:<action>` = 频道动作；`admin` = 站点管理员；`public` = 不需要登录。类型见 §4.6。

| # | 方法 路径 | 权限 | 归属 |
|---|---|---|---|
| 1 | `POST /api/auth/login` | public（限流） | WP1 |
| 2 | `POST /api/auth/logout` | auth | WP1 |
| 3 | `GET /api/auth/me` | auth | WP1 |
| 4 | `POST /api/auth/register` | public + 有效邀请（项目、频道邀请注册成 guest） | WP1 |
| 5 | `PATCH /api/me` | auth | WP1 |
| 6 | `POST /api/me/password` | auth；成功后吊销其他会话 | WP1 |
| 7 | `GET /api/me/sessions` | auth | WP1 |
| 8 | `DELETE /api/me/sessions/:sessionId` | auth（只能删自己的） | WP1 |
| 9 | `GET /api/me/dictionary` | auth | WP1 |
| 10 | `PUT /api/me/dictionary/:word` | auth | WP1 |
| 11 | `DELETE /api/me/dictionary/:word` | auth | WP1 |
| 12 | `GET /api/users` | auth（guest 只看到同项目、同频道的人） | WP1 |
| 13 | `POST /api/invites` | site 邀请：admin；channel 邀请：`C:channel.manage`；project 邀请：`P:invite.create`，且 role ≤ 自己的角色 | WP1 |
| 14 | `GET /api/invites?kind&targetId` | 同上（能管理才能看）；不返回 url | WP1 |
| 15 | `DELETE /api/invites/:inviteId` | 创建者，或 `P:members.manage` / `C:channel.manage` / admin | WP1 |
| 16 | `GET /api/invites/lookup/:token` | public（按 `clientIp` 限流 30 次/分钟） | WP1 |
| 17 | `POST /api/invites/accept/:token` | auth | WP1 |
| 18 | `GET /api/admin/settings` | admin | WP1 |
| 19 | `PATCH /api/admin/settings` | admin；写审计；发 `settings.updated` | WP1 |
| 20 | `GET /api/admin/users` | admin | WP1 |
| 21 | `PATCH /api/admin/users/:userId` | admin；禁用时吊销全部会话并断开 collab | WP1 |
| 22 | `POST /api/admin/users/:userId/reset-password` | admin | WP1 |
| 23 | `GET /api/admin/audit` | admin | WP1 |
| 24 | `GET /api/admin/compile` | admin | WP4（路由） |
| 25 | `GET /api/channels` | auth（只返回可读的；guest 只返回已加入的） | WP2 |
| 26 | `POST /api/channels` | member（受 `membersCanCreateChannels` 控制；guest 403）；创建者成为 admin；同一事务里建"一般"话题 | WP2 |
| 27 | `PATCH /api/channels/:channelId` | `C:channel.manage` | WP2 |
| 28 | `POST /api/channels/:channelId/join` | `C:channel.join`（guest 不可） | WP2 |
| 29 | `POST /api/channels/:channelId/leave` | 成员；最后一个 admin 不能退出 | WP2 |
| 30 | `GET /api/channels/:channelId/members` | `C:channel.read` | WP2 |
| 31 | `PUT /api/channels/:channelId/members/:userId` | `C:channel.manage` | WP2 |
| 32 | `DELETE /api/channels/:channelId/members/:userId` | `C:channel.manage`，或本人 | WP2 |
| 33 | `PATCH /api/channels/:channelId/notify` | 成员 | WP2 |
| 34 | `GET /api/channels/:channelId/topics` | `C:channel.read` | WP2 |
| 35 | `POST /api/channels/:channelId/topics` | `C:message.post` | WP2 |
| 36 | `PATCH /api/topics/:topicId` | `C:topic.manage`；论文话题的标题跟随项目名，不能单独改；"一般"话题不能改名、关闭、解决（409）；状态变化发 `topic_state` 系统消息 | WP2 |
| 37 | `GET /api/topics/:topicId/messages` | `topicAccess.canRead`；按读者裁剪 | WP2 |
| 38 | `POST /api/topics/:topicId/messages` | `topicAccess.canPost`；带 quote 时另需对该项目 `P:project.read`；限流 `limits.messagesPer10s` | WP2 |
| 39 | `POST /api/topics/:topicId/read` | `topicAccess.canRead`；单调（只增不减） | WP2 |
| 40 | `PATCH /api/messages/:messageId` | 作者本人（只限 text/quote） | WP2 |
| 41 | `DELETE /api/messages/:messageId` | 作者，或 `C:message.moderate`，或（线程消息）`P:comment.moderate` | WP2 |
| 42 | `POST /api/messages/:messageId/reactions` | 能读该消息 | WP2 |
| 43 | `POST /api/messages/:messageId/to-comment` | 只限 quote 消息；`P:comment.write` | WP2 → `comments.createFromMessage` |
| 44 | `POST /api/attachments`（multipart） | auth；≤ `limits.maxUploadMb` | WP2 |
| 45 | `GET /api/attachments/:attachmentId/:filename`（二进制） | 能读所属消息；未绑定时只有上传者 | WP2 |
| 46 | `GET /api/search?q&channelId&topicId&limit` | auth；SQL 必须 JOIN topics，只搜可读话题里的消息（批注线程的消息不进结果）；按读者裁剪 | WP2 |
| 47 | `GET /api/live` | auth；与 SSE 的 `presence.project` 共用同一个过滤和裁剪函数：逐个项目调 `PresenceService.forViewer`（§5.7） | WP2（数据来自 `presence`） |
| 48 | `GET /api/projects` | auth | WP3 |
| 49 | `POST /api/projects` | member（guest 403；受 `maxProjectsPerUser` 控制）；`channelId` 必填，要求 `C:message.post` | WP3 |
| 50 | `POST /api/projects/import`（multipart zip） | 同上；zip-slip 和 zip 炸弹检查（§11 WP3），压缩包 ≤ `maxUploadMb`，文件条目、目录条目、导入要建的文件夹行各 ≤ `limits.maxImportFiles`；带 `.git` 类段的条目跳过（§3.4） | WP3 |
| 51 | `GET /api/projects/:projectId` | `P:project.read` | WP3 |
| 52 | `PATCH /api/projects/:projectId` | 每个字段分别要求 `P:settings.compile`、`P:project.admin` 或 `P:shell.full`；改 `channelId` 另需目标频道 `C:message.post`，并在同一事务里调 `channels.moveProjectTopic` | WP3 |
| 53 | `DELETE /api/projects/:projectId` | `P:project.admin`（软删除，7 天内可恢复） | WP3 |
| 54 | `POST /api/projects/:projectId/undelete` | 原 owner 或 admin（不走 `requireProject`，§4.3） | WP3 |
| 55 | `PUT /api/projects/:projectId/members/:userId` | `P:members.manage` | WP3 |
| 56 | `DELETE /api/projects/:projectId/members/:userId` | `P:members.manage`；自己退出不受限（owner 不能退出） | WP3 |
| 57 | `POST /api/projects/:projectId/transfer` | `P:project.admin`；原 owner 降为 editor | WP3 |
| 58 | `POST /api/projects/:projectId/files` | `P:file.write` | WP3 |
| 59 | `POST /api/projects/:projectId/upload`（multipart） | `P:file.write`；不能把主文件换成二进制（409 `conflict`，`details.problem = 'main_file'`） | WP3 |
| 60 | `PATCH /api/files/:fileId` | `P:file.write` | WP3 |
| 61 | `DELETE /api/files/:fileId` | `P:file.write`；主文件不能删 | WP3 |
| 62 | `GET /api/files/:fileId/raw`（二进制） | `P:project.read` | WP3 |
| 63 | `GET /api/projects/:projectId/zip`（二进制） | `P:project.read` | WP3 |
| 64 | `GET /api/projects/:projectId/threads` | `P:comment.read` | WP8 |
| 65 | `POST /api/projects/:projectId/threads` | `P:comment.write` | WP8 |
| 66 | `POST /api/threads/:threadId/messages` | `P:comment.write` | WP8 |
| 67 | `PATCH /api/threads/:threadId` | resolved：发起人且有 `comment.write`，或 `comment.moderate`；anchor：`comment.moderate` | WP8 |
| 68 | `DELETE /api/threads/:threadId` | 发起人（且没有别人回复过），或 `P:comment.moderate` | WP8 |
| 69 | `POST /api/threads/:threadId/promote` | `P:comment.write`，且对目标话题 `topicAccess.canPost`；生成一条 `quote` 消息（§3.4），插入后调 `channels.publishMessageCreated` 发 `message.created` 和 `topic.upsert`（§2.3） | WP8 |
| 70 | `POST /api/projects/:projectId/compile` | `P:compile.run`；限流 `limits.manualCompilesPer10s`；worker 不在线返回 503，不入队 | WP4 |
| 71 | `POST /api/projects/:projectId/compile/stop` | `P:compile.stop` | WP4 |
| 72 | `GET /api/projects/:projectId/compile` | `P:project.read` | WP4 |
| 73 | `GET /api/projects/:projectId/builds` | `P:project.read` | WP4 |
| 74 | `GET /api/projects/:projectId/builds/:buildId/files/:name`（二进制） | `P:project.read`；buildId 格式和归属校验（§6.12） | WP4 |
| 75 | `GET /api/projects/:projectId/builds/:buildId/synctex/code` | `P:compile.run`；同上 | WP4 |
| 76 | `GET /api/projects/:projectId/builds/:buildId/synctex/pdf` | `P:compile.run`；同上 | WP4 |
| 77 | `POST /api/projects/:projectId/compile/clear-cache` | `P:compile.stop` | WP4 |
| 78 | `GET /api/projects/:projectId/history` | `P:project.read` | WP6 |
| 79 | `GET /api/projects/:projectId/history/diff` | `P:project.read` | WP6 |
| 80 | `GET /api/projects/:projectId/history/tree?sha` | `P:project.read` | WP6 |
| 81 | `GET /api/projects/:projectId/history/file?sha&path`（二进制） | `P:project.read` | WP6 |
| 82 | `POST /api/projects/:projectId/history/snapshot` | `P:history.write` | WP6 |
| 83 | `POST /api/projects/:projectId/history/restore` | `P:history.write`；写审计 | WP6 |
| 84 | `PUT /api/projects/:projectId/history/labels/:sha` | `P:history.write` | WP6 |
| 85 | `GET /api/events`（SSE） | auth | WP0 |
| 86 | `GET /collab`（WebSocket upgrade） | 见 §5.4 | WP3 |
| 87 | `GET /healthz` | public；返回 `{ok, worker: 'up'|'down', version, storage?: 'low_disk'|'write_failed'}`；`ok` 为 false 时 503：数据库不应答，dataDir 所在文件系统剩余不到 64 MiB（`low_disk`），或最近 60 s 内有语句报 SQLITE_FULL / SQLITE_IOERR（`write_failed`）。worker 掉线只体现在 `worker`，不影响 `ok` | WP0 |
| 88 | `GET/POST /git/:projectId.git/*`（第二阶段，smart HTTP：clone、pull、push） | Basic auth + 个人访问令牌：拉取要令牌有 `git:read` 且 `P:project.read`，推送要 `git:write` 且 `P:file.write`；其余路径 404（§7.6） | WP6 |
| 89 | `GET /api/channels/:channelId/messages?before&after&around&limit` | `C:channel.read`；"全部消息"时间线，跨话题按 id 分页，按读者裁剪 | WP2 |
| 90 | `POST /api/topics/:topicId/move` | 源频道 `C:topic.manage` + 目标频道 `C:message.post`；论文话题（走 #52）和"一般"话题返回 409；两个频道各发一条 `topic_moved` | WP2 |
| 91 | `PUT /api/topics/:topicId/pin` | `C:topic.manage`；`{messageId | null}`，消息必须在这个话题里 | WP2 |
| 92 | `POST /api/topics/:topicId/typing` | `topicAccess.canPost`；不落库；每人每话题 3 s 最多 1 次，超出静默丢弃 | WP2 |
| 93 | `GET /api/messages/:messageId` | topic 消息要 `topicAccess.canRead`，thread 消息要 `P:comment.read`，否则 404；按读者裁剪 | WP2 |
| 94 | `GET /api/topics/recent?limit&before&q` | auth；只含可读话题；首页最近会话表和 ⌘K 的话题组 | WP2 |
| 95 | `GET /api/channels/:channelId/projects` | `C:channel.read`；读者没有 `project.read` 的项目只给名字和编译状态 | WP2 |
| 96 | `GET /api/channels/:channelId/attachments?before&limit` | `C:channel.read` | WP2 |
| 97 | `GET /api/projects/:projectId/search?q&caseSensitive` | `P:project.read`；字面子串（v1 不支持正则，见 §11 WP3） | WP3 |
| 98 | `GET /api/projects/:projectId/quotes?fileId` | `P:project.read`；页边"来自频道"标记 | WP2 |
| 99 | `POST /api/projects/:projectId/files/from-attachment` | `P:file.write`，且能读到附件所属的消息；不能把主文件换成二进制（409，同 #59） | WP3 |
| 100 | `GET /api/projects/:projectId/history/zip?sha`（二进制） | `P:project.read`；`git archive --format=zip`；弱 ETag `W/"zip1-<sha>"`，命中回 304，不支持 Range | WP6 |
| 101 | `GET /api/public/info` | public；`{groupName, version}`，登录页显示组名 | WP1 |
| 102 | `GET /api/admin/net?windowMs` | admin；每人的往返 p50 / p95、PDF 下载速率 p50、样本数、最后一个样本（`NetStatsResponse`，`shared/netq.ts`）。`windowMs` 为 1 ms–7 天的整数，缺省 24 h。由 WP0 的 `netq/routes.ts` 注册（`createApp` 里），管理页"网络"分节（WP1，DESIGN §2.9）读它。WP1 用 `uncoveredRoutes(…, '/api/admin')` 自检时把它列进 covered | WP0（页面 WP1） |
| 103 | `GET /api/projects/:projectId/history/commits/:sha` | `P:project.read`；`{ commit: CommitView }`；sha 格式不对或不是本项目的快照 → 404（与 #79/#80 相同）。深链 `/p/:projectId/history/<sha>` 一次往返取到要看的快照（2026-10-18 集成追加，D13） | WP6 |
| 104 | `GET /api/me/tokens` | auth；本人未吊销的个人访问令牌，新的在前；不含令牌本身（§7.6） | WP1 |
| 105 | `POST /api/me/tokens` | auth；`{name, scopes}`，每人最多 20 个；令牌只在这一次响应里出现；写审计 `token.create` | WP1 |
| 106 | `DELETE /api/me/tokens/:tokenId` | auth（只能吊销自己的，否则 404）；写审计 `token.revoke` | WP1 |
| 107 | `POST /mcp`（MCP，Streamable HTTP，无状态） | `Authorization: Bearer <个人访问令牌>`，令牌有 `mcp`；每个工具按令牌主人在那篇论文上的角色检查（§7.7）。`GET`/`DELETE /mcp` 405；`/.well-known/oauth-*` 404 | 第二阶段 |
| 108 | `GET /mcp/pdf/:id/:name`（二进制） | 无需令牌：`get_pdf_link` 发的 15 分钟有效的随机链接，用时主人仍须能读这篇论文（§7.7） | 第二阶段 |

### 4.5 路由注册与调用约定

- 服务端：`route(app, key, { perm, schema? }, handler)`（`http/route.ts`，WP0），例如 `route(app, 'POST /api/topics/:topicId/messages', { perm: { topic: 'post' } }, async ({ params, body, session }) => …)`。`schema` 缺省取 `API_SCHEMAS[key]`，只在需要更严时覆盖。它按顺序负责：路径参数格式（§4.1，不合法 404，在任何查询之前）→ 登录（401，`perm.public` 除外）→ 声明的权限 → 请求体（GET 时是 query string）的 zod 校验（422）→ handler，返回类型必须对上 `Api[K]['res']`。`perm` 的形状：`{ project?: ProjectAction; channel?: ChannelAction; topic?: 'read' | 'post'; admin?: true; public?: true }`；`topic` 是 WP0 加的，对应 §4.3 的 `topicAccess`（论文话题的额外通道，#37/#38/#39/#92 用），频道矩阵本身表达不了。权限表驱动测试（§9.2）读回每条路由登记的 `perm` 逐条核对。历史端点的 sha 字段在 `API_SCHEMAS` 里只限长度，由 handler 判 404（§7.5），这样"不存在的版本"一律是 404 而不是 422。`/api/__test/` 前缀留给测试：`testRoutes()` 只能在它下面注册测试自己的样例端点（与 `route()` 同一条流水线），任何 `Api` 键都不得用它（2026-10-18 集成）。
- 请求体上限：`route()` 边读边数（不会先整个读进内存），JSON 路由的上限是 `min(limits.maxTextFileMb + 1 MiB, http.maxBodyBytes)`，multipart 是 `min(limits.maxUploadMb + 1 MiB, http.maxBodyBytes)`；不经过 `route()` 的原始 handler 由全局 `bodyLimit` 兜底（§4.1）。
- 前端：`api(route, params, body?)`（`web/src/app/api.ts`，WP0）。例：`await api('POST /api/topics/:topicId/messages', { topicId: 3 }, { body: 'hi', clientNonce: crypto.randomUUID() })`。它自动带上 `X-Labtex-Csrf: 1`；GET 时把 body 编成 query string。

### 4.6 路由类型表（`packages/shared/src/api.ts`，WP0 原样落地）

WP0.5 加了 `import type * as N from './netq.ts'` 和 `'GET /api/admin/net'` 一行（#102）；`schemas.ts` 里对应的 schema 是 `z.strictObject({ windowMs: qInt(1, 7 天).optional() })`。

```ts
import type * as T from './types.ts';
import type * as C from './compile.ts';
import type * as N from './netq.ts';

type E<Req, Res> = { req: Req; res: Res };
type Empty = Record<string, never>;
type Ok = { ok: true };

export interface Api {
  // ---------- auth / me ----------
  'POST /api/auth/login':                     E<{ username: string; password: string }, { user: T.Me }>;
  'POST /api/auth/logout':                    E<Empty, Ok>;
  'GET /api/auth/me':                         E<Empty, { user: T.Me; settings: T.PublicSettings; epoch: number }>;
  'POST /api/auth/register':                  E<{ inviteToken: string; username: string; displayName: string; password: string /* ≥ 10 字符 */; colorIndex?: T.ColorIndex }, { user: T.Me; redirect: string }>;
  'PATCH /api/me':                            E<{ displayName?: string; email?: string | null; colorIndex?: T.ColorIndex; editorPrefs?: Partial<T.EditorPrefs> }, { user: T.Me }>;
  'POST /api/me/password':                    E<{ oldPassword: string; newPassword: string }, Ok>;
  'GET /api/me/sessions':                     E<Empty, { sessions: T.SessionView[] }>;
  'DELETE /api/me/sessions/:sessionId':       E<Empty, Ok>;
  'GET /api/me/dictionary':                   E<Empty, { words: string[] }>;
  'PUT /api/me/dictionary/:word':             E<Empty, Ok>;
  'DELETE /api/me/dictionary/:word':          E<Empty, Ok>;
  'GET /api/me/tokens':                       E<Empty, { tokens: T.AccessTokenView[] }>;
  'POST /api/me/tokens':                      E<{ name: string; scopes: T.TokenScope[] }, { token: T.AccessTokenView; secret: string /* 只在这一次响应里出现 */ }>;
  'DELETE /api/me/tokens/:tokenId':           E<Empty, Ok>;
  'GET /api/users':                           E<Empty, { users: T.UserSummary[] }>;
  'GET /api/public/info':                     E<Empty, { groupName: string; version: string }>;

  // ---------- invites ----------
  'POST /api/invites':                        E<T.CreateInvite, { invite: T.InviteView; url: string }>;
  'GET /api/invites':                         E<{ kind: T.InviteKind; targetId?: number }, { invites: T.InviteView[] }>;
  'DELETE /api/invites/:inviteId':            E<Empty, Ok>;
  'GET /api/invites/lookup/:token':           E<Empty, T.InviteLookup>;
  'POST /api/invites/accept/:token':          E<Empty, { redirect: string }>;

  // ---------- admin ----------
  'GET /api/admin/settings':                  E<Empty, { settings: T.RuntimeSettings; boot: T.BootInfo }>;
  'PATCH /api/admin/settings':                E<T.DeepPartial<T.RuntimeSettings>, { settings: T.RuntimeSettings }>;
  'GET /api/admin/users':                     E<Empty, { users: T.AdminUserView[] }>;
  'PATCH /api/admin/users/:userId':           E<{ siteRole?: T.SiteRole; disabled?: boolean }, { user: T.AdminUserView }>;
  'POST /api/admin/users/:userId/reset-password': E<Empty, { tempPassword: string }>;
  'GET /api/admin/audit':                     E<{ before?: number; limit?: number }, { entries: T.AuditEntry[] }>;
  'GET /api/admin/compile':                   E<Empty, C.CompileQueueView>;
  'GET /api/admin/net':                       E<{ windowMs?: number }, N.NetStatsResponse>;   // WP0.5 addition: per-user RTT p50/p95

  // ---------- channels / topics / messages ----------
  'GET /api/channels':                        E<Empty, { channels: T.Channel[] }>;
  'POST /api/channels':                       E<{ name: string; slug: string; description?: string; visibility: T.ChannelVisibility }, { channel: T.Channel }>;
  'PATCH /api/channels/:channelId':           E<{ name?: string; description?: string; visibility?: T.ChannelVisibility; position?: number; archived?: boolean }, { channel: T.Channel }>;
  'POST /api/channels/:channelId/join':       E<Empty, { channel: T.Channel }>;
  'POST /api/channels/:channelId/leave':      E<Empty, Ok>;
  'GET /api/channels/:channelId/members':     E<Empty, { members: T.ChannelMember[] }>;
  'PUT /api/channels/:channelId/members/:userId':    E<{ role: T.ChannelRole }, { member: T.ChannelMember }>;
  'DELETE /api/channels/:channelId/members/:userId': E<Empty, Ok>;
  'PATCH /api/channels/:channelId/notify':    E<{ notify: T.NotifyLevel }, Ok>;
  'GET /api/channels/:channelId/topics':      E<{ includeClosed?: '1' }, { topics: T.Topic[] }>;
  'POST /api/channels/:channelId/topics':     E<{ title: string; firstMessage?: T.PostMessage }, { topic: T.Topic }>;
  'PATCH /api/topics/:topicId':               E<{ title?: string; pinned?: boolean; closed?: boolean; resolved?: boolean }, { topic: T.Topic }>;
  'POST /api/topics/:topicId/move':           E<{ channelId: number }, { topic: T.Topic }>;
  'PUT /api/topics/:topicId/pin':             E<{ messageId: number | null }, { topic: T.Topic }>;
  'POST /api/topics/:topicId/typing':         E<Empty, Ok>;
  'GET /api/topics/recent':                   E<{ limit?: number /* ≤ 100，默认 50 */; before?: number /* lastMessageAt */; q?: string },
                                                { topics: Array<T.Topic & { participantIds: number[] /* 近 30 天发言者，≤ 10 */; participated: boolean }> }>;
  'GET /api/channels/:channelId/messages':    E<{ before?: number; after?: number; around?: number; limit?: number /* 1..100，默认 50 */ },
                                                { messages: T.Message[]; hasMoreBefore: boolean; hasMoreAfter: boolean }>;
  'GET /api/channels/:channelId/projects':    E<Empty, { projects: T.ChannelProjectRow[] }>;
  'GET /api/channels/:channelId/attachments': E<{ before?: number; limit?: number /* ≤ 100 */ }, { items: Array<{ attachment: T.Attachment; messageId: number; topicId: number; authorId: number | null; createdAt: number }> }>;
  'GET /api/messages/:messageId':             E<Empty, { message: T.Message; channelId: number | null; topicId: number | null; threadId: number | null }>;
  'GET /api/topics/:topicId/messages':        E<{ before?: number; after?: number; around?: number; limit?: number /* 1..100，默认 50 */ },
                                                { messages: T.Message[]; hasMoreBefore: boolean; hasMoreAfter: boolean }>;
  'POST /api/topics/:topicId/messages':       E<T.PostMessage, { message: T.Message }>;
  'POST /api/topics/:topicId/read':           E<{ lastReadMessageId: number }, Ok>;
  'PATCH /api/messages/:messageId':           E<{ body: string }, { message: T.Message }>;
  'DELETE /api/messages/:messageId':          E<Empty, { message: T.Message }>;
  'POST /api/messages/:messageId/reactions':  E<{ emoji: string }, { message: T.Message }>;   // 切换：有则删，无则加
  'POST /api/messages/:messageId/to-comment': E<Empty, { thread: T.CommentThread }>;
  'POST /api/attachments':                    E<FormData /* file */, { attachment: T.Attachment }>;
  'GET /api/search':                          E<{ q: string; channelId?: number; topicId?: number; limit?: number /* ≤ 50 */ }, { hits: T.SearchHit[] }>;
  'GET /api/live':                            E<Empty, { projects: T.ProjectPresence[] }>;

  // ---------- projects / files ----------
  'GET /api/projects':                        E<{ archived?: '1'; deleted?: '1' }, { projects: T.ProjectSummary[] }>;
  'POST /api/projects':                       E<{ name: string; channelId: number; template?: T.ProjectTemplate }, { project: T.ProjectDetail }>;
  'POST /api/projects/import':                E<FormData /* file: zip; name; channelId */, { project: T.ProjectDetail }>;
  'GET /api/projects/:projectId':             E<Empty, { project: T.ProjectDetail }>;
  'PATCH /api/projects/:projectId':           E<T.PatchProject, { project: T.ProjectDetail }>;
  'DELETE /api/projects/:projectId':          E<{ confirmName: string }, Ok>;
  'POST /api/projects/:projectId/undelete':   E<Empty, { project: T.ProjectDetail }>;
  'PUT /api/projects/:projectId/members/:userId':    E<{ role: Exclude<T.ProjectRole, 'owner'> }, { member: T.ProjectMember }>;
  'DELETE /api/projects/:projectId/members/:userId': E<Empty, Ok>;
  'POST /api/projects/:projectId/transfer':   E<{ userId: number }, { project: T.ProjectDetail }>;
  'POST /api/projects/:projectId/files':      E<{ path: string; kind: 'text' | 'folder'; text?: string }, { file: T.FileEntry }>;
  'POST /api/projects/:projectId/upload':     E<FormData /* file; dir; overwrite?: '1' */, { file: T.FileEntry; replaced: boolean }>;
  'PATCH /api/files/:fileId':                 E<{ path: string }, { files: T.FileEntry[] }>;  // 移动文件夹时返回所有受影响条目
  'DELETE /api/files/:fileId':                E<Empty, { deletedIds: number[] }>;
  'POST /api/projects/:projectId/files/from-attachment': E<{ attachmentId: number; path: string; overwrite?: boolean }, { file: T.FileEntry; replaced: boolean }>;
  'GET /api/projects/:projectId/search':      E<{ q: string /* ≥ 2 字符 */; caseSensitive?: '1' },
                                                { hits: Array<{ fileId: number; path: string; line: number; column: number; preview: string }>; truncated: boolean /* 每项目最多 2000 条 */ }>;
  'GET /api/projects/:projectId/quotes':      E<{ fileId?: number }, { messages: T.Message[] }>;

  // ---------- comments ----------
  'GET /api/projects/:projectId/threads':     E<{ status?: 'open' | 'resolved' | 'all'; fileId?: number }, { threads: T.CommentThread[] }>;
  'POST /api/projects/:projectId/threads':    E<T.CreateThread, { thread: T.CommentThread }>;
  'POST /api/threads/:threadId/messages':     E<{ body: string; clientNonce: string }, { message: T.Message; ignoredMentions: number[] /* 被 @ 但没有 comment.read 的人，不推送 */ }>;
  'PATCH /api/threads/:threadId':             E<{ resolved?: boolean; anchor?: T.AnchorInput }, { thread: T.CommentThread }>;
  'DELETE /api/threads/:threadId':            E<Empty, Ok>;
  'POST /api/threads/:threadId/promote':      E<{ topicId?: number /* 默认论文话题 */; note?: string }, { message: T.Message /* kind='quote'，promotedThreadId = threadId */ }>;

  // ---------- compile ----------
  'POST /api/projects/:projectId/compile':    E<{ mode?: C.CompileMode /* 默认 'chain'：先 fast 再 full */; force?: boolean }, C.CompileAccepted>;
  'POST /api/projects/:projectId/compile/stop': E<Empty, Ok>;
  'GET /api/projects/:projectId/compile':     E<Empty, { build: C.BuildView | null; job: C.CompileJobView | null; state: C.CompileStateView; worker: 'up' | 'down' }>;
  'GET /api/projects/:projectId/builds':      E<{ limit?: number /* ≤ 50，默认 20 */ }, { builds: C.BuildView[] }>;
  'GET /api/projects/:projectId/builds/:buildId/synctex/code': E<{ fileId: number; line: number; column?: number }, { positions: C.PdfPosition[] }>;
  'GET /api/projects/:projectId/builds/:buildId/synctex/pdf':  E<{ page: number; h: number; v: number }, { location: C.CodeLocation | null }>;
  'POST /api/projects/:projectId/compile/clear-cache': E<Empty, Ok>;

  // ---------- history ----------
  'GET /api/projects/:projectId/history':     E<{ before?: string /* '<createdAt>:<sha>' */; limit?: number; labeled?: '1' }, { commits: T.CommitView[]; hasMore: boolean; dirtySince: number | null /* history_state.dirty_since：有未快照的改动 */ }>;
  'GET /api/projects/:projectId/history/diff':E<{ from: string; to: string /* sha 或 'HEAD' */; path?: string }, { files: T.FileDiff[] }>;
  'GET /api/projects/:projectId/history/tree':E<{ sha: string }, { entries: T.TreeEntry[] }>;
  'GET /api/projects/:projectId/history/commits/:sha': E<Empty, { commit: T.CommitView }>;   // 一个快照（深链 /p/:id/history/<sha> 一次往返）；sha 不是本项目的快照 → 404
  'POST /api/projects/:projectId/history/snapshot': E<{ label?: string }, { commit: T.CommitView | null }>;
  'POST /api/projects/:projectId/history/restore':  E<{ sha: string; paths?: string[] }, { commit: T.CommitView; restored: string[]; deleted: string[] }>;
  'PUT /api/projects/:projectId/history/labels/:sha': E<{ label: string | null }, { commit: T.CommitView }>;
}

/** 二进制端点（不进 Api 表，前端直接拼 URL） */
export const BINARY = {
  fileRaw:     (fileId: number) => `/api/files/${fileId}/raw`,
  projectZip:  (projectId: number) => `/api/projects/${projectId}/zip`,
  artifact:    (projectId: number, buildId: string, name: C.ArtifactName) => `/api/projects/${projectId}/builds/${buildId}/files/${name}`,
  attachment:  (id: number, filename: string) => `/api/attachments/${id}/${encodeURIComponent(filename)}`,
  historyFile: (projectId: number, sha: string, path: string) => `/api/projects/${projectId}/history/file?sha=${sha}&path=${encodeURIComponent(path)}`,
  historyZip:  (projectId: number, sha: string) => `/api/projects/${projectId}/history/zip?sha=${sha}`,
} as const;
```

### 4.7 领域类型（`packages/shared/src/types.ts`，WP0 原样落地）

块末的 re-export 是 WP0 加的：§4.6 的 `api.ts` 用到 `T.ProjectPresence`，而它定义在 §5.6 的 `events.ts` 里。

```ts
import type { DEFAULT_RUNTIME_SETTINGS } from './settings.ts';

export type SiteRole = 'admin' | 'member' | 'guest';
export type ProjectRole = 'viewer' | 'commenter' | 'editor' | 'owner';
export type ChannelRole = 'admin' | 'member';
export type ChannelVisibility = 'public' | 'private';
export type NotifyLevel = 'all' | 'mentions' | 'none';
export type InviteKind = 'site' | 'channel' | 'project';
export type Compiler = 'pdflatex' | 'xelatex' | 'lualatex';
export type ShellEscape = 'off' | 'restricted' | 'full';
export type FileKind = 'text' | 'binary' | 'folder';
export type ProjectTemplate = 'blank' | 'article' | 'article-zh';   // article-zh = \documentclass{article} + 单独一行 \usepackage[UTF8]{ctex}，compiler = xelatex（§6.11）
export type ChannelProjectRole = 'none' | 'viewer' | 'commenter' | 'editor';
export type ColorIndex = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;              // DESIGN §3.4 的 8 个用户色号
export type TopicKind = 'general' | 'paper' | 'discussion';
export type AnchorState = 'ok' | 'modified' | 'detached';
export type SectionRef = { number: string | null /* '3.2'；无编号的节为 null */; title: string };

export interface UserSummary { id: number; username: string; displayName: string; colorIndex: ColorIndex; siteRole: SiteRole; disabled: boolean;
  online: boolean; lastSeenAt: number | null }                       // online 由 SSE 连接数决定（§5.6 user.presence）
export interface Me extends UserSummary { email: string | null; editorPrefs: EditorPrefs; mustChangePassword: boolean }
export interface EditorPrefs {                          // 默认值和界面见 DESIGN §2.9 个人设置
  fontSize: 12 | 13 | 14 | 16 | 18 | 20;              // 默认 14（DESIGN §2.4）
  lineHeight: 'compact' | 'normal' | 'wide';          // 1.33 / 1.6 / 2，默认 normal
  keymap: 'default' | 'emacs';
  spellLang: 'en' | 'off';
  theme: 'system' | 'light' | 'dark';                 // 默认 system；写到 <html data-theme>
  editorTheme: 'follow' | 'light';                    // 默认 follow；light = 编辑器始终用亮色
  motion: 'system' | 'reduce' | 'full';               // 默认 system；写到 <html data-motion>
  showRecentEdits: boolean;                           // 默认 true：显示别人最近插入的淡色底
  autoCompileTrigger: boolean;                        // 默认 true；false = 本人开着 PDF 也不上报 pdfOpen，不触发自动编译
  sendOnEnter: boolean;                               // 默认 true（Enter 发送、Shift+Enter 换行）
}
export interface SessionView { id: number; current: boolean; userAgent: string | null; ip: string | null; createdAt: number; lastUsedAt: number }
export type TokenScope = 'git:read' | 'git:write' | 'mcp';           // 个人访问令牌的权限（§7.6、§7.7）；git:write 含 git:read
export interface AccessTokenView { id: number; name: string; scopes: TokenScope[]; createdAt: number; lastUsedAt: number | null }
export interface AdminUserView extends UserSummary { email: string | null; createdAt: number; lastSeenAt: number | null; projectCount: number }
export interface AuditEntry { id: number; userId: number | null; action: string; target: string | null; data: unknown; at: number }

export interface Channel { id: number; slug: string; name: string; description: string; visibility: ChannelVisibility; position: number;
  archived: boolean; myRole: ChannelRole | null; notify: NotifyLevel | null; unread: number; mentions: number; liveProjectIds: number[];
  generalTopicId: number; lastMessageAt: number | null; memberCount: number;
  recentTopics: Array<{ id: number; title: string; unread: number }> /* 最近活跃的 ≤ 3 个，频道条目第二行用 */ }
export interface ChannelMember { userId: number; role: ChannelRole; joinedAt: number }
export interface Topic { id: number; channelId: number; kind: TopicKind; title: string; projectId: number | null; pinned: boolean;
  closed: boolean; resolved: boolean; pinnedMessageId: number | null; participantCount: number /* 发过言的人数 */;
  createdBy: number | null; createdAt: number; lastMessageAt: number | null;
  lastMessage: { authorId: number | null; preview: string /* ≤ 120 字符，Markdown 去格式 */ } | null;
  messageCount: number; unread: number; compileStatus: 'ok' | 'errors' | 'failed' | null /* 论文话题：最近一次 full 构建结果 */ }

export type MessageKind = 'text' | 'quote' | 'system';
export type MessageContainer = { kind: 'topic'; topicId: number } | { kind: 'thread'; threadId: number; projectId: number };
export interface Message { id: number; container: MessageContainer; authorId: number | null; kind: MessageKind;
  body: string; anchor: TextAnchor | null; anchorState: AnchorState | null; system: SystemEvent | null; replyToId: number | null;
  reactions: { emoji: string; userIds: number[] }[]; mentions: number[]; attachments: Attachment[];
  promotedThreadId: number | null;                                   // 从批注提升来的 quote 消息
  promotedThread: { replyCount: number; participantIds: number[]; resolved: boolean;
                   preview: string /* 线程第一条批注的正文，去掉 Markdown 格式，≤ 64 字符（DESIGN §4.6.1 "来自批注"行） */ } | null;   // 服务端顺带填；读者无 project.read 时为 null
  createdAt: number; editedAt: number | null; deleted: boolean; clientNonce: string | null }
export interface Attachment { id: number; filename: string; mime: string; size: number; width: number | null; height: number | null; url: string }
export interface TextAnchor {
  projectId: number; fileId: number | null; pathHint: string; lineHint: number; lineEnd: number;
  from: string; to: string;                // base64(Y.encodeRelativePosition)：from 的 assoc = 0，to 的 assoc = -1
  quotedText: string;                      // ≤ 4000 字符，超长截断并加 '…'
  section: SectionRef | null;              // 引用时光标所在的 outline 节
  sha: string | null;                      // 引用时 history.ensureSnapshot 的结果：一定包含被引用的文字（"查看当时版本"）
  redacted?: true;                         // 读者没有 project.read：quotedText/pathHint 为空、section 为 null、lineHint 为 0
}
export type AnchorInput = Omit<TextAnchor, 'projectId' | 'sha' | 'redacted'> & { fileId: number };
export interface PostMessage { body: string; clientNonce: string; replyToId?: number; quote?: AnchorInput & { projectId: number }; attachmentIds?: number[] /* ≤ 10 */ }
// 系统事件。注释里是发出它的 WP；前端渲染规格见 DESIGN §4.8（chip 或生命周期卡片）
export type SystemEvent =
  | { type: 'project_created'; projectId: number; by: number; template: ProjectTemplate | 'import' }                 // WP3，卡片
  | { type: 'member_joined'; userId: number; projectId: number | null; role: string; via: 'invite' | 'added' | 'self' } // WP1/WP2/WP3，chip
  | { type: 'topic_renamed'; from: string; to: string; by: number }                                                   // WP2，chip
  | { type: 'topic_moved'; topicId: number; fromChannelId: number; toChannelId: number; by: number }                  // WP2（论文换频道时由 moveProjectTopic 发），两边各一条，chip
  | { type: 'topic_state'; state: 'closed' | 'reopened' | 'resolved' | 'unresolved'; by: number }                      // WP2，chip
  | { type: 'project_renamed'; projectId: number; from: string; to: string; by: number }                              // WP3，chip
  | { type: 'project_archived'; projectId: number; archived: boolean; by: number }                                    // WP3，chip
  | { type: 'comments_digest'; projectId: number; userId: number; action: 'added' | 'resolved'; count: number;
      sections: string[]; threadIds: number[]; rev: number }                                                          // WP8，chip；见下
  | { type: 'moved_to_comment'; threadId: number; projectId: number; messageId: number; by: number }                  // WP2，chip
  | { type: 'version_labeled'; projectId: number; sha: string; label: string; by: number }                           // WP6，卡片
  | { type: 'history_restored'; projectId: number; sha: string; paths: string[] | null; by: number }                 // WP6，chip
  | { type: 'compile_failed'; projectId: number; state: 'failing' | 'recovered'; since: number; until: number | null;
      buildId: string; mainPath: string; compiler: Compiler;
      firstError: { path: string | null; fileId: number | null; line: number | null; message: string } | null;
      errors: number; lastEditorId: number | null; recoveredBy: number | null; rev: number };                        // WP4，§6.13，按失败期原位更新
// comments_digest：批注默认不进时间线（DESIGN §1.2），论文话题里只出现汇总行。
// systemKey = 'comments_digest:<action>:<projectId>:<userId>:<floor(now / 300000)>'，同一个人 5 分钟内的批注用 upsertSystem 原位合并（count、sections、threadIds 累加，rev + 1）。
// 没有 comment_promoted：提升到频道生成的是普通 quote 消息（§3.4）。
export interface SearchHit { message: Message; channelId: number; topicId: number; topicTitle: string; snippet: string /* 服务端转义后带 <mark> 的 HTML */ }

export interface CommentThread { id: number; projectId: number; fileId: number | null; from: string; to: string;
  quotedText: string; lineHint: number; pathHint: string; detachedAt: number | null; snapshotSha: string | null;
  createdBy: number; createdAt: number; resolvedAt: number | null; resolvedBy: number | null;
  promotedMessageId: number | null; originMessageId: number | null; messages: Message[] }
export interface CreateThread { fileId: number; from: string; to: string; quotedText: string; lineHint: number; body: string; clientNonce: string }

export interface ProjectSummary { id: number; name: string; channelId: number; topicId: number; myRole: ProjectRole;
  ownerId: number; createdAt: number; lastActivityAt: number; archived: boolean; deletedAt: number | null }
export interface ProjectSettings { compiler: Compiler; mainFileId: number | null; shellEscape: ShellEscape; autoCompile: boolean;
  formatCache: boolean; fastPass: boolean; memoize: boolean; includeOnly: string[] | null; includeOnlyBy: number | null;
  compileTimeoutMs: number | null; spellLang: 'en' | 'off'; channelRole: ChannelProjectRole }
export interface ProjectDetail extends ProjectSummary { settings: ProjectSettings; files: FileEntry[]; members: ProjectMember[] }
export type PatchProject = Partial<Omit<ProjectSettings, 'includeOnlyBy'>> & { name?: string; channelId?: number; archived?: boolean };
export interface ChannelProjectRow { project: ProjectSummary | { id: number; name: string; restricted: true };
  channelRole: ChannelProjectRole;           // 频道成员对这篇的默认权限（加入频道确认框用）
  lastBuild: { outcome: 'ok' | 'errors' | 'failed'; finishedAt: number } | null; lastEditorId: number | null; lastActivityAt: number }
export interface ProjectMember { userId: number; role: ProjectRole; source: 'explicit' | 'channel' }
export interface FileEntry { id: number; path: string; kind: FileKind; size: number; contentHash: string | null; updatedAt: number }

export interface CreateInvite { kind: InviteKind; targetId?: number; role: string; expiresInHours: number; maxUses: number | null; note?: string }
export interface InviteView { id: number; kind: InviteKind; targetId: number | null; targetName: string | null; role: string;
  expiresAt: number; maxUses: number | null; useCount: number; createdBy: number; createdAt: number; revoked: boolean; note: string | null }
export interface InviteLookup { valid: boolean; reason?: 'expired' | 'revoked' | 'used_up' | 'unknown'; kind: InviteKind;
  targetName: string | null;                 // 论文名或频道名；站点邀请为 null。邀请无效时只给 inviterName，其余为 null（不泄露更多信息）
  channelName: string | null;                // 项目邀请：项目所在频道
  memberCount: number | null;                // 目标的成员数（项目只计显式成员）
  role: string; inviterId: number; inviterName: string; expiresAt: number;
  maxUses: number | null; useCount: number;  // "还能用 3 次" = maxUses − useCount
  loggedIn: boolean; myCurrentRole: string | null;    // 已登录且已是目标成员时为当前角色（"你已经是这篇论文的编辑者"）
  targetId: number | null;                   // 项目或频道 id（[打开论文] / [打开频道]）；站点邀请与无效邀请为 null
  suggestedColorIndex: ColorIndex | null }   // 注册时预选的色号：组里用的人最少的那个（与注册的缺省规则同一个 pickColorIndex）；无效邀请为 null

export interface ProjectRow { id: number; name: string; channelId: number; channelRole: ChannelProjectRole;
  mainFileId: number | null; compiler: Compiler; shellEscape: ShellEscape; autoCompile: boolean; formatCache: boolean; fastPass: boolean;
  memoize: boolean; includeOnly: string[] | null; includeOnlyBy: number | null; compileTimeoutMs: number | null; spellLang: 'en' | 'off';
  createdBy: number; createdAt: number; archivedAt: number | null; deletedAt: number | null }

export type SnapshotTrigger = 'idle' | 'interval' | 'manual' | 'pre-restore' | 'restore' | 'import' | 'shutdown' | 'anchor'
  | 'pull' | 'push';                                               // pull：git fetch 前存下网页上的改动；push：git push 进来的提交（§7.6）
export interface CommitView { sha: string; parentSha: string | null; authorId: number | null; coauthorIds: number[]; trigger: SnapshotTrigger;
  label: string | null; message: string; filesChanged: number; additions: number; deletions: number; createdAt: number;
  sections: string[] /* 改动涉及的节，如 '3.2 Setup'（§7.4） */;
  viaAgent: boolean /* phase two：包含 AI 助手经 MCP 写的改动（§7.7） */ }
export interface FileDiff { path: string; oldPath: string | null; status: 'A' | 'M' | 'D' | 'R'; binary: boolean; tooLarge: boolean;
  oldSize: number | null; newSize: number | null; hunks: DiffHunk[] }
export interface DiffHunk { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: Array<{ t: ' ' | '+' | '-'; s: string }> }
export interface TreeEntry { path: string; kind: 'text' | 'binary'; size: number }

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K] };
export type RuntimeSettings = typeof DEFAULT_RUNTIME_SETTINGS;   // 定义见 §10.5（shared/settings.ts）
export interface PublicSettings {                                 // 所有已登录用户可见的子集
  site: RuntimeSettings['site'];
  limits: Pick<RuntimeSettings['limits'], 'maxUploadMb' | 'maxTextFileMb' | 'maxProjectMb' | 'maxImportFiles' | 'maxCollaboratorsPerProject'
    | 'editorsCanInvite' | 'membersCanCreateChannels' | 'inviteMaxHours'>;
  editor: RuntimeSettings['editor'];                               // recentEditWindowMin、activeThresholdMs
  compile: Pick<RuntimeSettings['compile'], 'autoIdleMs' | 'fastTimeoutMs' | 'fullTimeoutMs' | 'allowFullShellEscape' | 'maxProjectTimeoutMs'
    | 'allowedCompilers' | 'defaultCompiler' | 'memoize'>;
  engineImpl: string | null;                                       // worker 上报，如 'texlive-2026'；worker 不在线时为 null
}
export interface BootInfo { workerUrl: string; worker: import('./worker-protocol.ts').WorkerHealth | null; dataDir: string;
  nodeVersion: string; sqliteVersion: string; gitVersion: string; version: string }
export type ProjectAction = 'project.read' | 'collab.connect' | 'compile.run' | 'compile.stop' | 'comment.read' | 'comment.write'
  | 'comment.moderate' | 'file.write' | 'settings.compile' | 'history.write' | 'invite.create' | 'members.manage' | 'project.admin' | 'shell.full';
export type ChannelAction = 'channel.read' | 'channel.join' | 'message.post' | 'message.editOwn' | 'message.deleteOwn'
  | 'message.moderate' | 'topic.manage' | 'channel.manage';

// presence（§5.7）、编译（§6.2）类型也从 index.ts 导出

// WP0 addition (not in §4.7): api.ts refers to T.ProjectPresence, which §5.6 defines in events.ts.
// Re-exported here so the verbatim api.ts resolves; see docs/wp/WP0-shared.md.
export type { ProjectPresence, PresenceUser } from './events.ts';
```

---

## 5. 实时层

### 5.1 拓扑与接线

```
浏览器标签页
 ├─ 1 条 WebSocket  wss://host/collab   ← HocuspocusProviderWebsocket（共享；maxDelay 8000）
 │    ├─ HocuspocusProvider name="presence:<projectId>"   （打开项目就连；另走 NetPing / NetPong stateless 消息，§5.5）
 │    ├─ HocuspocusProvider name="file:<fileId>"           （当前文件；配一个 IndexeddbPersistence 'lt:<userId>:file:<fileId>'）
 │    └─ 最多保留 8 个 file: provider（LRU；有未同步修改的不关），切回来时不用重新同步
 ├─ IndexedDB       lt:<userId>:file:<fileId>（y-indexeddb，每个打开过的文件一个库）、labtex/kv（Query 缓存快照，§8.3）
 ├─ Service Worker  /sw.js                                  ← 只缓存应用外壳和带哈希的静态资源，不碰 /api、/collab（§8.9）
 └─ 1 条 SSE        https://host/api/events                ← 全站事件：消息、话题、批注、编译、presence 汇总、文件树
```

频道页只连 SSE，不连 Hocuspocus；"直播中的论文"侧栏的数据走 SSE 的 `presence.project` 事件。

服务端接线：`main.ts`（WP0）拿到 `serve()` 返回的 `http.Server` 后，调用 `attachCollab(server)`（WP3，从 `collab/index.ts` 导出）。下面的代码照抄 Hocuspocus 4.7.1 `packages/server/src/Server.ts`（MIT），包括 pong 时调用 `touch()`：

```ts
import crossws from 'crossws/adapters/node';
const ws = crossws({
  idleTimeout: 20,                       // labtex：秒；顶层选项，不在 serverOptions 里。每 20 s 发一次 ping，上一轮没回 pong 就断（默认 30）
  serverOptions: { maxPayload: 32 * 1024 * 1024 },
  // 开（WP3 实测后决定，见下面"心跳与死连接"一段）：serverOptions.perMessageDeflate = { threshold: 1024, zlibDeflateOptions: { level: 3 }, serverNoContextTakeover: true }
  hooks: {
    open(peer) {
      const c = hocuspocus.handleConnection(peer.websocket as any, peer.request as Request);
      (peer as any)._c = c;
      (peer.websocket as any).on?.('pong', () => c.touch());     // 健康但静默的客户端不会触发空闲超时
    },
    message(peer, m) { (peer as any)._c?.handleMessage(m.uint8Array()); },
    close(peer, e)   { (peer as any)._c?.handleClose({ code: e.code, reason: e.reason }); },
    error(peer, err) { log.warn('ws error', { peer: peer.id, err: String(err) }); },
  },
});
server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url ?? '/', 'http://x');
  if (pathname !== '/collab' || !originAllowed(req.headers.origin)) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
  ws.handleUpgrade(req, socket, head);
});
```

**心跳与死连接（2026-10-14 追加，latency-verify.md G9）**：crossws 0.4.15 的 `idleTimeout` 缺省 30 s，死连接要 30–60 s 才判出；labtex 设成 20（顶层选项，单位秒），判死缩短到 20–40 s，同时满足 REQUIREMENTS"WebSocket ping 间隔 ≤ 25 s"（Cloudflare 免费版约 100 s 空闲断开）。Hocuspocus 的 `timeout` 只做空闲关闭，不替代 ping。`perMessageDeflate` **开**，参数 `{ threshold: 1024, level 3, serverNoContextTakeover: true }`（小于 1 KiB 的按键 update 不压，避免每个连接常驻一份压缩上下文）。WP3 的测量（`collab/deflate-measure.test.ts`，`LABTEX_MEASURE=1`）：首次同步 core → 客户端，70 KB 的文本 70 227 → 32 256 B，300 KB 300 227 → 125 944 B，680 KB 680 225 → 284 740 B（2.2–2.4 倍）；按键 A → B 的延迟开关都在 1.5 ms 以内，差别在噪声里。TLS 不压缩，Caddy 的 `encode` 不碰 `/collab`（§10.1，D11），所以这是冷打开大论文时实实在在少传的字节。

我们自己调 `handleConnection`，所以 `onRequest`、`onUpgrade`、`onListen` 这三个 hook 不会触发，也用不到。**备选**（robust R1）：如果这种接线在空闲超时上和官方 `Server` 行为不一致，就在 `127.0.0.1:3002` 上起官方 `Server`，由 upgrade 分发器把 socket 原样转发过去。对外仍然只有一个端口。WP3 的验收（§11）覆盖这一点。

### 5.2 文档命名（`shared/docnames.ts`）

| 文档名 | 正则 | 内容 | 持久化 | 只读规则 |
|---|---|---|---|---|
| `file:<fileId>` | `^file:[1-9]\d{0,15}$` | `Y.Text 'content'` + `Y.Array 'recent'` | `doc_updates` + `doc_state`（§3.4） | `readOnly = !can(role, 'file.write', { archived })`（viewer、commenter 只读；归档项目所有人只读，§5.4） |
| `presence:<projectId>` | `^presence:[1-9]\d{0,15}$` | 空 Y.Doc，只用 awareness | 不持久化 | 始终 `readOnly = true`：只读连接的文档更新不会被应用（`MessageReceiver.ts` 第 234、276 行），但 awareness 照样转发 |

文档名用 fileId 而不是路径，所以文件改名或移动时文档身份不变。

```ts
export const fileDoc = (fileId: number) => `file:${fileId}` as const;
export const presenceDoc = (projectId: number) => `presence:${projectId}` as const;
export type DocName = { kind: 'file'; id: number } | { kind: 'presence'; id: number };
```

签名：`parseDocName(name: string): DocName | null`（实现在同一文件）。只认上表两个正则：前导零、符号、空白、未知前缀、超过 `Number.MAX_SAFE_INTEGER` 的 id 一律返回 null，调用方拒绝连接。

### 5.3 Awareness 结构（`shared/awareness.ts`）

```ts
export type RelPosJSON = { type?: { client: number; clock: number } | null; tname?: string | null;
                           item?: { client: number; clock: number } | null; assoc?: number };   // Y.relativePositionToJSON 的输出

export interface AwarenessUser { id: number; name: string;
  colorIndex: ColorIndex;   // DESIGN §3.4 的色号；同一文件两人色号相同时，后进来的人光标画虚线（DESIGN §2.4）
  color: string;            // awarenessColors(i).color = 'var(--lt-user-<i>)'
  colorLight: string }      // awarenessColors(i).colorLight = 'color-mix(in srgb, var(--lt-user-<i>) var(--lt-user-sel-alpha), transparent)'；必须显式给（§0.5 第 7 条）
// 写 CSS 变量而不是色值：y-codemirror.next 把这两个字符串原样写进 inline style，同一个人在亮暗两套主题下就各用各的值。
// main 分支和 0.3.6 发布版都已核对：两个字符串不经解析直接进 inline style（§0.5 第 7 条，WP7）。labtex 自己的远端光标
// （WP7 的 presence/remote-cursors.ts）不读这两个字段，按 colorIndex 取 var(--lt-user-N)；它们照写，给任何 y-codemirror 客户端用。

/** file:<id> 文档上的 awareness：y-codemirror.next 的原生字段 + tabId */
export interface FileAwareness {
  user: AwarenessUser;
  tabId: string;                                                // 与同一标签页 ProjectPresenceState.tabId 相同，由 CollabSession 在每个 file provider 上写入
  cursor?: { anchor: RelPosJSON; head: RelPosJSON } | null;     // WP7 的 remote-cursors.ts 写（编码同 y-codemirror）；服务端不校验，读的人自己用 RelPosJSONSchema 校验
}

/** presence:<projectId> 文档上的 awareness，对应需求里的 {user, file, cursor(RelativePosition), section} */
export interface ProjectPresenceState {
  v: 1;
  user: AwarenessUser;
  tabId: string;                                                  // 每个标签页一个随机 id
  fileId: number | null;                                          // 正在看或改的文件
  cursor: { fileId: number; head: RelPosJSON; line: number } | null;  // line 只是提示
  section: { number: string | null; title: string; level: number; line: number } | null;  // 光标所在的 outline 节（fileId 这个文件里），WP7 算出；number 按主文件的 \input/\include 树连续编号（shared/sections.ts numberInDocument），主文件够不到的文件不编号
  viewport: { fromLine: number; toLine: number } | null;          // "跟随"时同步滚动用
  mode: 'editing' | 'viewing' | 'idle';                           // 见下
  pdfOpen: boolean;                                               // PDF 面板可见，且 document.visibilityState === 'visible'，且 EditorPrefs.autoCompileTrigger
  following: number | null;                                       // 正在跟随的 userId（暂停期间仍保留）
  followPaused: boolean;                                          // 跟随已暂停（本地有输入）
  lastInputAt: number;                                            // 最近一次键入、移动光标或滚动的时间（DESIGN 里叫"活动"）
}

/** file 文档里 Y.Array('recent') 的元素："别人最近 N 分钟插入的文字淡色底" */
export interface RecentEdit { u: number; from: RelPosJSON /* assoc 0 */; to: RelPosJSON /* assoc -1 */; at: number }

export const YDOC_TEXT = 'content';
export const YDOC_RECENT = 'recent';
```

同一文件里另有 zod schema（WP0 实现，对象一律 strict）：`ProjectPresenceStateSchema: z.ZodType<ProjectPresenceState>`（服务端 `beforeHandleAwareness` 用它校验，§5.4）、`AwarenessUserSchema`、`RelPosJSONSchema`、`RecentEditSchema`，以及 `PRESENCE_SECTION_TITLE_MAX = 200`（`section.title` 的上限）。

**mode**：`now − lastInputAt > editor.activeThresholdMs`（默认 60 000，管理员可调，在 `PublicSettings` 里）→ `idle`；否则有 `file.write` 的是 `editing`，只读角色是 `viewing`。频道侧栏"正在编辑"区只收"存在 `mode = 'editing'` 的用户"的论文（DESIGN §2.2）。

**更新频率**：`fileId`、`section`、`mode`、`pdfOpen`、`following`、`followPaused` 一变就立即发；`cursor` 和 `viewport` 节流 250 ms；`lastInputAt` 最多 15 s 一次。y-protocols 自带 15 s 续期、30 s 超时。

**`lastInputAt` 用服务端的时钟**：collab 的 `beforeHandleAwareness`（`collab/presence.ts InputStamps`）在一个状态的 `lastInputAt` 变了时，把它换成服务端收到这条更新的时间；某个 client id 第一次出现时带的值保留，但不晚于服务端的 now。client 断开、文档卸载时忘掉。所以别的浏览器、`PresenceUser.lastInputAt` 和上面的 idle 判定看到的都是服务端时钟，客户端时钟走快走慢都不影响。web 拿别人的 `lastInputAt` 和现在比较时用服务端时间（`app/server-clock.ts serverNow()`：每次 SSE `hello` 记下 `serverTime − Date.now()` 的偏移）；自己标签页的状态仍用本地时钟。

**三层"看到别人在哪"**（需求原文；尺寸、颜色、动效以 DESIGN §2.4、§4.4、§4.5 为准，这里只定数据规则）：

1. **编辑器里**：`yCollab(ytext, null, { undoManager })` 只管同步和撤销；远端光标、选区和名字标签由 WP7 的 `features/editor/presence/remote-cursors.ts` 自己画（CodeMirror 的两个 layer），它也把我的选区写进 file awareness 的 `cursor`（编码同 y-codemirror）。类名沿用 y-codemirror.next 的（DESIGN §2.4"远程光标"：2 px 竖线、顶端 6×6 小旗、名签在对方动过后显示 3 s、被我跟随的人名签常驻、选区 22% / 28%）。不用 y-codemirror 自带的 `yRemoteSelections`：0.3.6 的光标 widget 只按颜色比较、DOM 上没有 client 标识，做不到"动过后显示 3 s""跟随时常驻""同色号画虚线"（WP7）。
2. **文件树**：presence 里 `fileId` 相同的用户头像（DESIGN §4.5 PresenceBadge）。
3. **outline**：只有 `st.fileId === 当前大纲所属的 fileId`，并且 `st.section.line ∈ [item.line, 下一节的 line)`，才把头像挂到这一节旁边；不比较文件会把别的文件里同一行号的人挂错。多文件项目再加一条：大纲里 `\input{…}` / `\include{…}` 那一行，挂上"正在那个文件里的人"——按 lezer 解析出的路径（补 `.tex`、相对主文件目录）对上 presence 的 `fileId → path`。

**跟随模式**（状态机，和 DESIGN §2.4 的提示条一一对应）：

```
idle ──点头像 / ?follow=<id>──► following ──本地 wheel / keydown / pointerdown──► paused
                                    ▲                                              │
                                    └──────────── 点提示条"点此回到 张三" ─────────┘
following / paused ──Esc，或对方断线（presence 里没有他的状态）满 3 s──► ended（提示"张三 已离开"，然后回到 idle）
```

- `following` 期间：本地 presence 写 `following = userId`、`followPaused = false`；`paused` 期间 `following` 不变、`followPaused = true`，被跟随者那边据此仍把他算作"被跟随"。
- 选被跟随者的哪个标签页：在 presence 里取 `lastInputAt` 最大的那个状态的 `tabId`，再在 file 文档的 awareness 里找同一 `tabId` 的光标。
- 对方 `fileId` 变了：`following` 时打开对应文件；`paused` 时只更新提示条文案（"张三 已移到 §4 · 点此跟上"）。
- 滚动依据：对方 `lastInputAt` 在最近 300 ms 内（正在打字或移动光标）→ 按他的 `cursor.head` 居中（`EditorView.scrollIntoView(pos, { y: 'center' })`，每秒最多 10 次）；否则 → 按他的 `viewport` 同步滚动。两者不同时生效。

**最近插入淡色底**：

- editor 角色的客户端把一次"输入突发"记成一条 `RecentEdit`，追加到 `Y.Array('recent')`。停顿超过 2 s 或光标跳走，一次突发就结束。
- 其他客户端对时间窗口内（`editor.recentEditWindowMin`，默认 10 分钟）、作者不是自己的区间加 `Decoration.mark`（`EditorPrefs.showRecentEdits = false` 时不加）。颜色用作者色 `var(--u)`，透明度 = `--lt-user-recent-alpha`（亮 10%、暗 16%，DESIGN §3.4）乘以档位系数：插入后 `[0, N/3)` 为 1、`[N/3, 2N/3)` 为 0.66、`[2N/3, N)` 为 0.33，到 N 消失；只在跨档时重绘。
- 服务端在 `onLoadDocument` 时清掉过期条目；数组超过 500 条时，客户端删掉自己最旧的。
- `Y.UndoManager` 只跟踪 `content`，不包括 `recent`。

### 5.4 服务端 Hook 规格（`server/src/collab/hocuspocus.ts`，WP3）

```ts
interface CollabContext { userId: number; sessionId: number; projectId: number; fileId: number | null; role: ProjectRole; user: AwarenessUser }
const ORIGIN_SYSTEM = (ctx: { userId: number | null; reason: ChangeOrigin['reason'] }) => ({ source: 'local' as const, context: ctx });

const hocuspocus = new Hocuspocus<CollabContext>({
  name: 'labtex', quiet: true,
  timeout: 60_000, debounce: 2_000, maxDebounce: 10_000, unloadImmediately: true,   // 都是 v4 的默认值，这里显式写出来
  flushDelay: 0,                    // 默认值，显式写出：广播只在同一轮事件循环里合并。不许改成正数（每个按键都会多等这么久才发给别人）

  async onAuthenticate({ documentName, token, requestHeaders, connectionConfig }) {
    // 同一主机的别的站点可能种了同名 cookie：sessionFromCookieHeader 依次试每个 labtex_sid（最多 4 个，WP0 http/session.ts）
    const sess = token ? sessions.lookup(token) : sessionFromCookieHeader(sessions, requestHeaders.get('cookie'));
    if (!sess) throw Object.assign(new Error('unauthenticated'), { reason: 'unauthenticated' });
    const dn = parseDocName(documentName);
    const projectId = dn?.kind === 'file' ? textFileProject(dn.id) : dn?.id;   // 文件不存在、不是 text、或项目已删除 → undefined
    const role = projectId ? access.projectRole(sess.userId, projectId) : null;
    if (!dn || !projectId || !role) throw Object.assign(new Error('forbidden'), { reason: 'forbidden' });
    const archived = db.get<{ a: number | null }>(`SELECT archived_at AS a FROM projects WHERE id = ?`, projectId)?.a != null;
    connectionConfig.readOnly = dn.kind === 'presence' ? true : !can(role, 'file.write', { archived });   // 归档项目只读
    return { userId: sess.userId, sessionId: sess.sessionId, projectId, fileId: dn.kind === 'file' ? dn.id : null, role,
             user: { id: sess.userId, name: sess.user.displayName, colorIndex: sess.user.colorIndex, ...awarenessColors(sess.user.colorIndex) } };
  },

  async onLoadDocument({ documentName, document }) {
    const dn = parseDocName(documentName)!;
    if (dn.kind === 'presence') return document;
    const st = db.get<{ ystate: Uint8Array; last_seq: number }>(`SELECT ystate, last_seq FROM doc_state WHERE file_id=?`, dn.id);
    if (!st) throw new Error('doc_state missing');                // 建文本文件时就写 doc_state（§5.4.1）
    Y.applyUpdate(document, st.ystate);
    for (const u of db.all<{ payload: Uint8Array }>(`SELECT payload FROM doc_updates WHERE file_id=? AND seq>? ORDER BY seq`, dn.id, st.last_seq))
      Y.applyUpdate(document, u.payload);                           // 崩溃恢复：重放未合并的日志
    pruneRecent(document, settings.get().editor.recentEditWindowMin);
    document.flush();                                               // 丢掉加载时排进的那次批量广播，否则第一个连接在 SyncStep2 之后还会再收到一遍正文
    return document;                                                // 这里的 apply 发生在 onUpdate 注册之前，不会触发 onChange（§0.5 第 6 条）
  },

  async onChange({ documentName, update, transactionOrigin, context }) {
    const dn = parseDocName(documentName); if (dn?.kind !== 'file') return;
    const userId = originUserId(transactionOrigin, context);       // connection → context.userId；local → origin.context.userId；否则 null
    db.run(`INSERT INTO doc_updates(file_id, payload, user_id, created_at) VALUES (?,?,?,?)`, dn.id, update, userId, Date.now());  // 同步写
  },

  async afterLoadDocument({ documentName, document }) {           // 只观察正文，不观察 recent 数组
    const dn = parseDocName(documentName)!; if (dn.kind !== 'file') return;
    document.getText(YDOC_TEXT).observe((evt, tr) => {
      const chars = evt.delta.reduce((n, op) => n + (typeof op.insert === 'string' ? op.insert.length : 0) + (op.delete ?? 0), 0);
      docs.emitChanged({ projectId: projectOfFile(dn.id), fileId: dn.id, userId: originUserId(tr.origin), kind: 'edit', chars });
    });
  },

  async onStoreDocument({ documentName, document }) {             // 防抖 2 s，最长 10 s
    const dn = parseDocName(documentName)!; if (dn.kind !== 'file') return;
    const text = document.getText(YDOC_TEXT).toString();
    const bytes = Buffer.from(text, 'utf8'); const hash = sha256hex(bytes); const now = Date.now();
    db.tx(() => {
      const maxSeq = db.get<{ m: number | null }>(`SELECT max(seq) m FROM doc_updates WHERE file_id=?`, dn.id)!.m ?? 0;
      db.run(`UPDATE doc_state SET ystate=?, text=?, text_hash=?, last_seq=max(last_seq, ?), updated_at=? WHERE file_id=?`,
             Y.encodeStateAsUpdate(document), text, hash, maxSeq, now, dn.id);
      db.run(`DELETE FROM doc_updates WHERE file_id=? AND seq<=?`, dn.id, maxSeq);
      db.run(`UPDATE files SET content_hash=?, size=?, updated_at=? WHERE id=?`, hash, bytes.length, now, dn.id);
    });
    docs.emitStored({ projectId: projectOfFile(dn.id), fileId: dn.id, doc: document, text });   // WP8 的游离检测订阅它
  },

  async beforeHandleAwareness({ documentName, document, connection, context, states, removedClients }) {  // 防冒充、防删改他人条目、防跨项目泄露、防撑爆广播
    if (!context) return;
    // 一条连接只能设置或删除自己引入过的 client id、同一用户另一条连接持有的 id（标签页重连时 id 不变），
    // 以及它还没有 id 时的一个新 id；其余从 states 和 removedClients 里删掉
    dropForeignClients(document, connection, context.userId, states, removedClients);
    const isPresence = parseDocName(documentName)?.kind === 'presence';
    for (const [clientId, st] of states) {
      if (!st || typeof st !== 'object') continue;
      (st as any).user = context.user;                              // user 一律改成服务端认定的身份（tabId 不改）
      if (isPresence) {
        const r = ProjectPresenceStateSchema.safeParse(st);         // section.title ≤ 200 字符等
        if (!r.success) { states.delete(clientId); continue; }
        // fileId、cursor.fileId 必须属于 context.projectId，否则置 null（查 files WHERE id=? AND project_id=?，带缓存）
        sanitizeFileRefs(st as ProjectPresenceState, context.projectId);
      }
      if (Buffer.byteLength(JSON.stringify(st)) > 4096) states.delete(clientId);   // 单个状态序列化后 ≤ 4 KiB
    }
  },

  async onAwarenessUpdate({ documentName }) { const dn = parseDocName(documentName); if (dn?.kind === 'presence') presence.markDirty(dn.id); },
  async onDisconnect({ documentName })      { const dn = parseDocName(documentName); if (dn?.kind === 'presence') presence.markDirty(dn.id); },
  async afterUnloadDocument({ documentName }) { const dn = parseDocName(documentName); if (dn?.kind === 'presence') presence.markDirty(dn.id); },   // 最后一个人离开后发一次"没人了"

  async onStateless({ connection, documentName, payload }) {     // NetPing（§5.5，shared/netq.ts）；只读连接也收得到 stateless
    if (parseDocName(documentName)?.kind !== 'presence') return;
    const ping = parseNetPing(payload); if (!ping) return;          // 不是 ping 的 stateless 留给别的用途
    connection.sendStateless(JSON.stringify({ t: 'pong', i: ping.i } satisfies NetPong));   // 先回 pong（只回这条连接），再记样本
    netStats.record(connection.context.userId, { rtt: ping.rtt, dlKbps: ping.dlKbps }, Date.now());
  },
});
```

`beforeHandleAwareness` 里 `states.delete(clientId)` 能让 Hocuspocus 丢弃这一条状态（WP3 已验证，`collab.test.ts`；原先列为 UNVERIFIED，备用做法是把该状态原地清成最小状态 `{ v: 1, user, tabId: '', fileId: null, cursor: null, section: null, viewport: null, mode: 'idle', pdfOpen: false, following: null, followPaused: false, lastInputAt: 0 }`，不再需要）。

`onStateless`（2026-10-14 追加）：Hocuspocus 处理 stateless 消息时不检查 readOnly（latency-verify.md G5 已核对 `MessageReceiver`），所以始终只读的 `presence:` 文档也能承载 NetPing。pong 必须在 `record()` 之前、同步发出，不能等任何 I/O。测试用 `fakeServices().netStats.recorded` 断言样本。`/collab` upgrade 里需要客户端地址时（日志、将来的限流）用 `clientIpOf(req, deps.config)`（§4.1）。

**存不进去的文档留在内存里**（final review 2026-10-19，`collab/hocuspocus.ts`）：`onStoreDocument` 或改动日志的插入失败（磁盘满：SQLITE_FULL / IOERR）时，这个文件文档记为"未保存"。最后一个人离开后 `beforeUnloadDocument` 拒绝卸载它（先存），另有定时器每 15 s（`storeRetryMs`）重试一次存储，存进去以后才卸载。编辑因此不会在卸载时丢掉，空间恢复后自动落盘；同一时间 `/healthz` 是 503（§4.4 #87）。

#### 5.4.1 新建文本文件与服务端写入

- **新建文本文件**（`DocService.writeFile`，kind=text）：在一个事务里插入 `files` 行，并插入 `doc_state` 行。`ystate` 的生成方式：新建一个 `Y.Doc`，`getText('content').insert(0, text)`，再 `encodeStateAsUpdate`。
- **覆盖已有文本**（恢复历史、上传覆盖）：用 `replaceText`：

  ```ts
  const c = await hocuspocus.openDirectConnection(fileDoc(id), { userId: origin.userId, reason: origin.reason });
  await c.transact(doc => replaceRange(doc.getText(YDOC_TEXT), newText));
  await c.disconnect();
  ```

  第二阶段加了 `replaceTextIf(fileId, expected, text, origin)`：同一个事务里先比较当前全文是否仍等于 `expected`，不等就什么都不改并返回 `stale`。git push（§7.6）和 MCP（§7.7）先读、再算、再写，用它保证读写之间别人打的字不会被覆盖。

  `replaceRange` 逐行 diff（`collab/text.ts textEdits()`：Myers O((N+M)·D)；插入加删除的行超过 2000 或超过 2000 万步时先用只出现一次的行做锚点（patience），锚点之间再用 Myers），改动的行段再按字符收窄（两边行数相同时逐行收窄）。每段改动单独删+插，从后往前在同一个事务里执行；未改动的行保留原来的 item，所以落在未改动区域的光标、批注锚点和最近插入标记都不动，别人正在改的那一行也不会被整段替换掉。`DirectConnection.transact` 的 origin 是 `{ source: 'local', context }`，会触发 `onChange`，因此也会写进日志，`user_id` 取自 context。
- **freshness**：`DocService.getText()` 先看 `hocuspocus.documents.get(fileDoc(id))` 是否存在。存在就用内存里的 `Y.Text.toString()`（比 DB 新，最多新 10 s）。不存在就读 `doc_state.text`；如果还有 `seq > last_seq` 的日志行（崩溃后尚未加载过），就在一个临时 `Y.Doc` 里重放后取文本。
- **撤权**：角色变化、被移出项目或频道、会话被吊销、用户被禁用时，`collab.disconnectUser(projectId|null, userId)` 遍历文档的 `getConnections()`，把 `context.userId` 匹配的连接关掉。客户端会自动重连，重新走 `onAuthenticate`，拿到新的 readOnly，或者被拒绝。
- **文件删除**：先 `collab.closeFile(fileId)` 关掉连接并卸载文档，再删行（`doc_state`、`doc_updates` 级联删除）。
- **大小限制**：WebSocket 单帧最大 32 MiB。单个文本文件最大 `limits.maxTextFileMb`（默认 4 MiB），在上传和新建时检查；编辑中超出只记警告，不打断编辑。

### 5.5 前端 CollabSession（`web/src/app/contracts.ts` 定义，WP3 实现，WP7/WP8/WP9 消费）

下面是文件里 §5.5 那一段的原文。WP0.5 改了 `openFile` 的语义（本地优先），给 `FileHandle` 加了 `serverSynced` 和 `whenServerSynced()`，并在注释里写明本地库命名、清理规则、NetPing 循环和"先探测再重连"；中文说明见块后的"实现要点"。

```ts
export type CollabStatus = 'connecting' | 'connected' | 'offline';

/**
 * WP0.5 additions (docs/contract-changes.md "WP0.5 · CollabSession"; REQUIREMENTS 访问速度;
 * docs/research/latency-verify.md G1, G2, G5):
 *
 * Local-first files. Every file provider is paired with a y-indexeddb `IndexeddbPersistence` on the same
 * Y.Doc, database name `lt:<userId>:file:<fileId>` (per user, so a shared browser never mixes accounts).
 * openFile() loads the local copy first (bounded wait), then attaches the provider, so the sync handshake
 * exchanges only the differences. If the local load applied content (IndexedDB had updates for the file),
 * openFile resolves right after it — no network round trip — with `serverSynced = false`, and the server state
 * merges in when the provider's first `synced` arrives. Otherwise it resolves on that first server sync, with
 * `serverSynced = true`. Edits made before the server sync are kept locally and sent when it connects; they
 * count in unsyncedCount(). The session deletes a project's databases when it is removed or access to it is
 * revoked (`project.removed`); the app shell deletes every `lt:<userId>:*` database on an explicit logout
 * (stores/session.ts signOut). An expired session (401) keeps them: they may hold edits the server has not seen.
 *
 * Connection quality. The session runs the NetPing loop of @labtex/shared netq.ts on the presence document
 * (app/netping.ts createNetPinger: NET_PING_INTERVAL_MS while visible, NET_PING_HIDDEN_INTERVAL_MS while
 * hidden), which feeds app/stores/net.ts; it reports its socket with useNet.setTransportUp(status !== 'offline').
 * On app/net.ts onNetworkChange 'online', 'connection-change' and 'resume' it first probes with one ping
 * (NetPinger.probe(), timeout max(5 s, 3 × the current RTO estimate) = netProbeTimeoutMs()) and reconnects the
 * socket only when the probe fails — never blindly on `visibilitychange`: a reconnect costs a handshake and a
 * resync of every open document, a probe one round trip. A scheduled ping that times out
 * (NetPingerOptions.onTimeout) is handled the same way. Without an open socket there is nothing to probe: on
 * 'online' / 'connection-change' the session then connects at once instead of waiting out the provider's
 * backoff (1 s doubling to 30 s, latency-verify.md G2).
 */
export interface CollabSession {
  readonly projectId: number;
  readonly presence: { awareness: Awareness; states(): Map<number, ProjectPresenceState>; setLocal(p: Partial<ProjectPresenceState>): void;
                       onChange(cb: () => void): () => void };
  /**
   * 复用 LRU 里的 provider。IndexedDB 里有这个文件的内容时，本地加载完就 resolve（serverSynced = false）；
   * 没有时第一次服务端 synced 后 resolve（serverSynced = true）。见上面的 WP0.5 说明
   */
  openFile(fileId: number): Promise<FileHandle>;
  /** 手动编译前调用：等所有已打开文件的 provider.unsyncedChanges 归零，最多等 timeoutMs。归零返回 true，超时返回 false */
  waitForSynced(timeoutMs: number): Promise<boolean>;
  unsyncedCount(): number;                                  // beforeunload 和 waitForSynced；横幅用 unsyncedFiles()
  unsyncedFiles(): number;                                  // 有未确认修改的文件数（离线横幅 "N 个文件有未同步的修改"）
  status(): CollabStatus;
  onStatus(cb: (s: CollabStatus) => void): () => void;
  destroy(): void;
}
export interface FileHandle {
  fileId: number; doc: Y.Doc; text: Y.Text; recent: Y.Array<RecentEdit>; awareness: Awareness; readOnly: boolean; release(): void;
  /**
   * WP0.5: whether the server's state has been merged into `doc` (the provider's first `synced` of this
   * session). Live: false → true once, never back. False only for files opened from the local copy.
   */
  readonly serverSynced: boolean;
  /**
   * WP0.5: resolves when serverSynced becomes true (at once when it already is). Never rejects; if the handle
   * is released or the session destroyed first it stays pending. Use it for "正在同步…" states and to defer
   * work that needs the server's text (compile, quoting).
   */
  whenServerSynced(): Promise<void>;
  /**
   * Final review 2026-10-19: local changes of this file the server has not acknowledged, including edits a reload
   * found in the local copy beyond the last acknowledged state vector (y-indexeddb key `lt-acked`).
   */
  readonly unsyncedChanges: number;
  /** Called when `readOnly` changes: the server granted another scope (a role change, archiving). */
  onReadOnlyChange(cb: () => void): () => void;
  /**
   * Called when the session started the file afresh from the server: its scope turned read-only while it held
   * local changes the server refused. This handle's document is dead after that; release it and open the file again.
   */
  onReplaced(cb: () => void): () => void;
}
```

实现要点：

- `new HocuspocusProviderWebsocket({ url: wsUrl('/collab'), maxDelay: 8000 })`。
- 每个 `new HocuspocusProvider({ websocketProvider: socket, name, document, token: '' })` 构造后**必须**调 `provider.attach()`：共享 socket 时 provider 不会自己 attach（已在源码 `manageSocket` 分支确认）。
- **重连退避上限 8 s**（`maxDelay: 8000`，2026-10-14 追加）：provider 4.7.1 默认 1 s 起、翻倍到 30 s；会场 Wi-Fi 断一下就要等半分钟太久，8 s 封顶对服务端没有压力（10–30 人）。
- `waitForSynced`：订阅每个 provider 的 `unsyncedChanges` 事件。Hocuspocus 服务端在**应用 update 之后**才回 `SyncStatus`，provider 收到后计数减一（rust 提案已核对 `MessageReceiver.ts`）。所以归零就说明服务端内存里已有最后一个按键，此时编译取的快照一定包含它。
- 每个 file provider 构造后立刻 `awareness.setLocalStateField('tabId', tabId)`，和 presence 文档用同一个 `tabId`（跟随时据此对上标签页，§5.3）。
- 发引用消息、建批注之前也先 `waitForSynced(1000)`：服务端随后 `history.ensureSnapshot` 打的快照才一定含被引用的文字。
- **scope 变化**（final review 2026-10-19）：角色变化或归档后服务端给文件换了 scope，句柄的 `readOnly` 跟着变，`onReadOnlyChange` 通知持有者（编辑器就地重配，不等新选项）。只读握手时会话等服务端对自己 SyncStep2 的回应；`REJECTED_SETTLE_MS`（2 s）内没被确认，说明本地有服务端拒绝的修改：这个文件**从服务端重新开始**——provider 销毁、本地副本删掉、从服务端建新条目，`onReplaced` 通知持有者（旧句柄的文档作废，release 后重新 `openFile`；编辑器换句柄并保留光标位置），两边文本不同时 toast 给 [复制我的版本]。没有本地修改的只读文件什么都不丢。
- WP0 提供 `FakeCollabSession`：本地 Y.Doc，不连网络，`waitForSynced` 立即返回 true。final review 起它也实现上面三个句柄成员和 `unsyncedFiles()`：`setReadOnly(fileId, ro)`（带事件）、`replace(fileId, serverText?)`（新文档，旧句柄收到 `onReplaced`）、`setUnsyncedChanges(fileId, n)`。WP7、WP8 开发和单测用它。WP0.5 给它加了选项 `local`（IndexedDB 里已有内容的文件）、`syncMode: 'instant' | 'manual'` 和方法 `completeServerSync(fileId, remote?)`（`remote` 以 origin `'fake-server'` 应用服务端多出来的改动），用来测"本地先渲染、之后合并"；缺省行为不变（所有文件打开即 `serverSynced`）。

**本地优先打开文件**（WP0.5 契约，WP3 实现；REQUIREMENTS「部署与校外使用」第 2 条、latency-verify.md G1）：

- 每个 file provider 配一个 y-indexeddb `IndexeddbPersistence`，与 provider 共用同一个 Y.Doc，库名 `lt:<userId>:file:<fileId>`（按用户分库，同一台电脑换账号不会混）。`openFile` 先加载本地副本（最多等 300 ms），再 attach provider，所以同步握手只交换差异，本地副本不会在握手后作为一整篇 update 再发一遍、也不计入 `unsyncedCount()`（WP3；契约注释原写"同时启动两者"，集成时按实现改了，WEB-9）。本地副本加载之前先由本论文"认领"（`lt:<userId>:localFiles` 登记表）：登记在别的论文名下的副本删掉、不加载；工作区拿到新鲜文件树后删掉已删文件的副本（WP3，防 0300 之前删掉的 id 再发一次）：
  - IndexedDB 里有这个文件的内容 → 本地加载完就 resolve，不等网络，`serverSynced = false`；provider 第一次 `synced` 时服务端状态合进来，`serverSynced` 变成 true（只变一次），`whenServerSynced()` resolve；
  - 没有 → 仍是第一次服务端 synced 之后 resolve，`serverSynced = true`。
  - 同步前的本地编辑照常保留、连上后发出，计入 `unsyncedCount()`；离线横幅数的是文件（`unsyncedFiles()`："N 个文件有未同步的修改"）。断网期间关标签页、刷新都不丢：编辑先进 IndexedDB。
  - **已确认的状态向量**（final review 2026-10-19）：每个本地副本里另存服务端已确认的状态向量（y-indexeddb 键 `lt-acked`，确认后立即写，之后最多 500 ms 一次）。重新加载时本地副本里有超出它的修改，这个文件就算"有未同步的修改"（`FileHandle.unsyncedChanges`、`unsyncedFiles()`），直到服务端收下；原来一刷新计数就归零，横幅也不见了。
  - `whenServerSynced()` 从不 reject；句柄 release 或会话 destroy 在先时一直 pending。需要服务端文本的动作（手动编译、发引用、建批注）照旧先 `waitForSynced`，界面上的"正在同步…"状态看 `serverSynced`。
- **本地副本的清理**：项目被删或访问被收回（SSE `project.removed`）时，会话删掉该项目的库；**主动登出**时应用外壳删掉 `lt:<userId>:*` 全部库（`stores/session.ts` 的 `signOut` → `kv.ts` 的 `deleteDatabasesWithPrefix`）；会话过期（401）**不删**——库里可能有服务端还没收到的编辑，重新登录后照常合并。
- **打开项目时**（WP3 的 `ProjectPage`）：挂载时就预取它的 REST 查询（`qk.project(id)`、`qk.threads(id)`、`qk.compile(id)`），并立即 `openFile(localStorage['lt.lastFile.<projectId>'])`，不等文件树渲染完；有本地副本时首屏 0 RTT（§8.13）。这个键名只在 `app/browser-keys.ts` 的 `lastFileKey(projectId)` 定义一次，编辑器写、工作区读（集成者决定 D5）；有缓存的文件树时，它指的必须是树里的文本文件才预打开。

**连接质量与网络变化**（WP0.5 契约，WP3 接线；latency-verify.md G2、G5）：

- **NetPing 协议**（`@labtex/shared` 的 `netq.ts`）：presence 文档上的 Hocuspocus stateless 消息，JSON 文本。
  - 客户端 → 服务端 `{"t":"ping","i":7,"rtt":46.2,"dlKbps":5120}`：`i` 是客户端序号；`rtt` 是客户端测得的上一次往返毫秒（第一个 pong 之前为 null）；`dlKbps` 是最近测得的下载速率（WP9 测 PDF 下载时写入，没有时为 null）。
  - 服务端 → 这条连接 `{"t":"pong","i":7}`，立即发（§5.4 `onStateless`），随后 `netStats.record()`。
  - `NetPingSchema` / `NetPongSchema` 故意**不是** strict：新版前端多带一个字段时，旧服务端（或 Service Worker 缓存着的旧前端遇到新服务端）仍要回 pong，否则每个 ping 都算超时。数值上限只挡胡话：`rtt` ≤ 600 000 ms，`dlKbps` ≤ 1e8。`parseNetPing` / `parseNetPong` 做 JSON + 校验，不合法返回 null。
- **ping 循环**（`app/netping.ts` 的 `createNetPinger`，WP0 已实现并测过）：标签页可见时每 `NET_PING_INTERVAL_MS = 10 000` ms 一次，隐藏时每 `NET_PING_HIDDEN_INTERVAL_MS = 30 000` ms；`start()` 先立即发一次，变回可见且已过间隔时也立即补一次。pong 喂给 `useNet.recordRtt()`；超时 = `netProbeTimeoutMs()` = max(5 s, 3 × 当前 RTO 估计)，超时喂给 `recordTimeout()`，超时之后才到的 pong 不算样本。固定 5 s 在 200 ms RTT 加丢包加 RTO 退避的链路上会误判（G2）。WP3 的接法：`send = p => presenceProvider.sendStateless(p)`，presence provider 的 `stateless` 事件里 `pinger.receive(payload)`，`destroy()` 时 `pinger.stop()`。
- **连接质量**（`app/stores/net.ts`，zustand `useNet`，WP0）：`rttMs` 取最近 3 个样本的中位数（单个慢样本不翻转信号格），`history` 留最近 20 个往返，`recentTimeouts` 数最近 6 次探测里的超时，`rtoMs` 按 RFC 6298 估计（SRTT + 4·RTTVAR，超时翻倍，200 ms–60 s），`dlKbps` 由 WP9 用 `setDlKbps` 写，`online` 来自浏览器，`transportUp` 由 WP3 用 `setTransportUp(status !== 'offline')` 写；`quality = netQuality(rttMs, recentTimeouts, online && transportUp)`：离线 → `offline`；rtt < 100 ms 且 0 次超时 → `good`；rtt < 250 ms 且 ≤ 1 次超时 → `fair`；其余 `poor`；`rttMs = null`（还没测到）只按超时次数判定，新连接不会先红一下。工作区顶栏的 `ConnectionIndicator`（DESIGN §4.17）读它。
- **网络变化先探测、失败才重连**：收到 `app/net.ts` 的 `online` / `connection-change` / `resume`（§8.3）时，先 `pinger.probe()`（一个 ping，超时同上），probe 失败才断开重连 socket；定时 ping 超时（`onTimeout`）同样处理。socket 根本没开时没东西可探：`online` / `connection-change` 直接立即连，不等 provider 的退避。**不在** `visibilitychange` 上盲目重连：重连要重做握手、重新同步最多 8 个文档，probe 只要一个往返。provider 自己的静默检测要 36–39 s（每 3 s 检查一次、静默 30 s 后第 3 次检查才关），这条规则把它缩短到一次 probe 超时。

### 5.6 SSE 事件通道（`/api/events`，WP0）

- 帧格式：`id: <seq>\nevent: <type>\ndata: <json>\n\n`。每 25 s（`SSE_PING_MS`）发一行注释 `: ping`，再跟一行只有 id 的 `id: <当前序号>`（没有 data，按 WHATWG 规则只推进 last event ID、不派发事件），满足 REQUIREMENTS"SSE 每 ≤ 25 s 一条心跳"。这样长时间只有别人的事件时，客户端的 Last-Event-ID 也不会掉出 10 分钟 / 4096 条的缓冲，重连不会白白 `resync{gap}`；web 的 `sse.ts` 和测试客户端都按"块结束时生效的 id"重连。响应头 `Content-Type: text/event-stream`、`Cache-Control: no-store`、`X-Accel-Buffering: no`。
- `seq` 是进程内单调递增的计数；`epoch` 是进程启动时间（毫秒）。环形缓冲保留最近 4096 个事件或 10 分钟，取较小者；每个事件发布时就把受众解析成用户 id 集合，和**原事件**、`redact` 函数一起存进缓冲；实时推送和回放补发都对每个接收者执行同一个 `redact`，所以两条路径看到的内容一致。
- 客户端带 `Last-Event-ID` 重连：缓冲里还有，就按可见性补发；没有就发 `resync`，客户端收到后让 TanStack Query 全部失效并重拉。
- 第一帧是 `hello`，带 `epoch`。客户端发现 `epoch` 变了（服务器重启过），也全部重拉。
- 反压：单条连接积压超过 1000 个事件或 4 MiB，就关闭连接。重连照常从缓冲补发；只有**要补发的内容本身**超过积压上限时才发 `resync{overflow}`（不按会话打标记，同一会话的另一个标签页不受牵连）。
- 一个用户可以有多条 SSE 连接（多个标签页），每条都会收到。

```ts
// packages/shared/src/events.ts
import type * as T from './types.ts';
import type * as C from './compile.ts';

export type ServerEvent =
  | { type: 'hello'; epoch: number; userId: number; serverTime: number }
  | { type: 'resync'; reason: 'gap' | 'epoch' | 'overflow' }
  // 频道（受众：channel；read.updated、mention 只发本人）
  | { type: 'channel.upsert'; channel: Omit<T.Channel, 'myRole' | 'notify' | 'unread' | 'mentions'> }
  | { type: 'channel.removed'; channelId: number; reason: 'archived' | 'access_revoked' }
  | { type: 'channel.member'; channelId: number; userId: number; role: T.ChannelRole | null }
  | { type: 'topic.upsert'; topic: Omit<T.Topic, 'unread'> }                    // 话题变化，以及每条话题消息插入之后（刷新 lastMessage、messageCount）
  | { type: 'message.created'; message: T.Message; channelId: number | null }   // topic 消息 → channel 受众（论文话题再加 project 受众）；thread 消息 → project 受众；按读者裁剪
  | { type: 'message.updated'; message: T.Message; channelId: number | null }   // 编辑、删除、表情、移入线程、系统卡片原位更新、anchorState 变化、promotedThread 刷新
  | { type: 'read.updated'; topicId: number; lastReadMessageId: number }        // 只发给本人（多标签页同步未读）
  | { type: 'mention'; messageId: number; container: T.MessageContainer; channelId: number | null; by: number }
      // 只发给被 @ 的人。线程消息里的 @ 只推给对该项目有 comment.read 的人；其余写进响应的 ignoredMentions
  | { type: 'typing'; topicId: number; userId: number }                         // 受众：能读该话题的人（不含本人）；客户端 TYPING_TTL_MS = 5000 后自动消失
  | { type: 'user.presence'; userId: number; online: boolean; lastSeenAt: number }
      // 受众 all（guest 只收和自己相关的人）。某用户第一条 SSE 连接建立时发 online=true；最后一条断开满 30 s 仍没有新连接时发 online=false
  | { type: 'user.upsert'; user: T.UserSummary }
      // 受众同 user.presence。注册（含接受邀请时建的账号）、改名或改颜色（PATCH /api/me）、站点角色变化、停用或恢复时发；
      // 客户端保留自己记着的 online / lastSeenAt（那两项归 user.presence）
  // 批注（受众：project）
  | { type: 'thread.upsert'; thread: Omit<T.CommentThread, 'messages'> }
  | { type: 'thread.removed'; projectId: number; threadId: number }
  // 项目与文件树（受众：project；project.removed 发给 project 受众加上被移除的人）
  | { type: 'project.upsert'; project: Omit<T.ProjectSummary, 'myRole'> }       // 客户端自己重算 myRole，或者重拉
  | { type: 'project.removed'; projectId: number; reason: 'deleted' | 'access_revoked' }
  | { type: 'project.member'; projectId: number; userId: number; role: T.ProjectRole | null }
  | { type: 'project.settings'; projectId: number; settings: T.ProjectSettings; by: number }   // PATCH 项目设置之后（includeOnly 提示条等要实时更新）
  | { type: 'filetree.changed'; projectId: number; changes: FileTreeChange[]; by: number | null }
  // 编译（受众：project）
  | { type: 'compile.job'; projectId: number; job: C.CompileJobView | null }     // null = 空闲
  | { type: 'compile.build'; projectId: number; build: C.BuildView }             // 新结果（含 cacheHit），推给所有人
  | { type: 'compile.state'; projectId: number; state: C.CompileStateView }       // 有改动未编译 / N 秒后自动编译（§6.5）
  // presence 汇总（受众：projectAndChannel，按接收者裁剪，§5.7）——"正在编辑"侧栏、话题行、频道右栏
  | { type: 'presence.project'; projectId: number; channelId: number; topicId: number; projectName: string;
      userCount: number; users: PresenceUser[] | null /* 接收者没有 project.read 时为 null，只给正在编辑的人数 */ }
  // 历史（受众：project）
  | { type: 'history.commit'; projectId: number; commit: T.CommitView }
  // 管理（受众：all）
  | { type: 'settings.updated'; settings: T.PublicSettings }
  | { type: 'worker.status'; status: 'up' | 'down'; engineImpl: string | null };

export type FileTreeChange =
  | { op: 'add'; file: T.FileEntry }
  | { op: 'update'; file: T.FileEntry }       // 改名、移动、二进制覆盖；文本内容变化不发这个，走 Yjs
  | { op: 'remove'; fileId: number };

export interface PresenceUser { userId: number; name: string; colorIndex: T.ColorIndex; fileId: number | null; filePath: string | null;
  section: { number: string | null; title: string; level: number } | null; line: number | null;
  mode: 'editing' | 'viewing' | 'idle'; pdfOpen: boolean; following: number | null; tabs: number; lastInputAt: number }
export interface ProjectPresence { projectId: number; channelId: number; topicId: number; projectName: string; userCount: number; users: PresenceUser[] | null }
```

受众补充（WP0-fixer）：`message.created` / `message.updated` 注释里的"topic 消息 → channel 受众（论文话题再加 project 受众）"说的是收件人集合；实现上话题里的消息一律用 `Audience { kind: 'topic', topicId }`（§2.3），由 hub 解析成"话题所在频道的受众，论文话题自动并上项目受众"。`{ kind: 'channel' }` 只是频道受众：用它发论文话题消息，只因论文邀请进来的人（包括 guest）就收不到工作区讨论栏里的消息，而且没有类型错误或测试会发现。

**客户端行为**（`web/src/app/sse.ts` 与 `app/net.ts`，WP0.5；latency-verify.md C14、G2）：

- 每个标签页一条流（`startEvents`），断开后指数退避重连（1 s 起、翻倍到 **8 s**、±20% 抖动；final review 2026-10-19，原为 30 s），带 `Last-Event-ID`。
- **协同层的链路信号**（`stores/net.ts onLinkSignal`，final review 2026-10-19）：NetPing 超时报 `'suspect'`，安静了 3 s 以上的流立即重启；协同的 socket 恢复报 `'back'`，没开着的流立即重连，不等退避。
- **断流看门狗 40 s**（`SSE_STALL_MS`，原 60 s）：服务端 25 s 一次 ping，40 s 给一个迟到的 ping 留余量；从**发起请求**就开始计时，响应头一直不来的请求也算。
- **网络变化**（`app/net.ts` 的 `onNetworkChange`）：
  - `online`、`connection-change`（`navigator.connection` 的 change，只有 Chromium 有）→ 立即丢掉当前流（哪怕看起来还开着：换网后旧 TCP 常常表面 open、实际已死），带 `Last-Event-ID` 立即重连，退避从头算。补发是无损的，所以不用先探测。
  - `resume`（`pageshow` 且 persisted、Page Lifecycle 的 `resume`、隐藏 ≥ 30 s 后变回可见；同一次返回 1 s 内只报一次）→ 只有超过 30 s（`SSE_RESUME_SILENCE_MS`）没收到任何字节时才重连；活着的流 25 s 内必有一个 ping。
  - `offline` → 不做任何事：请求会很快失败，下一个 `online` 立即重连。
- 这修正了 C14 指出的问题：原先 `online` 只缩短退避等待，表面 open 的死流要等满看门狗。

### 5.7 Presence 汇总（WP3，`collab/presence.ts`）

- `markDirty(projectId)` 之后做首尾都触发的节流，窗口 1000 ms：
  - 从 `hocuspocus.documents.get(presenceDoc(id))?.awareness.getStates()` 读出所有状态；
  - 同一 userId 有多个标签页时合并：取 `lastInputAt` 最大的那个作为位置，`tabs` 计数（`lastInputAt` 已是服务端收到的时间，§5.3）；
  - `filePath` 用 `SELECT path FROM files WHERE id = ? AND project_id = ?` 查出（再防一次客户端伪造的跨项目 fileId）。
- 发布 `presence.project`，受众是 `projectAndChannel`，带 `redact`：接收者对该项目有 `project.read` 时收到完整的 `users`；没有时（`channel_role = 'none'` 的频道成员、guest、公开频道的非成员）只收到 `{projectId, channelId, topicId, projectName, userCount}`，`users = null`，这时的 `userCount` 只数 mode 为 `'editing'` 的人（idle 判定之后；闲着或只在看的人不算），0 也照发，客户端据此把这篇撤下（`access/redact.ts redactPresence`）。频道侧栏据此显示"谁正在改哪篇的哪一节"，看不到论文的人只看到"N 人在编辑"。
- `GET /api/live` 返回当前所有非空项目的汇总，供侧栏首屏使用（受限的接收者那里 `userCount` 为 0 的论文不列出）。它和 `presence.project` 事件走**同一个**过滤与裁剪：`PresenceService.forViewer(viewerId, projectId)`（§2.3），规则只有一份，在 `access/redact.ts`（`presenceForViewer`），WP3 的 `CollabPresence` 和测试用的 `FakePresence` 都调用它（2026-10-18 集成者决定 D2）。已删除的论文、没有论文话题的论文既没有汇总，也不发事件。`collab.test.ts` 交叉检查两条路径的结果一致。
- 另有一个 15 s 的周期扫描，处理 `idle` 状态的切换（阈值 `editor.activeThresholdMs`）；它也走上面同一个节流，不直接发布。
- `pdfViewerCount(projectId)` = 状态里 `pdfOpen === true` 的**去重用户数**。这个数从 0 变成 ≥1 时触发 `onChanged`，编译模块据此决定要不要补一次自动编译。

---

## 6. 编译服务

### 6.1 组件与分工

```
core（TS，WP4，packages/server/src/compile/）                    worker（Rust，WP5，crates/labtex-worker/src/）
├── index.ts         CompileServiceImpl：执行调度器命令           ├── main.rs        子命令 serve | selftest | fake-tex | tectonic-argv
├── scheduler.ts     纯状态机（不碰 IO、不碰计时器）              ├── api.rs         axum 路由 /v1/*、Bearer 校验、槽位
├── autotrigger.ts   idle / maxWait / fullAfterIdle 计时器       ├── protocol.rs    [WP0] serde 类型（§6.6）
├── cachekey.ts      cacheKey(snapshot, params)                  ├── workdir.rs     增量同步、aux-good、LRU 淘汰
├── worker-client.ts WorkerPort 的 HTTP 实现（→ 127.0.0.1:3101）  ├── sandbox/bwrap.rs   参数构造（纯函数，黄金测试）
├── fake-worker.ts   WorkerPort 的进程内实现（core 测试与 e2e）    ├── sandbox/limiter.rs  cgroup | systemd-run | rlimit
├── buildstore.ts    builds 定稿、compiles 行、保留策略、产物路径  ├── sandbox/preexec.rs  unsafe：setrlimit/setpgid/oom/cgroup.procs
├── episodes.ts      编译失败卡片（§6.13）                         ├── engine/{mod,texlive,tectonic,fake}.rs
├── synctex/         parse.ts（按 synctex(5) 独立实现）、query.ts、cache.ts ├── fmt.rs         导言区拆分、格式缓存、dump、回退
└── routes.ts        §4.4 第 24、70–77 号端点                      ├── collect.rs     产物收集、改名、日志粗扫
packages/shared/src/latex/  log-parser.ts、bib-log-parser.ts（WP4） └── fake_tex.rs    fake 引擎本体（作为沙箱里的可执行文件运行）
```

**谁决定什么**：

- **调度器**（core）是唯一决定"编不编、何时编、编哪个版本"的地方；
- **worker** 不排队，只是执行器，并发上限是它上报的 `slots`；
- **格式缓存的命中与否**由 worker 判断（`.fmt` 文件在它那里），core 只根据结果里的 `format.state === 'missing'` 安排 dump 作业；
- **日志解析和 SyncTeX** 在 core 里做，因为解析器是移植的 Overleaf TS 代码，而且 worker 不在线时也能跳转。

### 6.2 共享类型（`packages/shared/src/compile.ts`，WP0）

```ts
import type { Compiler, ShellEscape } from './types.ts';
import type { WorkerHealth } from './worker-protocol.ts';

export type Stage = 'fast' | 'full';
export type CompileMode = 'chain' | 'fast' | 'full';   // chain = 先 fast 再 full（手动编译默认，§6.4）；fast = 只出预览；full = 只跑完整编译
export type Trigger = 'manual' | 'auto' | 'background';
export type CompileOutcome = 'ok' | 'errors' | 'failed' | 'timeout' | 'cancelled' | 'internal';
export type FormatState = 'used' | 'missing' | 'failed' | 'fallback' | 'disabled' | 'unsupported';
export type ArtifactName = 'output.pdf' | 'output.log' | 'log.json' | 'output.synctex.gz' | 'output.blg' | 'output.aux' | 'output.bbl';   // aux、bbl 供下载（如投 arXiv）

export interface CompileJobView { projectId: number; state: 'queued' | 'running'; stage: Stage; trigger: Trigger;
  then: 'full' | null;                       // chain 的第一步（fast）完成后还会接一个 manual·full
  requestedBy: number[]; queuedAt: number; startedAt: number | null; queuePosition: number | null; buildId: string | null }
export interface BuildView { buildId: string; projectId: number; stage: Stage; trigger: Trigger;
  requestedBy: number[];                     // 手动：点按钮的人；auto：最近一次改动的人；background：触发它的那次 fast 的 requestedBy
  outcome: CompileOutcome; outcomeReason: string | null; hasPdf: boolean; errors: number; warnings: number;
  pageCount: number | null;                  // 从日志 "Output written on output.pdf (14 pages" 解析；解析不到为 null
  timeoutMs: number;                         // 这次作业实际用的超时（失败文案"编译超过 N 秒被终止"）
  engineImpl: string; compiler: Compiler; mainPath: string; formatState: FormatState; memoize: boolean; coldStart: boolean;
  cacheKey: string; cacheHit: boolean; queuedMs: number; durationMs: number; finishedAt: number; snapshotAt: number; pdfSize: number | null;
  artifacts: ArtifactName[]; firstError: { path: string | null; fileId: number | null; line: number | null; message: string } | null }
export interface CompileStateView {          // §6.5；GET …/compile 和 compile.state 事件都给
  dirty: boolean;                            // 最近一次派发（含缓存命中）取快照之后，项目内容又变了 → "有改动未编译" / "已过期"
  dirtySince: number | null;
  autoAt: number | null;                     // 预计自动编译的时间；自动编译关着、没人开 PDF 或 worker 不在线时为 null
  lastEditorId: number | null;
}
export type CompileAccepted =
  | { status: 'cached'; build: BuildView }
  | { status: 'attached' | 'queued' | 'running'; job: CompileJobView };
export interface CompileQueueView { worker: WorkerHealth | null; slots: number; reservedManual: number;
  running: CompileJobView[]; queued: CompileJobView[]; formatRunning: number[] /* projectIds */ }

export interface ParsedLog {
  entries: LogEntry[];          // 最多 500 条，按 error > warning > typesetting 排序
  errors: number; warnings: number; typesetting: number;
  truncated: boolean;           // 原始日志超过 4 MiB 时只解析前 4 MiB
  rawBytes: number;
}
export interface LogEntry {
  level: 'error' | 'warning' | 'typesetting' | 'info';
  source: 'latex' | 'bibtex' | 'biber' | 'engine' | 'labtex';
  message: string;              // 'Undefined control sequence.'
  path: string | null;          // 项目相对路径（去掉 /work/、./ 前缀；.labtex-main.tex 映射回主文件）
  fileId: number | null;        // 按快照的 path→fileId 回填；宏包内部文件为 null
  line: number | null;
  content: string | null;       // 出错上下文（l.12 那几行）
  raw: string;
  ruleId?: string;              // Overleaf 的提示规则 ID，前端据此显示中文提示
}
export interface PdfPosition { page: number; h: number; v: number; width: number; height: number }  // 单位 bp；原点在页面左上角；v 是框顶
export interface CodeLocation { fileId: number | null; path: string; line: number; column: number }
```

### 6.3 快照与缓存键（`cachekey.ts`）

作业**开跑时**才取快照（`docs.getProjectSnapshot(projectId)`，同步执行），所以排队位天然就是"最新版本"。

```ts
export function cacheKey(s: ProjectSnapshot, p: {
  engineImpl: string;   // worker 上报：'texlive-2026' | 'tectonic-0.17.0' | 'fake-1'
  rcHash: string;       // worker 上报：/etc/labtex/latexmkrc 的 sha256 前 16 位；tectonic/fake 为 '-'
  compiler: Compiler; mainPath: string; shellEscape: ShellEscape; includeOnly: string[] | null;
  memoize: boolean;     // = project.memoize && settings.compile.memoize && engine 为 texlive（fake 引擎模拟 texlive，也算；§6.8）
}): string {
  const h = createHash('sha256');
  h.update(`labtex-cache-v2\n${p.engineImpl}\n${p.rcHash}\n${p.compiler}\n${p.mainPath}\n${p.shellEscape}\n${p.memoize ? 'mmz' : '-'}\n`);
  h.update(p.includeOnly ? JSON.stringify([...p.includeOnly].sort()) + '\n' : '-\n');
  for (const f of [...s.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)))
    h.update(`${f.path}\0${f.hash}\n`);               // 只含 text/binary，不含 folder
  return h.digest('hex');
}
```

- 这就是需求里的 `hash(所有输入文件 + 引擎 + 主文件)`，另外加了 compiler、shell_escape、includeOnly、memoize、latexmkrc（它们都会影响输出）。**stage 不进键**。
- **命中判定**：存在 `compiles` 行满足 `project_id = p AND cache_key = key AND artifacts <> '[]'`，并且下面三条都成立：
  1. 它的 `stage = 'full'`，或者请求的 stage 是 `fast`；
  2. 它的 outcome 可缓存：auto 和 background 请求接受 `ok | errors | failed`；manual 请求只接受 `ok | errors`（无 PDF 的失败，手动编译会再跑一次）；`timeout | cancelled | internal` 一律不缓存；`outcome_reason ∈ {oom, killed, output_too_large}` 的也不缓存——这些是资源限额造成的，管理员调大限额后内容不变也要能重跑；`outcome_reason = 'memoize_externs'`（这次 memoize 新产出了 extern，PDF 末尾多出 extern 页，§6.7）的也不缓存，紧接着的重编会产出干净的 PDF；
  3. 请求没有带 `force: true`。

  命中时返回 `{ status: 'cached' }`，并给项目受众发一次 `compile.build`（`cacheHit: true`），不跑引擎。
- **`\includeonly` 预览**（WP4）：设了 `includeOnly` 时预览键与完整编译键不同。预览请求先查"同内容的 full 键"上的 full 构建，再查预览键上的 fast 构建；full 请求只认 full 键。没设 `includeOnly` 时两个键相同。attach 用"正在跑的作业那一档的键"比较。
- **保留路径不进作业**（2026-10-18 集成）：派发前，按当前设置 `isReservedPath(p, mainDir, { allowProjectLatexmkrc })` 保留的路径（管理员关掉开关后的 `<mainDir>/latexmkrc`、主文件挪走后留下的 `output.*`）从 manifest 和缓存键里同时去掉；主文件本身永远保留（`compile/cachekey.ts buildableSnapshot()`）。这样 worker 不会因为这些文件对一个本来合法的项目回 `bad_path`。进程内的 `FakeWorker` 也像 Rust worker 的 `check_not_reserved` 那样拒绝保留名（`bad_path`），这条过滤在 fake runner 下同样测得到。
- 项目设了 `shell_escape = 'full'` 而管理员后来关了 `compile.allowFullShellEscape` 时，作业按 `restricted` 跑，缓存键也用 `restricted`（WP4）。
- 时间（`\today`）不进键：同一份内容当天重复命中可以接受。

### 6.4 调度器状态机（`scheduler.ts`，纯函数）

**接口**：`step(state, event, now) → { state, commands }`。`index.ts` 执行命令，再把结果作为事件回送。时间由调用方传入，所以测试完全确定。

```ts
type Pri = 0 | 1 | 2 | 3;               // manual 0 > auto 1 > background 2 > format 3
type Then = 'full' | null;              // 'full' = 这是 chain 的第一步，fast 结束后接 manual·full
type Event =
  | { t: 'request'; projectId: number; trigger: Trigger; stage: Stage; then: Then; userId: number | null; force: boolean; key?: string }  // manual 会带上 key
  | { t: 'dispatched'; projectId: number; result: { kind: 'cacheHit'; build: BuildView } | { kind: 'started'; buildId: string; key: string } }
  | { t: 'finished'; projectId: number; build: BuildView; formatMissing: { key: string } | null }
  | { t: 'formatFinished'; projectId: number }
  | { t: 'stop'; projectId: number }
  | { t: 'workerHealth'; slots: number; up: boolean }
  | { t: 'tick' };                    // 老化与重算
type Command =
  | { c: 'start'; projectId: number; stage: Stage; trigger: Trigger; then: Then; requestedBy: number[]; force: boolean }  // index.ts：取快照→算键→查缓存→派发
  | { c: 'startFormat'; projectId: number; key: string }
  | { c: 'abort'; projectId: number; target: 'compile' | 'format'; reason: 'user' | 'preempted' }
  | { c: 'emitJob'; projectId: number; job: CompileJobView | null };

interface ProjectSlot {
  running: { buildId: string | null; key: string | null; stage: Stage; priority: Pri; trigger: Trigger; then: Then;
             requestedBy: Set<number>; enqueuedAt: number; startedAt: number; force: boolean } | null;   // 只放编译作业
  pending: { stage: Stage; priority: Pri; trigger: Trigger; then: Then; requestedBy: Set<number>; enqueuedAt: number; force: boolean } | null;
  format: { key: string; startedAt: number } | null;   // 格式 dump 单独一个位，不占 running，和同项目的编译并发（它用的是硬链接副本，§6.11）
  formatWanted: { key: string } | null;
  lastBuild: BuildView | null;
  lastFullOk: { finishedAt: number; durationMs: number } | null;   // 最近一次 outcome ∈ {ok, errors} 的 full
}
```

**请求到 (stage, then) 的映射**：

| 来源 | stage | then |
|---|---|---|
| 手动，`mode = 'chain'`（默认；按钮、Mod-Enter、Mod-s、Ctrl+.） | fast | full |
| 手动，`mode = 'chain'`，但 `project.fast_pass = 0` | full | null |
| 手动，`mode = 'fast'`（Shift-Mod-Enter "只出预览"） | fast | null |
| 手动，`mode = 'full'`（只在 API 里有） | full | null |
| auto | `fast_pass ? fast : full` | null |
| background（§6.5） | full | null |

下面用 `manual·chain` 表示 `{manual, fast, then: full}`。

**合并规则** `merge(P, N)`（新请求 N 并入已有 pending P）：

| P ＼ N | auto·fast | manual·chain | manual·fast | manual·full | background·full |
|---|---|---|---|---|---|
| auto·fast | auto·fast | manual·chain | manual·fast | manual·chain | **auto·fast** |
| manual·chain | manual·chain | manual·chain | manual·chain | manual·chain | **manual·chain** |
| manual·fast | manual·fast | manual·chain | manual·fast | manual·chain | **manual·fast** |
| manual·full | manual·chain | manual·chain | manual·chain | manual·full | **manual·full** |
| background·full | **auto·fast** | **manual·chain** | **manual·fast** | **manual·full** | background·full |

通则：`priority = min`，`trigger` 跟着 priority 走；两边"想要的产物"取并集——只要 fast 的是 fast，只要 full 的是 full，两样都要的是 chain。`fast_pass = 0` 时 auto 的 stage 是 full，同样按通则。加粗的格子是两条例外：

1. 新来的是 background，而已有的 pending 不是：pending 保持不变。后台 full 不能把用户等着看的预览拖成 full。
2. 已有的 pending 是 background，而新来的不是：用新请求替换。用户又在打字或者点了编译，排队中的后台 full 已经过时；之后 fast 成功会重新开始 full 的计时。

所有情况下，`requestedBy` 取并集，`enqueuedAt` 取较早的那个（保留原排队位置，持续编辑的项目不会饿死），`force` 取或。

**可抢占**（只有 format 和 background·full 可以被抢占；manual、auto 永远不可抢占）：

```
est(p)        = p.lastFullOk?.durationMs ?? 20_000                         // 还没有成功的 full 时按 20 s 估计
staleFull(p)  = now − (p.lastFullOk?.finishedAt ?? 0) > settings.compile.fullMaxStaleMs   （默认 120 000）
preemptible(job, by) =
    job 是 format                                                         → 只有别的项目的 manual 能抢它（跨项目抢槽，见 pump）
    job 是 background·full：elapsed = now − job.startedAt；
        elapsed ≥ 0.5 × est(p)                                            → 否：已经跑了一半以上，让它跑完
        by 是 auto 且 staleFull(p)                                         → 否：防饿死，交叉引用已经太久是 ??
        其余                                                              → 是
```

多人持续编辑时，每 2.5–5 s 就有一次 auto；没有这两条门槛，一个要跑 20 s 的 full 会被反复杀掉，交叉引用一直是 ??。

**状态转移**：

| 当前 | 事件 | 动作 | 下一状态 |
|---|---|---|---|
| IDLE | `request(r)`；如果是 manual 且未 force，index.ts 会先算出 key | 按 §6.3 判命中：r 只要 fast 时 fast、full 构建都算；r 要 full（含 chain）时只认 full 构建。chain 只命中了 fast 构建：先发 `compile.build(cacheHit)`（客户端立刻显示预览），再把 r 改成 manual·full 入队。完全命中 → 回 `cached`，不入队；否则 `pending = r` | IDLE / QUEUED |
| QUEUED | `request(r)` | `pending = merge(pending, r)`；手动请求带命中时同 IDLE 一样直接回答，pending 不变（pending 在派发时才取快照，结果不会比命中的内容旧） | QUEUED |
| QUEUED | pump 选中 | 发 `start` 命令，`running = {…, buildId: null}`（先占槽位） | DISPATCHING |
| DISPATCHING | `dispatched(cacheHit)` | 释放槽位，`running = null`，发 `compile.build(cacheHit)`；`running.then = 'full'` 且命中的不是 full 构建时，按下面 `finished` 的规则接 full | QUEUED / IDLE |
| DISPATCHING | `dispatched(started)` | 记下 buildId 和 key | RUNNING |
| RUNNING | `request(r)`，r 是 manual，`r.key === running.key`，且 running 已经覆盖 r 想要的产物（r 是 fast；或 running 是 full） | `running.requestedBy ∪= r.requestedBy`（attach），并把 running 升为 manual（`priority = 0`、`trigger = 'manual'`，不再占 `Wbg`，不可再被抢占），回 `attached` | RUNNING |
| RUNNING | `request(r)`，r 是 manual·chain，`r.key === running.key`，running 是 fast | attach（同样升为 manual），并设 `running.then = 'full'` | RUNNING |
| RUNNING | `request(r)`，r 是 manual 或 auto，running 是 background·full，且 `preemptible(running, r)` | 发 `abort(compile, preempted)`；`pending = merge(pending, r)` | RUNNING（abort 结束后转 QUEUED） |
| RUNNING | 其他 `request(r)`（包括带命中的手动请求：有 running 时不用请求时的命中，命中在派发时再查，排在旧作业的结果之后发布） | `pending = merge(pending, r)` | RUNNING + PENDING |
| RUNNING | `finished(build)` | `lastBuild = build`；full 且 outcome ∈ {ok, errors} 时更新 `lastFullOk`；`formatMissing` 非空时设 `formatWanted`；`running.then = 'full'` 且 outcome ∈ {ok, errors} 时，`pending = merge(pending, {manual·full, requestedBy: running.requestedBy, enqueuedAt: running.enqueuedAt, force: running.force})`——不等 `fullAfterIdleMs`，排在原来的位置；fast 失败（`failed`、`timeout`、`cancelled`）时 chain 终止。`running = null`。被抢占的 background full（`cancelled / preempted`）照常写 `compiles` 行，但不更新 `lastBuild`、不推 `compile.build`（它的项目马上会重新得到一个 background full）；其他取消照常推送 | QUEUED / IDLE |
| 任意 | `formatFinished` | `format = null` | 不变 |
| 任意 | `stop` | 有 running 就 `abort(compile, user)`；有 format 就 `abort(format, user)`；`pending = null`；`formatWanted = null` | IDLE |
| 任意 | `workerHealth(up=false)` | 不再派发；正在跑的作业由 index.ts 记为 `internal / worker_down`；所有 pending 清空（auto 静默丢弃，manual 在入口就已返回 503） | — |
| 任意 | `workerHealth(up=true)` | 继续 pump；autotrigger 对 `dirty` 且有人开着 PDF 的项目补一次 `fire()`（§6.5） | — |

**pump**（每个事件处理完后执行）：

```
W     = settings.compile.slots > 0 ? min(settings.compile.slots, worker.slots) : worker.slots     （worker 默认 slots，见 §6.10）
R     = W >= 3 ? settings.compile.reservedManualSlots : 0                                        （默认 1：手动专用槽）
Wbg   = max(1, floor(W / 2))                                                                     （background + format 同时最多占这么多）
used  = 所有项目的 running 数 + format 数
loop while used < W:
  cands = { p | p.pending && !p.running } ∪ { p | p.formatWanted && !p.format（priority = 3） }
  eff(c) = c.priority ∈ {1,2} ? max(0, c.priority − floor((now − c.enqueuedAt) / agingMs)) : c.priority     （agingMs = 15000；format 不老化）
  按 (eff, enqueuedAt, projectId) 升序遍历，取第一个满足下面三条的候选：
     · 原始 priority = 0，或者 used < W − R            （手动专用槽只给真正的 manual）
     · 原始 priority ≤ 1，或者 bgUsed < Wbg            （bgUsed = background 在跑数 + format 在跑数）
     · 是 format 时：全 worker 当前没有别的 dump      （每个 worker 同时最多 1 个 dump）
  没有可启动的 → break
  start(c)
跨项目抢槽：如果 used == W，而有原始 priority = 0 的候选在等：
  先 abort 一个 format（reason='preempted'，直接丢弃，下一次作业结果还会报告 missing）；
  没有 format，就在满足 preemptible(job, manual) 的 background·full 里 abort elapsed 最短的那个，
  它的项目重新得到一个 background·full 的 pending，enqueuedAt 沿用原值；
  都没有，manual 等下一个空槽（W ≥ 3 时手动专用槽通常已经保证它不用等）。
```

**保证**：

- **单飞**：每个项目同一时刻最多 1 个编译作业在跑加 1 个 pending，满足"每项目最多 1 个在跑 + 1 个排队，排队位只留最新版本"。格式 dump 不算编译作业：它在硬链接副本上跑，不碰热目录，每个 worker 同时最多 1 个，并受 `Wbg` 限制。
- **按内容不按人**：快照在派发时才取；同内容命中缓存；同 key 的 manual 请求 attach 到正在跑的作业上；结果推给项目受众的所有人。
- **跨项目公平**：每个项目最多贡献 1 个编译候选，同等级内按 `enqueuedAt` 先来先服务；再加老化，低优先级不会饿死。
- **手动优先于自动**：靠排序、手动专用槽、对 background 和 format 的抢占实现。manual 和 auto **不可被抢占**。
- **手动编译也有预览**：手动默认是 chain，先出带格式的单遍预览，紧接着完整编译，不等 `fullAfterIdleMs`。
- **完整编译不被饿死**：background·full 跑过一半就不再被抢；最近一次成功的 full 超过 `fullMaxStaleMs` 时，auto 不能抢它。
- **手动 chain 的 full 不被更新的预览饿死**（final review 2026-10-19；`continueChain`）：`finished` 里接 full 时，如果 pending 已经有一个更新的、要预览（fast）的请求，按上面的合并表会先跑那个预览、再把 full 往后带——几个人轮流点编译时 full 永远轮不到，参考文献和交叉引用一直是 ??。所以 chain 的 full 最多让更新的预览排在前面**一次**（记 `fullDeferred`）；第二次，或者最近一次成功的 full 已经比 `fullMaxStaleMs` 旧时立刻，pending 直接变成一次 full 构建（`fullFirst`，之后的合并也保持），它用最新内容同时回答等着的预览。`queuedMs` 的含义不变。
- **abort**：worker 端用 `cgroup.kill` 或 `killpg(SIGKILL)` 杀掉进程，再把 aux 恢复成 `aux-good`（§6.7）。
- **没有主文件**：手动请求回 409 `conflict`；自动、后台请求静默跳过（调度器内部的 `dispatched{skipped}`）。worker 不在线时 `CompileService.request` 对 manual 和 auto 都回 503（内部的自动编译不经过它，§6.5 的"静默丢弃"仍然成立）（WP4）。

### 6.5 自动编译触发（`autotrigger.ts`）

数值和 Overleaf 前端一致（`services/web/frontend/js/features/pdf-preview/util/compiler.ts`：`AUTO_COMPILE_DEBOUNCE = 2500`、`AUTO_COMPILE_MAX_WAIT = 5000`），但计时器放在**服务端**，多人同时编辑也只有一个计时器。

```
onProjectChanged(p, userId):                           // 只在正文 Y.Text 变化或文件树变化时触发；recent 数组变化不算
  s.lastChangeAt = now; s.lastEditorId = userId ?? s.lastEditorId
  if !s.dirty: s.dirty = true; s.dirtySince = now
  clearTimeout(s.full)                                 // 有新改动，后台 full 作废
  if !project.auto_compile || presence.pdfViewerCount(p) == 0 || worker 不在线 || 项目已归档:
     s.autoAt = null; emitState(p); return             // 没人开着 PDF 就不自动编（requirePdfViewerForAuto = false 时去掉 pdfViewerCount 这一条）
  s.firstDirtyAt ??= now
  clearTimeout(s.idle); s.idle = setTimeout(fire, autoIdleMs = 2500)
  s.autoAt = min(now + autoIdleMs, s.firstDirtyAt + autoMaxWaitMs)
  if now − s.firstDirtyAt ≥ autoMaxWaitMs (5000): fire()
  emitState(p)
fire():
  clearTimeout(s.idle); s.firstDirtyAt = null; s.autoAt = null
  compile.request({ trigger: 'auto', userId: s.lastEditorId, mode: project.fast_pass ? 'fast' : 'full' })   // requestedBy = 最近一次改动的人
onSnapshotTaken(p, snapshotAt):                        // index.ts 每次派发取快照（包括缓存命中）之后调用
  if s.lastChangeAt ≤ snapshotAt: s.dirty = false; s.dirtySince = null
  emitState(p)
onPdfViewers(p, before = 0, after ≥ 1):
  if s.dirty || 当前快照的 key ≠ lastBuild.cacheKey: fire()             // 有人刚打开 PDF，而结果是旧的
onWorkerUp():
  对 s.dirty 且 pdfViewerCount ≥ 1 的项目 fire()                        // worker 不在线期间的 auto 被丢弃了，这里补上
onBuildFinished(p, build, job):
  if job.then == 'full': return                                         // 手动 chain 自己会接 manual·full（§6.4）
  if build.stage == 'fast' && build.coldStart && build.outcome ∈ {ok, errors}:
     compile.requestInternal({ trigger: 'background', stage: 'full', requestedBy: build.requestedBy })   // 冷工作区：fast 的交叉引用必然是 ??，立刻补 full
  else if build.stage == 'fast' && build.outcome ∈ {ok, errors}:
     s.full = setTimeout(() => compile.requestInternal({ trigger: 'background', stage: 'full', requestedBy: build.requestedBy }), fullAfterIdleMs = 5000)
  if build.memoize && 这次作业抽出了新的 extern（JobResult.memoize.extracted > 0）:
     compile.requestInternal({ trigger: 'background', stage: build.stage, requestedBy: build.requestedBy })  // 尽快换掉末尾带 extern 页的 PDF（§6.7）
emitState(p):                                          // 发 compile.state（受众 project）；只在字段变化时发，每项目每秒最多 2 次
```

- `compile.state` 的 `dirty` 就是前端"有改动未编译""已过期"的唯一依据：前端看不到其他文件的 Yjs 改动，也不知道服务端的计时器，所以不自己猜。`autoAt` 给"2.5 s 后自动编译"的倒计时。
- 手动编译（`POST …/compile`）默认 `mode = 'chain'`：先 fast（用格式），紧接着 manual·full（§6.4）。前端 `Shift+Mod+Enter` 发 `mode = 'fast'`（只出预览）。
- 前端发手动编译之前先调 `CollabSession.waitForSynced(1000)`（§5.5）。
- worker 不在线时：手动编译直接返回 503、不入队；自动编译静默丢弃，worker 恢复后 `onWorkerUp` 补发。

### 6.6 core ↔ worker 协议（HTTP JSON，`127.0.0.1:3101`，WP0 冻结）

- 传输：HTTP/1.1，回环地址。请求头 `Authorization: Bearer <secret>`，secret 是 `/etc/labtex/worker.secret` 里的 32 字节 base64url（权限 0640，`root:labtex`，两个进程都能读）。开发时是 `.data/worker.secret`，由 `scripts/dev.mjs` 生成。
- 文件不走 HTTP：输入从 `blobsDir` 只读获取；产物由 worker 写到 `buildsDir/<outDir>`。两个目录的路径分别写在两边的配置里。
- 类型的唯一来源：`packages/shared/src/worker-protocol.ts`。Rust 侧 `crates/labtex-worker/src/protocol.rs` 字段一一对应，使用 `#[serde(rename_all = "camelCase", deny_unknown_fields)]`。
- 契约测试：`fixtures/protocol/*.json` 里每个消息至少一个样例。TS 侧用 zod 解析全部样例；Rust 侧做反序列化再序列化，与原 JSON 逐值相等。两边都由 WP0 写好，冻结。

```ts
// packages/shared/src/worker-protocol.ts
import type { Compiler, ShellEscape } from './types.ts';
import type { Stage, FormatState } from './compile.ts';

export const WORKER_PROTOCOL = 1 as const;
export type EngineKind = 'texlive' | 'tectonic' | 'fake';
export type LimiterKind = 'cgroup' | 'systemd-run' | 'rlimit';

export interface WorkerHealth {
  protocol: 1; workerId: string; version: string; startedAt: number;
  engine: EngineKind; engineImpl: string;          // 'texlive-2026' | 'tectonic-0.17.0' | 'fake-1'
  rcHash: string;                                   // latexmkrc 的 sha256 前 16 位；非 texlive 为 '-'
  compilers: Compiler[];                            // tectonic 报全部三种，但实际都用 XeTeX 跑
  formatDump: Array<'pdflatex' | 'xelatex'>;        // texlive: ['pdflatex','xelatex']；tectonic: []；fake: ['pdflatex','xelatex']
  slots: number; busy: number; formatBusy: number;
  sandbox: 'bwrap' | 'none'; limiter: LimiterKind;
  warmProjects: number; workRootFreeMb: number;
  maxWarmProjects: number; maxProjectWorkMb: number;   // 启动配置，管理页只读展示（§10.5）
}
export interface ManifestEntry { path: string; hash: string; size: number }   // hash = sha256 hex；内容在 blobsDir/<h0h1>/<h2h3>/<hash>
export interface JobLimits {
  timeoutMs: number;      // 墙钟超时（fast 与 full 不同，项目可覆盖，§6.16）
  memoryMb: number; cpuPercent: number; tasksMax: number;
  fsizeMb: number;        // RLIMIT_FSIZE
  tmpMb: number;          // 沙箱里 /tmp 的 tmpfs 大小
  outputMaxMb: number;    // 产物总大小上限
}
export interface JobRequest {
  protocol: 1;
  jobId: string;                          // = buildId
  projectId: number; stage: Stage;
  compiler: Compiler; mainPath: string; shellEscape: ShellEscape;
  includeOnly: string[] | null;           // 只在 stage = 'fast' 时生效
  formatPolicy: 'off' | 'use';            // core 根据项目和站点设置算出（§6.11）
  memoize: boolean;                       // 注入 memoize 并在作业后抽取 extern（§6.7、§6.8）；只对 texlive 引擎生效
  allowProjectLatexmkrc: boolean;
  manifest: ManifestEntry[];              // 全部 text 与 binary 文件（不含 folder）
  outDir: string;                         // 相对 buildsDir：'<projectId>/<buildId>.tmp'，由 worker 新建
  limits: JobLimits;
}
export type JobFailReason = 'oom' | 'killed' | 'sandbox' | 'blob_missing' | 'bad_path' | 'output_too_large' | 'internal';
export interface JobResult {
  protocol: 1; jobId: string;
  status: 'finished' | 'timeout' | 'cancelled' | 'error';   // finished = 引擎正常退出（无论退出码）
  reason: JobFailReason | null;
  exitCode: number | null; hasPdf: boolean;
  artifacts: Array<'output.pdf' | 'output.log' | 'output.synctex.gz' | 'output.blg' | 'output.aux' | 'output.bbl'>;  // 已写入 outDir 的文件
  coldStart: boolean;
  memoize: { injected: boolean; extracted: number; error: string | null } | null;   // null = 这次没开 memoize；extracted = 作业后新抽出的 extern 数
  format: { state: FormatState; key: string | null;
            hint: 'no_begin_document' | 'class_loads_fonts' | 'lualatex' | 'include_only' | 'engine' | 'policy_off' | null };
  scan: { errors: number; warnings: number; passes: number };   // 日志粗扫，只用于快速显示；权威结果是 core 解析的 log.json
  timings: { syncMs: number; engineMs: number; collectMs: number; totalMs: number; filesWritten: number;
             cpuMs: number | null; memPeakMb: number | null };    // cpu 与 mem 只在 cgroup 模式下有
  stdoutTail: string;                     // ≤ 8 KiB
  error: string | null;                   // status = 'error' 时的说明
}
export interface FormatRequest { protocol: 1; projectId: number; compiler: 'pdflatex' | 'xelatex'; mainPath: string; key: string; limits: JobLimits }
export interface FormatResult { protocol: 1; key: string; status: 'ok' | 'failed' | 'stale' | 'unsupported'; durationMs: number; logTail: string }
// 另外导出与以上一一对应的 zod schema：WorkerHealthSchema、JobRequestSchema、JobResultSchema、FormatRequestSchema、FormatResultSchema
```

块里没写、由 WP0-fixer 定下的规则：

- **`JobResult.format.key` 是 baseKey**（64 位十六进制）：`missing` 时就是 core 随后填进 `FormatRequest.key` 的值；`used` / `failed` / `fallback` 时是所用候选的 baseKey，不是 `<baseKey>-<deps8>` 目录名（§6.11）。
- **两边的校验完全一致**：Rust 侧用校验过的字符串 newtype（`#[serde(try_from = "String", into = "String")]`，线上 JSON 不变）——`Sha256Hex`（`manifest[].hash`）、`BuildId`（`jobId`）、`NonEmptyString`（路径、key、名字）；`projectId` 是 `NonZeroU64`；u64 字段用 `safe_u64` 卡在 `Number.MAX_SAFE_INTEGER`。zod 侧计数类是 `u32()`、`exitCode` 是 `i32()`，与 Rust 的类型宽度一致。对全部样例做 7493 个变异的差分测试，TS 与 Rust 的接受 / 拒绝 0 处不一致。
- **两边都不检查路径语法**（`..`、绝对路径）：WP5 在拼文件系统路径之前自己校验，不合法返回 `bad_path`。
- **样例遵守 §6.11**：`job-request.fast` 的 `includeOnly` 为 null（`formatPolicy: 'use'` 只允许 includeOnly 为空或全文）；`job-request.fast-include-only`（includeOnly 非空 → `'off'`）与 `job-result.timeout` 成对，hint `include_only`；`job-result.finished-errors` 的 hint 是 `policy_off`；`job-result.format-failed` 的 hint 是 null，`no_begin_document` 属于 `disabled`，另有 `job-result.format-no-begin-document`。`worker-protocol.test.ts` 检查这些约束。

| 方法 | 路径 | 请求 → 响应 | 说明 |
|---|---|---|---|
| GET | `/v1/health` | → `WorkerHealth` | core 每 5 s 探测一次；连续 2 次失败视为 down，发 `worker.status` 事件 |
| POST | `/v1/jobs` | `JobRequest` → `JobResult` | 长请求；core 客户端超时设为 `limits.timeoutMs + 30 s`。没有空槽返回 503 `{"error":"busy"}`；同一 projectId 已有作业在跑返回 409（说明 core 有 bug） |
| POST | `/v1/jobs/:jobId/cancel` | → 204 | 作业不存在也返回 204。被取消的作业照常回 `JobResult{status:'cancelled'}` |
| POST | `/v1/formats` | `FormatRequest` → `FormatResult` | 用该项目热目录的当前内容 dump；热目录已被淘汰或 key 对不上时返回 `stale` |
| POST | `/v1/formats/:projectId/cancel` | → 204 | |
| DELETE | `/v1/projects/:projectId` | → 204 | 删除热目录（清缓存、项目物理删除时调用）。格式候选按导言区内容寻址、跨项目共享，不删 |

非 2xx 的响应体一律是 `{"error": <code>, "message": <说明>}`（WP5）：401 `unauthorized`；409 `project_busy`；503 `busy` 或 `shutting_down`（收到 SIGTERM 后拒绝新作业）；400 `bad_request`（JSON 不合协议）；404 `not_found`（没有这个端点）。`POST /v1/formats` 在已有 dump 在跑或没有空槽时 503 `busy`，`mainPath` 不合法时 400 `bad_path`；`JobRequest` 里的坏路径则回 200 + `JobResult{status: 'error', reason: 'bad_path'}`。

core 侧的结果处理（`index.ts`）：

| JobResult | compiles.outcome | outcome_reason |
|---|---|---|
| `status = 'cancelled'` | `cancelled` | `user` 或 `preempted`（core 自己知道是哪种） |
| `status = 'timeout'` | `timeout` | — |
| `status = 'error'` | `internal` | `reason` |
| `finished` 且 `hasPdf` 且 log.json 中 `errors = 0` | `ok` | —；`memoize.extracted > 0` 时为 `memoize_externs`（不进缓存，§6.3） |
| `finished` 且 `hasPdf` 且 `errors > 0` | `errors` | —；同上，`memoize.extracted > 0` 时为 `memoize_externs` |
| `finished` 且 `!hasPdf` | `failed` | `reason`（例如 `oom`） |
| HTTP 失败或 worker 不在线 | `internal` | `worker_down` |

### 6.7 worker：热工作目录与增量同步（`workdir.rs`）

```
prepare(job):
  dir = workRoot/projects/<pid>；对 pid 加锁（同一项目串行；调度器本来就保证这一点，这里是双保险）
  st  = 读 dir/state.json（不存在或损坏 → 视为空，cold = true）
  cold ||= st.engineImpl ≠ 本 worker 的 engineImpl || st.compiler ≠ job.compiler || st.mainPath ≠ job.mainPath || st.memoize ≠ job.memoize || st.killed
  if cold 且 st 存在: 删除 src 下所有匹配 AUX_PATTERNS 的文件和 output.*，并清空 aux-good/（源文件保留，不用重拷）
  for m in job.manifest:
     validate(m.path)                         // §3.4 的路径规则；不合法 → JobResult{status:'error', reason:'bad_path'}
     if st.files[m.path] ≠ m.hash 或 src/<m.path> 不存在或不是普通文件:
        从 blobsDir/<h0h1>/<h2h3>/<m.hash> 复制到 src/<m.path>.labtex-tmp-<rand>，再 renameat   // 不存在 → reason 'blob_missing'
        filesWritten += 1
  for p in st.files − manifest: 删除 src/<p>（是目录时递归删、不跟随链接；已成为 manifest 某条祖先目录的除外），再向上 unlinkat(AT_REMOVEDIR) 删除空目录（不越过 src）
  if job.shellEscape == 'off' 且 engine == texlive:
     epsQueue = manifest 里 <stem>-eps-converted-to.pdf 不存在或比 .eps 旧的 .eps，跳过 st.epsFailed 记着"这份内容转换失败过"的
                                              // 从目录状态推导：被取消、抢占、超时而没转成的，下一个作业补上（WP5）
  for e in epsQueue:                          // 预转换 EPS：shell-escape 关着时 epstopdf 包不会自己调 epstopdf
     查取消即停；在同一套 bwrap 沙箱里用 argv 执行 epstopdf --outfile=./<stem>-eps-converted-to.pdf ./<e>   // cwd = /work/<dir(e)>；
                                              // 输入输出都带 ./（挡住 Ghostscript -sOutputFile= 的 | 管道和 - 选项）；最多 60 s；
                                              // 失败删掉半成品、记进 st.epsFailed 和 stdoutTail
  unlinkat src/<mainDir>/output.{pdf,log,synctex.gz,blg}   // 防止致命错误时旧 PDF 冒充新结果；output.aux、output.bbl、output.mmz 不删（增量编译和 memoize 要用）
  st.files = manifest；st.stamps = 每个源文件写入后的 {size, mtime}；st.killed = true；原子写回 state.json（写 tmp 再 rename）
                                              // 下一次 prepare 时 stamps 对不上（TeX 原地改写了源文件）的也重写
after(job, status):
  if status == finished 且 reason ∉ {oom, killed}:    // 被 OOM 或别人 SIGKILL 的运行，aux 不可信，按下面的"失败"处理
     if job.memoize 且 src/<mainDir>/output.mmz 存在:          // 必须在下一次 prepare 删 output.pdf 之前
        在同一套 bwrap 沙箱里用 argv 执行 memoize-extract.pl output        // cwd = /work/<mainDir>；不依赖 shell-escape；最多 60 s；要 Perl 模块 PDF::API2（`--mkdir` 是"只建目录"，不抽取）
        extracted = 新出现的 extern PDF 个数（对比执行前后 *.memo.dir/ 下的 .pdf 数）→ JobResult.memoize.extracted
     把 src 里匹配 AUX_PATTERNS 的文件（递归 3 层，跳过 *.memo.dir/）复制到 aux-good/（先清空）；st.killed = false
  else（timeout、cancelled、error、oom、killed；产物超限 output_too_large 同样）: 删除 src 里匹配 AUX_PATTERNS 的文件，再从 aux-good/ 拷回；st.killed = false
  原子写回 state.json；更新 lastUsed
AUX_PATTERNS = *.aux *.bbl *.blg *.toc *.lof *.lot *.out *.nav *.snm *.vrb *.bcf *.run.xml *.idx *.ind *.ilg
               *.glo *.gls *.glg *.ist *.acn *.acr *.alg *.loa *.lol *.thm *.fls *.fdb_latexmk *.mmz *.xdv
```

- 同步只依赖内容哈希（加上 stamps 防原地改写），所以改名等于"删旧加新"。worker 复查路径时与 `shared/paths.ts` 的 `isReservedPath` 一致：保留名之下的路径也算（`<mainDir>/output.d/x.tex` 被拒）。tectonic 的产物叫 `<stem>.pdf` 等，不是保留名；收集时跳过仍是 prepare 写入时那个样子（按 stamps）的项目文件，免得把输入的 `main.pdf` 插图当成这次的 PDF。思路借鉴 Overleaf CLSI 的 `.project-sync-state`（`ResourceStateManager.js`）。
- TeX 生成而不在 manifest 里的文件一律**保留**：aux、bbl、toc、fdb_latexmk、memoize 的 `.mmz` 和 `*.memo.dir/`、`*-eps-converted-to.pdf`、minted 缓存等。这样能满足"保留 aux/bbl/toc"，并让 TikZ memoize 跨次生效。工作区出问题时用"清缓存"一键清空。
- worker 进程在作业中途崩溃时，`killed = true` 会留在 state.json 里，下一次作业按冷启动处理（删 aux）。
- **淘汰**：每个作业结束后检查。workRoot 使用率超过 80%、热项目超过 `maxWarmProjects`（64）、或者某个项目空闲超过 24 h，就按 LRU 删除空闲的项目目录。单个项目的 `src` 超过 `maxProjectWorkMb`（1024），作业结束后就清空它，下次冷启动。
- **memoize 的 extern 页**：产出新 extern 的那次编译，PDF 末尾会多出 extern 页（memoize 的工作方式）。这次构建记 `outcome_reason = 'memoize_externs'`、不进缓存，autotrigger 紧接着补一次同 stage 的 background 作业（§6.5），下一次编译时 memoize 直接用抽出来的 extern，PDF 恢复正常。2026-10-19 在生产机上验证：`extract=no` 加外部抽取后，下一次编译用上了抽出的 extern（`tests/texlive.rs`，PRODUCTION-CHECKLIST 第 5 条）。

**沙箱外的文件操作不跟随符号链接**（沙箱里的 TeX 进程能在 `/work` 里建符号链接；开了 full shell-escape 或项目 latexmkrc 时尤其容易。worker 在沙箱外读写 `/work` 时如果跟随它们，就会以 worker 身份读走 `/etc/labtex/worker.secret`，或写进别的项目和跨项目共享的格式缓存）：

- `workdir.rs`、`collect.rs` 里所有在 `src/` 下的打开操作都用 `openat2(dirfd, path, RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)`；内核低于 5.6 时退回逐段 `openat(O_NOFOLLOW | O_DIRECTORY)` 打开每一级目录，最后一段 `O_NOFOLLOW`，并用 `fstatat(AT_SYMLINK_NOFOLLOW)` 检查类型。
- 产物收集（`collect`）和 `aux-good` 的复制只接受 `S_ISREG` 且 `st_nlink == 1` 的文件；其他（符号链接、目录、FIFO、多链接文件）跳过，并在 `stdoutTail` 里记一行。
- `prepare` 写某个路径时，如果路径上任何一段是符号链接或非目录，先 `unlinkat` 再重建；删除空目录用 `unlinkat(AT_REMOVEDIR)`，不跟随链接。
- 格式 dump 产出的 `preamble.fmt` 同样要求 `S_ISREG` 且 `st_nlink == 1`，再复制进 `cacheRoot`。
- 验收（§9.4）：fake 指令 `%!fake symlink=output.pdf:/etc/passwd` 和 `%!fake symlinkdir=chapters:/tmp` 之后，产物里没有 passwd 的内容，宿主 `/tmp` 也没有新文件。

### 6.8 引擎与命令行

共同约定：

- `mainDir = dirname(mainPath)`（没有目录时为 `.`），`mainBase = basename(mainPath)`。沙箱里的 cwd 是 `/work/<mainDir>`，等同 latexmk `-cd` 的语义，和 Overleaf、本地习惯一致：`\input` 相对主文件所在目录解析。
- shell escape 开关 `SE`：`off → -no-shell-escape`（**默认**，REQUIREMENTS），`restricted → -shell-restricted`（TeX Live 的白名单模式，项目级可选），`full → -shell-escape`。默认关也不影响 EPS 和 TikZ 缓存：EPS 由 worker 在同步时用 `epstopdf` 预转换，memoize 的 extern 由 worker 在作业后抽取，两者都在同一套沙箱里用 argv 执行（§6.7），不经过 TeX 的 `\write18`。
- 环境变量 `shell_escape=f|p|t` 作为第二道保险（kpathsea 允许用环境变量覆盖 texmf.cnf 里的变量；WP5 已验证生效）。
- **不设置 `max_print_line`**，保持 79 列折行，原因见 §0.3。

**派生主文件 `.labtex-main.tex`**（写在 `<mainDir>` 下，和主文件逐行对应，行数不变；日志和 synctex 里的这个名字由 core 映射回 `mainPath`）。需要它的情况有两种，可以同时出现：

1. **memoize 注入**（只对 texlive 引擎；`engine::inject_memoize(text, job.memoize)`）。三种情况：
   - 主文件没加载 memoize、`job.memoize` 为真：找到 `\documentclass[…]{…}` 类名的右花括号，在它**紧后面**（同一行，行数不变；行尾有注释时不会被注释吞掉）插入 `engine::MEMOIZE_INJECTION`：`\DeclareKeys[mmz]{extract.code=…,disable.code=…}\usepackage[extract=no]{memoize}\mmzset{memo dir=output}`。`\documentclass` 解析不出来时不注入。
   - 主文件自己加载 memoize（`\usepackage` / `\RequirePackage`，可以在 `\documentclass` 之前，memoize 手册对 beamer 就这么建议）：在**那条加载命令紧前面**插入 `engine::OWN_MEMOIZE_OPTIONS`（同一个 `\DeclareKeys` 加 `\PassOptionsToPackage{extract=no}{memoize}`），`JobResult.memoize.injected = false`，作业后照样抽取；文件自己给的 `extract=` 在后面、优先。`job.memoize` 为假时插入 `OWN_MEMOIZE_OFF`（`extract=no,disable`）：没人抽取，memoize 也就不该缓存，否则 extern 页每次都留在 PDF 末尾。memoize 默认的 `extract=perl` 在加载时走 shell-escape，关着时每次编译报 "Extraction of externs … was unsuccessful"。
   - 主文件加载 `nomemoize`（自己关掉了缓存）：什么都不注入（先加载 memoize 会让 nomemoize 报错）。

   `\DeclareKeys` 绕开 LaTeX 2026-06-01 的回归（latex3/latex2e#2110，开发分支已修）：它的 `\DeclareUnknownKeyHandler` 把字面的 `#1` 而不是选项值交给处理器，memoize 的选项全走这个处理器，裸的 `\usepackage[extract=no]{memoize}` 每次编译报 5 个 "Illegal parameter number in definition of \mmz@extraction@method"、格式 dump 也跟着失败（第一台生产机实测）；`\DeclareKeys` 声明的是已知键，`\ProcessKeyOptions` 不经过那个处理器，它也在格式里、`\documentclass` 之前就能用。`memo dir=output` 把 memo 目录固定成 `output.memo.dir/`（默认按加载时的 `\jobname` 取名，在格式里就成了 `preamble`）。已知限制：用户自己给 memoize 的其他选项（如 `[readonly]`）仍会撞上那个回归，内核修复发布前在任何 TL 2026 上都一样。

   引擎运行前 worker 在 `<mainDir>` 下建好 memo 目录（`engine::memo_dirs`：`output.memo.dir/`；主文件自带 memoize 时再加 `preamble.memo.dir/`，不管 `job.memoize`）。TeX 不能建目录，memoize 自己的 mkdir 走 shell-escape，关着时第一个被缓存的图就让编译 "I can't write on file" 中止。已知限制：文件自己用 `\mmzset{memo dir=…}` / `prefix=…` 换了目录时，那个目录 worker 不会建。
2. **xelatex 用格式**：在字体行**行首**插入 `\csname endofdump\endcsname`（§6.11）。
3. **主文件名不是 plain 的**（WP5，安全）：`engine::is_plain_file_name`（Unicode 字母数字加 `. _ + -`、不以 `-` 开头）不成立时，派生文件就是主文件的字节副本。文件名不进任何 argv：以 `-` 开头的名字会被 latexmk 当选项（`-pdflatex=…` 能替换引擎命令），`%S` 还经 `/bin/sh` 跑。texlive fast/full、pdftex/xetex dump、tectonic 都编 `.labtex-main.tex`。

几种变换都在同一份派生文件上做，先做 1 再做 2；§6.11 的导言区拆分作用在变换后的文本上。

**texlive · fast（单遍预览）**：

```
<pdflatex|xelatex|lualatex> -interaction=batchmode -file-line-error -synctex=1 -recorder -jobname=output <SE> [-fmt=preamble] <INPUT>
INPUT = <mainBase>                                     默认
      | .labtex-main.tex                               需要派生主文件时（见上）
      | \includeonly{<a>,<b>}\input{<mainBase 或 .labtex-main.tex>}   includeOnly 非空时（作为一个 argv 元素传入，不经过 shell）；
                                                       此时默认不用格式（hint=include_only）。先加载格式、再执行 \includeonly{…}\input{…} 能否工作是 UNVERIFIED，
                                                       WP5 在 TeX Live 上验证，能的话放开
```

**texlive · full（latexmk）**：

```
latexmk -norc -r /etc/labtex/latexmkrc [-r latexmkrc] -f -time -interaction=batchmode -file-line-error -synctex=1 -recorder -jobname=output
        -pdf      -pdflatex="pdflatex <SE> [-fmt=preamble] %O %S"
      | -xelatex  -xelatex="xelatex <SE> [-fmt=preamble] %O %S"
      | -lualatex -lualatex="lualatex <SE> %O %S"
        <mainBase | .labtex-main.tex>
```

- `-norc`：默认**不执行项目里的 latexmkrc**，因为那是任意 Perl 代码。管理员打开 `compile.allowProjectLatexmkrc` 后，core 在请求里置 `allowProjectLatexmkrc: true`；如果主文件目录下有 `latexmkrc`，worker 就追加 `-r latexmkrc`（仍然在沙箱里执行）。
- `-f`：出错也跑完所有 pass，尽量产出 PDF（Overleaf `LatexRunner.js` 在 `stopOnFirstError = false` 时就是 `-f`）。
- full 默认不用格式（`settings.compile.formatCacheStages = ['fast']`）。只有管理员把 `'full'` 加进去，core 才会给 full 作业发 `formatPolicy: 'use'`。手动编译默认是 chain（§6.4），所以按 Mod-Enter 的人同样先拿到带格式的 fast 预览。
- pass 数：数 stdout 里 `^Run number \d+ of rule '(pdf|xe|lua)latex'` 的行（Overleaf 的做法）；单遍时为 1。
- **UNVERIFIED**：latexmk 4.8x 中 `-pdflatex=`、`-xelatex=`、`-lualatex=` 的精确拼写，以及 `-xelatex` 模式下 `%O` 是否带上 `-no-pdf`。WP5 在 TeX Live 机器上验证。

`/etc/labtex/latexmkrc`（WP5 交付为 `deploy/latexmkrc`；下面是文件里规则部分的原文，逐字，开头的说明注释不在块里。这个文件的 sha256 前 16 位就是缓存键里的 `rcHash`，§6.3，改它会让已有的缓存全部失效）：

```perl
$max_repeat = 5;
$bibtex_use = 2;                       # 有 .bib 就跑 bibtex/biber
$recorder = 1;
$silence_logfile_warnings = 1;
$pdf_previewer = 'none'; $preview_continuous_mode = 0;
$hash_calc_ignore_pattern{'pdf'} = '^/(CreationDate|ModDate|ID)';
add_cus_dep('glo', 'gls', 0, 'run_makeglossaries');
add_cus_dep('acn', 'acr', 0, 'run_makeglossaries');
sub run_makeglossaries { return system('makeglossaries', $_[0]); }
# 不设 $go_mode：我们只复制产物、不移走它们，latexmk 的"已是最新"判断仍然有效
```

**texlive · 格式 dump**（format 作业，§6.11）：cwd 是 fmtbuild 副本里的 `/work/<mainDir>`；

```
pdflatex: pdftex -ini -interaction=batchmode -halt-on-error -recorder -jobname=preamble "&pdflatex" mylatexformat.ltx <mainBase>
xelatex:  xetex  -ini -interaction=batchmode -halt-on-error -recorder -jobname=preamble "&xelatex"  mylatexformat.ltx .labtex-main.tex
成功 = 退出码 0 且 preamble.fmt 大小 > 0
```

形式取自 mylatexformat README 里的 `etex -initialize [opts] "&pdflatex" mylatexformat.ltx """abc.tex"""`（TeX Live 中 `etex` 就是 pdfTeX）。三重引号是给 shell 用的，我们用 argv 直接 spawn，不需要。**UNVERIFIED**：本机没有 TeX Live。

**tectonic**（开发和真实编译测试；本机已在 §6.9 的沙箱里实测）：

```
fast: tectonic -X compile <mainBase | .labtex-main.tex> --outdir . --synctex --keep-logs --keep-intermediates --untrusted --only-cached --reruns 0 -Z continue-on-errors
full: tectonic -X compile <mainBase | .labtex-main.tex> --outdir . --synctex --keep-logs --keep-intermediates --untrusted --only-cached -Z continue-on-errors
env:  TECTONIC_CACHE_DIR=/opt/tectonic-cache      （宿主的 tectonic.cacheDir 只读绑进来）
```

- `-Z continue-on-errors`（tectonic 0.17 的不稳定选项）：遇到 TeX 错误也跑完、写出 PDF，日志里照样有 `! …` / `l.N …`，所以有错的文档在 tectonic 下也是 `errors`，与 TeX Live（latexmk `-f`）一致。
- 只有 XeTeX 内核：不管项目设的是哪个 compiler，都用 XeTeX 跑。`engineImpl` 不同，所以缓存不会和 texlive 混用。
- `--untrusted` 会无视项目的 shell_escape；不支持格式缓存（`format.state = 'unsupported'`，`hint = 'engine'`）；忽略 includeOnly；不注入 memoize、不预转换 EPS（`JobResult.memoize = null`）。
- 产物叫 `<stem>.pdf/.log/.synctex.gz`，`collect` 时改名为 `output.*`。
- 预热：`node scripts/warm-tectonic.mjs` 在沙箱外联网，对 `fixtures/tex/*` 各编一次（首次约 6 分钟，缓存 42–47 MB）；第二遍用 `labtex-worker tectonic-argv --work <dir> [--bin …] [--cache-dir …]` 打印的 worker 沙箱 argv 在沙箱里 `--only-cached` 复核（`tectonic-argv` 只打印，不跑）。之后沙箱里一律 `--only-cached`。缓存每 7 天要联网核对一次 bundle 摘要：沙箱里绑了 CA 证书（§6.9），核对在空网络命名空间里很快失败、回退到缓存，所以过期缓存不用再联网。

**fake**（确定性；作为沙箱里的可执行文件运行，所以也覆盖了沙箱路径）：

```
argv: /opt/labtex/fake-tex --stage <fast|full> [--fmt /fmt/preamble.fmt] [--include-only a,b] <mainBase | .labtex-main.tex>
dump: /opt/labtex/fake-tex --ini --jobname preamble <mainBase>
```

宿主上的 `labtex-worker` 可执行文件以只读方式绑到 `/opt/labtex/fake-tex`；`main()` 发现 `argv[0]` 的文件名是 `fake-tex` 时进入 fake 模式。输出规格见 §6.15。

### 6.9 沙箱：bwrap 完整参数（`sandbox/bwrap.rs`，纯函数，做黄金测试）

```
bwrap
  --die-with-parent --new-session
  --unshare-all --unshare-user --disable-userns          # 断网（只剩 lo）；独立 user/pid/ipc/uts/cgroup ns；禁止再嵌套 userns
  --cap-drop ALL --hostname labtex
  --clearenv                                             # 必须写在所有 --setenv 之前
  --setenv PATH <texBin>:/usr/bin --setenv HOME /tmp/home --setenv TMPDIR /tmp --setenv LANG C.UTF-8 --setenv TZ <tz>
  --setenv TEXMFVAR /texmf-var --setenv TEXMFCONFIG /texmf-var/config --setenv TEXMFHOME /nonexistent
  --setenv XDG_CACHE_HOME /texmf-var/cache                # fontconfig 用户缓存落在预热好的 seed 里（§10.1），不再每个作业重扫
  --setenv openout_any p --setenv openin_any a           # TeX 只能写 cwd 及其子目录
  --setenv shell_escape <f|p|t>
  [--setenv TEXFORMATS /fmt:]                            # 只在用格式时；末尾冒号 = 再接上默认搜索路径
  [--setenv TECTONIC_CACHE_DIR /opt/tectonic-cache]      # 只在 tectonic 时
  --ro-bind /usr /usr
  --symlink usr/bin /bin --symlink usr/sbin /sbin --symlink usr/lib /lib --symlink usr/lib64 /lib64
  --ro-bind-try /etc/ld.so.cache /etc/ld.so.cache --ro-bind-try /etc/fonts /etc/fonts
  --ro-bind-try /var/cache/fontconfig /var/cache/fontconfig
  --ro-bind-try /etc/passwd /etc/passwd --ro-bind-try /etc/group /etc/group --ro-bind-try /etc/localtime /etc/localtime
  --ro-bind-try /etc/texmf /etc/texmf                    # 发行版打包的 TeX Live
  [--ro-bind <texRoot> <texRoot>]                        # /usr/local/texlive/2026
  [--ro-bind /etc/labtex/latexmkrc /etc/labtex/latexmkrc]
  [--ro-bind <tectonicCacheDir> /opt/tectonic-cache]     # tectonic
  [--ro-bind-try /etc/ssl /etc/ssl] [--ro-bind-try /etc/ca-certificates /etc/ca-certificates]   # 只在 tectonic：过期缓存的联网核对快速失败、回退到缓存
  [--ro-bind <tectonicBin> /opt/labtex/tectonic]         # tectonic.bin 不在 /usr 下时
  [--ro-bind <workerExe> /opt/labtex/fake-tex]           # fake
  --overlay-src <texmfVarSeed> --tmp-overlay /texmf-var  # 预热好的字体/luaotfload 缓存可读，写入进 tmpfs 后丢弃
    | --size 67108864 --tmpfs /texmf-var                 # 没有 seed 时（开发）
  [--ro-bind <fmtCandidateDir> /fmt]                     # 只在用格式时
  --proc /proc --dev /dev
  --size <tmpMb × 1048576> --tmpfs /tmp --dir /tmp/home  # --size 必须写在 --tmpfs 之前
  --bind <workRoot>/projects/<pid>/src /work             # 唯一可写的持久目录（format 作业绑的是 fmtbuild 副本）
  --chdir /work/<mainDir>
  -- <engine argv>
```

本机实测（§0.5 第 2、5 条）：去掉 TeX Live 相关的 bind 后，这组参数加 `systemd-run --scope` 和 `prlimit` 前缀，跑 tectonic 成功；`\write18` 被拒绝；`/usr` 只读；`/work` 可写；`/tmp` 大小受限。

### 6.10 限制器与进程控制（`sandbox/limiter.rs`、`sandbox/preexec.rs`）

worker 启动时探测限制器，结果写进 `WorkerHealth.limiter` 和日志。配置 `limiter: "auto"` 时按下表的顺序选第一个可用的；`selftest` 会打印探测过程。

| 模式 | 条件 | 做法 |
|---|---|---|
| `cgroup`（首选） | 自己所在的 cgroup `G` 的 `cgroup.subtree_control` 可写。生产：systemd unit `Delegate=yes`；开发：`systemd-run --user --scope -p Delegate=yes`（本机已验证） | 启动时把自己移进 `G/supervisor/`，往 `G/cgroup.subtree_control` 写 `+cpu +memory +pids`。每个作业：`mkdir G/job-<jobId>`，写 `memory.max=<memoryMb>M`、`memory.swap.max=0`、`pids.max=<tasksMax>`、`cpu.max="<cpuPercent × 1000> 100000"`；fork 之前打开 `G/job-<id>/cgroup.procs` 的 fd，在 `pre_exec` 里 `write(fd, "0")` 把子进程移进去。超时或取消：写 `cgroup.kill = 1`。结束：读 `memory.peak`、`memory.events` 里 `oom_kill` 的增量、`cpu.stat` 的 `usage_usec`，然后 `rmdir` |
| `systemd-run` | `systemd-run --user` 可用（开发机、用户会话） | 每个作业前面加 `systemd-run --user --scope --quiet --collect -p MemoryMax=<memoryMb>M -p MemorySwapMax=0 -p CPUQuota=<cpuPercent>% -p TasksMax=<tasksMax> --`。systemd-run 在自己的进程里 exec，pid 不变，所以 `pre_exec` 设的 rlimit 依然有效（minimal 已实测）。拿不到 OOM 计数：被 SIGKILL 且不是我们杀的，记 `reason='killed'` |
| `rlimit` | 以上都不行（容器内） | 只靠 rlimit，另外设 `RLIMIT_AS = 2 × memoryMb`。管理页显示黄色告警：没有按作业的进程数和内存精确限制 |

所有模式下，`pre_exec`（fork 之后、exec 之前，只调用 async-signal-safe 的函数）依次做：

1. `setpgid(0, 0)`，自成一个进程组；
2. `prctl(PR_SET_PDEATHSIG, SIGKILL)`；
3. `setrlimit`：`RLIMIT_FSIZE = fsizeMb`、`RLIMIT_NOFILE = 1024`、`RLIMIT_CORE = 0`、`RLIMIT_CPU = ceil(timeoutMs / 1000) + 5`；
4. 往 `/proc/self/oom_score_adj` 写 `1000`：宿主内存吃紧时，OOM killer 先杀编译进程，不杀 core（本机实测非特权可写）；
5. `cgroup` 模式下写 `cgroup.procs`。

超时由 tokio 计时，到点后：`cgroup` 模式写 `cgroup.kill`，其他模式 `killpg(pgid, SIGKILL)`。minimal 实测过：杀掉外层 bwrap 的进程组后，沙箱内的子孙进程全部消失（`--die-with-parent` 加上 pid namespace 的 init 退出）。

**槽位数**：`slots = max(1, min(floor(nproc / 2), floor((MemTotalMb − 2048) / memoryMb), 12))`，可以用配置 `slots` 覆盖。本机 16 核、27 GiB、每作业 2048 MiB → `min(8, 12, 12) = 8`。格式 dump 也占一个槽，每个 worker 同时最多 1 个。

### 6.11 导言区格式缓存（`fmt.rs`，worker 内）

**core 侧的策略**（决定 `JobRequest.formatPolicy`）：

```
formatPolicy = 'use'，当且仅当以下条件全部成立：
  project.format_cache = 1
  且 settings.compile.formatCache = true
  且 stage ∈ settings.compile.formatCacheStages       （默认 ['fast']：完整 latexmk 的结果始终来自正常导言区）
  且 (compiler == 'pdflatex' 或 (compiler == 'xelatex' 且 settings.compile.formatXelatex))   （xelatex 默认关；WP5 清单第 3 条通过后改为默认开）
  且 includeOnly 为空或 stage == 'full'
否则 formatPolicy = 'off'
```

**worker 侧拆分**：

```
split(mainText, compiler):
  lualatex                                                 → unsupported（hint 'lualatex'；luaotfload 的状态无法 dump）
  B = 第一个不在注释里的 \begin{document} 所在行；找不到     → disabled（hint 'no_begin_document'）
  D = \documentclass 所在行；文档类匹配 /^(ctex(art|rep|book|beamer)|ltj\w*|jlreq|bxjs\w*)$/ → disabled（hint 'class_loads_fonts'）
  如果 B 之前有用户自己写的 \endofdump 或 \csname endofdump\endcsname（不在注释里）：
      M = 它所在的行；dumpable = 第 [0, M) 行；transformed = null           （尊重用户）
  否则如果 compiler == 'pdflatex'：
      M = B；dumpable = 第 [0, B) 行；transformed = null
  否则（xelatex）：
      k = B 之前第一个匹配 FONT_LINE 的行；没有就令 k = B
      k ≤ D                                                   → disabled（hint 'class_loads_fonts'）
      M = k；dumpable = 第 [0, k) 行
      transformed = 主文件全文，只在第 k 行**行首**插入 "\csname endofdump\endcsname"（不增加行数，行号不变）
FONT_LINE = ^\s*\\(?:(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(?:fontspec|unicode-math|xeCJK|ctex|polyglossia|mathspec|fontsetup)\b[^}]*\}
                    |setmainfont|setsansfont|setmonofont|newfontfamily|newfontface|setmathfont|setCJK\w*font|defaultfontfeatures|xeCJKsetup|ctexset)
baseKey = sha256("fmt-v1\0" ‖ engineImpl ‖ "\0" ‖ compiler ‖ "\0" ‖ dumpable)
```

**查找**（每个 `formatPolicy = 'use'` 的作业，≤ 5 ms）：

```
candidates = cacheRoot/fmt/<engineImpl>/<baseKey>-*/，按 mtime 从新到旧，最多 4 个
对每个候选读 deps.json（dump 时 -recorder 记下的、/work 下被读取的项目文件 {path: hash}，不含主文件）：
   每个 dep 的 hash 都和本次 manifest 一致 → 有效
有效且 status.json = ok                       → state 'used'：用它（ro-bind 到 /fmt，-fmt=preamble，TEXFORMATS=/fmt:；xelatex 时写出 .labtex-main.tex 并编译它）
有效且 status = failed 且失败在 24 h 内        → state 'failed'：这次不用（负缓存）
没有有效候选                                  → state 'missing'，key = baseKey：这次不用；core 随后安排 dump
```

**dump**（`POST /v1/formats`，在项目空闲时由调度器派发，优先级 3）：

1. 持项目锁（只在这一步，毫秒级）把 `projects/<pid>/src` 里**属于 state.json 文件清单的源文件**（不含 output.*、aux 类文件）用 `cp -al` 式硬链接复制到 `fmtbuild/<uuid>/`（tmpfs 上，开销极小），然后放锁。prepare 写源文件用的是"写临时文件再 rename"，新内容是新 inode，所以之后同项目的编译和这次 dump 互不干扰——这就是 dump 不占项目 running 位、可以和同项目的 fast 并发的依据（§6.4）。重新拆分；算出的 baseKey ≠ `req.key` 时返回 `stale`。
2. 写出 `.labtex-main.tex`（xelatex 时），在同样的沙箱和限额下执行 §6.8 的 dump 命令，超时用 `formatTimeoutMs`。
3. 成功时：解析 `preamble.fls` 里的 `INPUT /work/…` 行，得到读过的项目文件（去掉主文件和 `.labtex-main.tex`），哈希取自 state.json，生成 deps.json。目录名为 `<baseKey>-<sha256(deps.json) 前 8 位>`，内含 `preamble.fmt` 和 `status.json {"status":"ok","at":…,"ms":…}`。失败时：目录内只写 `status.json {"status":"failed","at":…}` 和 `dump.log`（日志末尾 4 KiB），deps.json 用 `.fls` 里已有的部分，没有就写 `{}`。
4. 删除 `fmtbuild/<uuid>`。失败**不推给用户**，只记 info 日志。

**静默回退**：带格式的运行结束后，只要出现下面任意一种情况，就**在同一个作业里**不带格式立即重跑一次（用剩余的超时预算），并把该候选的 status 改成 `failed`，结果 `format.state = 'fallback'`：

- 没有产出 PDF，且不带格式重跑能出 PDF（正文里的致命错误不算格式的错，不把候选标 failed；WP5 `fmt::judge_format_run`）；
- 日志里出现 `Fatal format file error`、`I can't find the format file` 或 `was written by`（格式与引擎版本不符）；
- 有错误位于主文件、且行号 < M。

**其他规则**：

- 日志和 synctex 里出现的 `.labtex-main.tex` 一律由 core 映射回 `mainPath`（行号相同）。
- TeX Live 升级会改变 `engineImpl`，旧格式随之作废。GC：`cacheRoot/fmt` 总量超过 `fmtCacheMaxMb`（2048）时按 mtime 做 LRU 淘汰；不是当前 `engineImpl` 的目录直接删除。
- 两个项目导言区相同（同一模板）时共享同一个格式，因为键里没有 projectId。但只有 dump 的硬链接副本里除主文件与已记依赖之外没有别的项目文件时，候选才跨项目共享；否则候选目录名带 `p<projectId>`（`<baseKey>-p<id>-<deps8>`），只给本项目用（dump 的 TeX 能改写 `preamble.fls`，抹掉对项目本地宏包的依赖）。失败候选一律 per-project：一个项目判定共享候选失败，只对它自己关掉（WP5）。
- **memoize**（TikZ 缓存）：worker 在派生主文件的 `\documentclass` 类名右花括号之后注入 memoize（§6.8 第 1 条），作业后自己抽取 extern（§6.7），不依赖 shell-escape。注入点在导言区最前面，所以 memoize 会被 dump 进 `preamble.fmt`；2026-10-19 在生产机上验证正常（`tests/texlive.rs` 的 memoize 用例：fast → dump → used，extern 抽出并在下一次被用上）。注入里的 `memo dir=output` 让带格式和不带格式的编译共用同一个 memo 目录。
- **ctex 文档类**：`ctexart`、`ctexrep`、`ctexbook`、`ctexbeamer` 在类文件里加载字体，导言区无法预编译（`hint = 'class_loads_fonts'`）。core 收到这个 hint 时在日志面板追加一条 `{ level: 'info', source: 'labtex', message: '该文档类在类文件里加载字体，无法预编译导言区；改用 \\documentclass{article} 加 \\usepackage{ctex} 可以提速' }`。内置中文模板 `article-zh` 就是这种写法：`\usepackage[UTF8]{ctex}` 单独一行，FONT_LINE 能命中它，`\endofdump` 插在这一行之前，前面的部分可以 dump。

### 6.12 产物、定稿、保留策略与 URL（`buildstore.ts`）

1. worker 把 `output.pdf`、`output.log`、`output.synctex.gz`、`output.blg`、`output.aux`、`output.bbl`（有就复制；只收 `S_ISREG` 且 `st_nlink == 1` 的文件，打开时不跟随符号链接，§6.7）从 `/work/<mainDir>/` **复制**到 `$dataDir/builds/<projectId>/<buildId>.tmp/`。产物总大小超过 `outputMaxMb` 时不复制 PDF，结果为 `reason = 'output_too_large'`。
2. core 收到 `JobResult` 后：
   - 解析 `output.log` 和 `output.blg`，得到 `ParsedLog`，写成 `log.json`（§6.13）。原始日志超过 1 MiB 时放到 `worker_threads` 里解析。
   - 写 `meta.json`（即 `BuildView`）。
   - `rename(<buildId>.tmp, <buildId>)`，保证原子性。
   - 插入 `compiles` 行，发 `compile.build`。
3. URL：`GET /api/projects/:projectId/builds/:buildId/files/:name`，`name ∈ ArtifactName`。`artifactPath()` 和两个 synctex 端点共用同一个校验：`buildId` 匹配 `^[0-9a-z]{8,11}-[0-9a-z]{4}$`；`SELECT 1 FROM compiles WHERE project_id = ? AND build_id = ?` 命中，且 `name` 在这一行的 `artifacts` 里；`path.resolve` 之后必须以 `<buildsDir>/<projectId>/` 开头。任何一条不满足都返回 404。测试：`GET /api/projects/1/builds/..%2F2%2F<id>/files/output.pdf` 返回 404（Hono 是否把 `%2F` 解码进路径参数为 **UNVERIFIED**，校验不依赖它）。响应头 `Cache-Control: private, max-age=31536000, immutable` 和 `ETag: "<buildId>-<name>"`；支持 `Range`，pdf.js 按需加载大文件。`http/range.ts`（WP0）实现，约 40 行。
4. 保留：每个项目保留最近 `compile.keepBuilds`（10）个产物目录，另外每种 stage 至少保留最新 1 个 `ok`/`errors` 的。更早的目录删掉，并把对应 `compiles.artifacts` 置为 `'[]'`。core 启动时删掉没有 DB 行的 `*.tmp` 和孤儿目录。
5. `buildId` = `Date.now().toString(36) + '-' + 4 位 base36 随机`，按时间排序。

### 6.13 日志解析与编译失败卡片

**解析器**（`packages/shared/src/latex/`，WP4）：从 Overleaf `services/web/frontend/js/ide/log-parser/latex-log-parser.ts`（471 行）和 `bib-log-parser.ts`（257 行）移植，**AGPL-3.0**。文件头保留原版权声明，并注明修改内容和来源 commit `e039ad2`。

- 服务端每个构建只解析一次，结果存为 `log.json`；前端也可以 import 同一份代码，离线解析原始日志。
- TeX 的 `Missing character` 记录按源文件和字体合并为警告。摘要保留首条示例，展开条目可读取该组全部 `raw` 记录。以 `!` 开头的 TeX 错误仍按错误处理。
- 兼容 TeX Live（`(./main.tex`）和 tectonic（`(main.tex`）两种文件栈写法。开了 `-file-line-error`，所以优先用 `/^([./].*|[^\s:]+\.\w+):(\d+): (.*)/` 取得行号。
- 路径归一化：去掉 `/work/` 和 `./` 前缀，`.labtex-main.tex` 映射回主文件，然后按快照的 path→fileId 回填 `fileId`。
- 带了格式却回退时，追加一条 `{ level: 'info', source: 'labtex', message: '预编译导言区已失效，本次未使用' }`。
- `format.hint = 'class_loads_fonts'` 且文档类是 ctex 系时，追加 §6.11 那条 info。
- **"能 pdflatex 就别 lualatex"**：lualatex 构建结束后，扫描日志里的文件栈（`(…/luacode.sty`、`luatex*.sty`、`fontspec.sty`、`unicode-math.sty`、`luaotfload`、`\directlua` 报错上下文）。一个都没加载时，追加 `{ level: 'info', source: 'labtex', message: '此项目可以用 pdflatex 编译，预计快 N 倍' }`；N = 该项目 `compiles.timings` 里 pdflatex 与 lualatex 成功构建的中位耗时之比，没有 pdflatex 的历史时去掉"预计快 N 倍"。论文设置里把引擎切到 lualatex 时，前端显示同一句提示。
- **页数**：从日志 `Output written on output.pdf (14 pages, …)` 解析出 `BuildView.pageCount`；tectonic 和 fake 的日志没有这一行时为 null（fake 另写这一行，见 §6.15）。
- 测试夹具：移植 Overleaf `services/web/test/frontend/helpers/fixtures/logs/*.log` 及其期望结果，再加 tectonic 和 fake 的日志。
- **按需取日志（2026-10-14 追加）**：`log.json` 最多 500 条，每条带 `raw`，大的有上百 KB，跨境链路上不该每次构建都拉。规则：
  - 客户端（WP9）只在 `BuildView.errors + warnings > 0`，或者日志面板开着时，才取这次构建的日志；
  - 列表用精简视图：`GET …/builds/:buildId/files/log.json?view=summary` 返回同一个 `ParsedLog`，但每条的 `raw` 为 `''`；展开某一条时取 `…/files/log.json?entry=<下标>`，返回那一条完整的 `LogEntry`（下标越界 404）。这两个查询参数由 WP4 的产物端点（#74）处理，路径校验、`immutable` 缓存头和 ETag（各变体各一个）与 §6.12 第 3 条相同；不带参数时仍返回完整 `log.json`（下载用）。二进制端点不进 `Api` 表，所以不需要改契约。

**编译失败卡片**（`episodes.ts`，WP4；思路来自 buzz-zulip 调研 §5.4，用于"失败要醒目、成功淡化"）：

- 一篇论文的主文件从**第一次失败**（outcome ∈ `errors | failed`，且这次构建是 full 或 manual）到**下一次 full 成功**之间，算一个失败期。每个失败期在论文话题里最多一张卡片，`systemKey = 'compile_failed:<projectId>:<since>'`。失败期状态持久化在 WP4 的迁移 `0400-compile-episodes.sql`：`compile_episodes(project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, since INTEGER NOT NULL, system_key TEXT NOT NULL, rev INTEGER NOT NULL, last_build_id TEXT NOT NULL) STRICT`，core 重启后仍能找到当前那张卡片。
- 什么时候发卡：这次失败是**手动编译**触发的；或者失败期已经持续 ≥ `channels.compileFailureCardAfterMs`（默认 120 000 ms），且最近一次失败来自 background full（也就是内容静止下来以后）。
- 失败期内错误信息（`errors`、`firstError`、`mainPath`、`compiler`、outcome）变了：`channels.upsertSystem` 原位更新（`rev + 1`，发 `message.updated`）；同样的错误再失败一次不更新卡片。缓存命中也算一次结果（按被回答的请求的 trigger 和 requestedBy、此刻完成）：撤销改动后命中已有的好 full 构建就结束失败期，手动请求命中缓存里的 `errors` 构建算手动失败。`timeout`、`cancelled`、`internal` 既不开始也不结束失败期；延迟发卡只看 `trigger = 'background'` 的失败，另有一个 `since + compileFailureCardAfterMs` 的计时器。恢复后的卡片 `buildId` 是修好的那次构建，`firstError` / `errors` 保留最后一次失败的（WP4）。修好以后，把卡片更新为 `state: 'recovered'`、`recoveredBy` = 修好那次构建的 `requestedBy[0]`，前端折叠成一行"✔ 编译恢复 · 失败持续 7 分钟 · 李四修复"。读者没有 `project.read` 时卡片里的 `firstError` 被裁掉（`redactMessage`）。
- 编译成功**不发任何消息**，只把论文话题行上的状态点变绿（`Topic.compileStatus`）。
- 系统消息不计未读（§3.4）。整个功能可以用 `settings.channels.compileFailureCards = false` 关掉。

### 6.14 SyncTeX（`compile/synctex/`，WP4）

本机没有 `synctex` CLI，而且解析 `.synctex.gz` 本身不难，所以**在 core 里用 TS 解析**。解析器是按 synctex(5) 的文件格式和 `synctex_parser.c` 的单位、偏移算法**独立实现**的（离线环境里没有 synctex-js 的源码，WP4），正反向查询按下面的规则写在 `query.ts`。三种引擎的产物都用这一套代码；fake、tectonic 和 TeX Live（scheme-basic，pdflatex）的产物在 e2e 里都做过双向跳转（2026-10-18 集成）。

- **解析**：`zlib.gunzipSync` 之后逐行解析，得到 `{ files, pages: Map<page, Block tree>, blockNumberLine: path → line → page → Block[] }`。坐标从 sp 换算成 bp（除以 65781.76），并加上 `X/Y Offset`。gz 文件超过 2 MiB 时放到 `worker_threads` 里解析。按 buildId 做 LRU 缓存，最多 8 个。
- **预热（2026-10-14 追加）**：一次构建定稿（`rename` 之后、发 `compile.build` 时）如果 `presence.pdfViewerCount(projectId) > 0`，并且产物里有 `output.synctex.gz`，就立即在 `worker_threads` 里解析它放进 LRU，不等第一次查询。有人开着 PDF 时双击反查很常见，冷解析大文档要几百毫秒，叠在跨境 RTT 上很明显。预热失败只记日志，查询时照常再解析。
- **路径**：`Input:<n>:/work/<path>` 去掉 `/work/` 前缀；`.labtex-main.tex` 映射回 `mainPath`；不在项目里的文件忽略。
- **正向**：`GET …/builds/:buildId/synctex/code?fileId&line&column`。找该文件该行的块；没有就往下找最近的有块的行（最多 +20 行）；按页合并成外接矩形，最多返回 5 个 → `{ positions: PdfPosition[] }`。
- **反向**：`GET …/builds/:buildId/synctex/pdf?page&h&v`。在该页找包含 (h, v) 的最内层 hbox；没有就取垂直距离最近的 → `{ location: CodeLocation | null }`。
- **UNVERIFIED**：与官方 `synctex` CLI 的一致性。WP5 在 TeX Live 机器上，对 3 个样例文档各取 50 个点生成金标准，要求误差 ≤ 1 bp。

### 6.15 fake 引擎规格（core 的 `fake-worker.ts` 与 worker 的 `fake_tex.rs` 都按这一份实现）

主文件里的指令行：

```
%!fake delay=800                     模拟耗时（毫秒）；默认 fast 50、full 150；期间可以被取消
%!fake outcome=errors                ok | errors | failed | timeout | crash；默认 ok
%!fake error=12:Undefined control sequence.      可以写多次
%!fake warning=20:Citation `x' on page 1 undefined on input line 20.
%!fake fmt=fail                      dump 失败
%!fake fmt=badfmt                    带格式运行时，日志里写 "Fatal format file error"，不产出 PDF（用来测回退）
%!fake oom                           worker 版：在沙箱里申请 2 × memoryMb 内存（cgroup 模式下会被 OOM 杀掉）；core 版：返回 reason 'oom'
%!fake memoize=2                     job.memoize 为真时写出 output.mmz，声明 2 个 extern；作业后 worker 用 `fake-tex --memoize-extract output`
                                     代替 memoize-extract.pl，在 output.memo.dir/ 下写出 2 个 extern，JobResult.memoize.extracted = 2；
                                     下一次（extern 已存在）extracted = 0。core 版直接按同样规则返回
%!fake symlink=output.pdf:/etc/passwd   worker 版：在 /work/<mainDir> 里把 output.pdf 建成指向该路径的符号链接（测 §6.7 的不跟随）
%!fake symlinkdir=chapters:/tmp         worker 版：把 chapters 建成指向该目录的符号链接，再往 chapters/x 写文件
```

输出（相同输入得到**字节完全相同**的文件）：

- `output.pdf`：一个约 150 行的最小 PDF 生成器手写。每遇到一个 `\section{…}` 起一页（没有就 1 页），A4 尺寸（595 × 842 bp），Helvetica 12 pt。第一行 `labtex-fake <digest12> <stage>`，下面是节标题。`digest12` 是 `sha256(按 path 排序后逐条拼接的 "<path>\0<hash>\n")` 的前 12 位，两个实现都能从 `JobRequest.manifest` 算出，结果相同。pdf.js 能渲染，Playwright 可以断言这段文字。
- `output.log`：TeX 风格。错误输出为 `./main.tex:12: Undefined control sequence.` 再跟 `l.12 …`；警告输出为 `LaTeX Warning: … on input line 20.`；有 PDF 时最后一行写 `Output written on output.pdf (<页数> pages, <字节数> bytes).`。这样真实的日志解析器也会被测到。
- `output.synctex.gz`：**真实的 SyncTeX 文本格式**。主文件第 L 行映射到该行所在节对应的页，`h = 72`，`v = 72 + 14 × (L − 节起始行)`，宽 451，高 10（单位 bp）。core 的 TS 解析器和 SyncTeX 端点据此做确定性测试。
- `fmt=…` 和 `--ini`：dump 时写出 `preamble.fmt`，内容为 `fake-fmt <dumpable 的 sha256>`；用格式时检查它存在。

### 6.16 超时与限额（全部在 `RuntimeSettings.compile`，管理员在线可改，下一个作业生效）

| 键 | 默认 | 说明 |
|---|---|---|
| `fastTimeoutMs` | 60 000 | 单遍预览 |
| `fullTimeoutMs` | 180 000 | latexmk 完整编译（与 Overleaf CE 默认的 `COMPILE_TIMEOUT 180` 一致） |
| `formatTimeoutMs` | 120 000 | 导言区 dump |
| `maxProjectTimeoutMs` | 1 800 000 | 项目自己设的 `compile_timeout_ms`（作用于 full）不能超过它 |
| `memoryMb` / `cpuPercent` / `tasksMax` | 2048 / 200 / 256 | cgroup：`memory.max`、`cpu.max`、`pids.max` |
| `fsizeMb` / `tmpMb` / `outputMaxMb` | 1024 / 256 / 300 | `RLIMIT_FSIZE`、沙箱 `/tmp`、产物总量 |
| `slots` / `reservedManualSlots` | 0（用 worker 的值）/ 1 | §6.4 |
| `autoIdleMs` / `autoMaxWaitMs` / `fullAfterIdleMs` / `agingMs` | 2500 / 5000 / 5000 / 15 000 | §6.4、§6.5 |
| `fullMaxStaleMs` | 120 000 | 最近一次成功的 full 早于它时，auto 不能抢占 background full（§6.4） |
| `requirePdfViewerForAuto` | true | 至少一人开着 PDF 才自动编（REQUIREMENTS） |
| `keepBuilds` | 10 | §6.12 |
| `formatCache` / `formatCacheStages` / `formatXelatex` | true / `['fast']` / false | §6.11 |
| `memoize` | true | 站点总开关；项目再有自己的 `memoize`（§6.8） |
| `allowedCompilers` / `defaultCompiler` | 三种全开 / `pdflatex` | 新建项目的默认引擎；`article-zh` 模板固定 xelatex |
| `allowFullShellEscape` / `allowProjectLatexmkrc` | false / false | 两道管理员开关 |

"没有会员、没有编译限制"的含义是：以上数值全部由管理员决定，代码里没有写死的套餐，schema 的上限只防手误（超时上限 1 天，§10.5）。项目数、协作者数默认不限（`limits.*` 为 0）。

---

## 7. Git 历史（WP6，`packages/server/src/history/`）

### 7.1 仓库与执行环境

- 每个项目一个裸仓库：`$dataDir/git/<projectId>.git`，用 `git init --bare -b main` 创建，只有 `refs/heads/main` 一条线。第一次快照时惰性创建；WP3 在新建或导入项目后会立刻调用 `history.snapshot(id, 'import')`。
- SQLite 的 `history_commits` 是索引（列表、作者、标签），git 存内容。
- 所有 git 子进程都用 argv 方式 spawn，**不经过 shell**，并且**不继承** `process.env`（否则父进程的 `XDG_CONFIG_HOME`、`GIT_CONFIG_GLOBAL`、`GIT_DIR`、`GIT_CONFIG_PARAMETERS` 都会生效）。环境变量只有：`{ PATH, HOME: $dataDir/git-home, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ATTR_NOSYSTEM: '1' }`。所有 sha 参数先校验 `^[0-9a-f]{40}$`，ref 和路径参数前加 `--end-of-options`（或 `--`）。每次调用超时 30 s。
- 同一个项目的 git 操作用一把异步互斥锁串行化；不同项目之间可以并行。
- 每写 50 次快照，跑一次 `git gc --auto --quiet`。

### 7.2 快照触发

| trigger | 条件 | 默认值（`RuntimeSettings.history`） |
|---|---|---|
| `idle` | 距最后一次改动已过 `idleSnapshotMs`，且 `dirty_since != null` | 60 000 ms（DESIGN §2.9 引用这个值） |
| `interval` | 持续编辑中，`now − dirty_since ≥ maxSnapshotIntervalMs`（每 30 s 检查一次） | 600 000 ms |
| `manual` | `POST …/history/snapshot`（可以带 label）；前端历史页"当前"条目的 [生成快照并比较] 也调它（DESIGN §2.7） | — |
| `anchor` | 建引用消息或批注时 `history.ensureSnapshot`：`dirty_since` 非空才打，保证 `TextAnchor.sha` / `snapshot_sha` 指向的快照里一定有被引用的文字 | — |
| `pre-restore` / `restore` | 恢复前先存一份当前状态，恢复后再存一份 | — |
| `import` | zip 导入或新建项目之后 | — |
| `shutdown` | 收到 SIGTERM 时，给所有 dirty 的项目各存一次（总预算 20 s） | — |
| `pull` | git fetch 读 refs 之前（`info/refs?service=git-upload-pack`）：有未快照的改动或还没有快照时才打（§7.6） | — |
| `push` | 不是快照：git push 合并进实时文档后，推送的 head 以这个 trigger 记进索引（§7.6） | — |

改动来源统一是 `docs.onProjectChanged`（正文编辑和文件树变化）。`HistoryService` 用它维护 `dirty_since`、`last_change_at`，以及 `dirty_authors[userId] += chars`（插入字符数 + 删除字符数）。这些先在内存里累积，每 10 s 写回 `history_state` 一次，所以重启最多丢 10 s 的作者权重。

### 7.3 作者归属

- **git author** = 这一段时间 `dirty_authors` 权重最大的用户。其他权重 ≥ 总量 1% 的人，按权重降序写成 `Co-authored-by:` trailer（GitHub、GitLab 都能识别）。没有人类作者时（例如纯系统导入），author 就是 committer。
- 邮箱：用户填了 `email` 就用它，否则用 `<username>@users.labtex.invalid`（`.invalid` 是 RFC 2606 保留的顶级域）。committer 固定为 `labtex <labtex@localhost.invalid>`。
- 提交信息格式（trailer 都放在最后一段，minimal 已实测能被 `%(trailers)` 读出）：

  ```
  <label 或 "Snapshot">: 3 files changed

  Labtex-Trigger: idle
  Co-authored-by: Bob Li <bob@users.labtex.invalid>
  ```

### 7.4 写快照（`git fast-import`，本机已验证）

```
snapshot(projectId, trigger, { label, by }):
  lock(projectId)
  snap = docs.getProjectSnapshot(projectId)                 // 与编译看到的是同一份一致快照
  for f in snap.files: f.gitSha = sha1("blob " + size + "\0" + bytes)       // 在 Node 里算
  prev = history_state.tree_files
  changed = 新增的，或 gitSha 不同的文件；removed = prev 里有、snap 里没有的路径
  if changed ∪ removed 为空:
     trigger ≠ manual → 清掉 dirty 标记，return null
     trigger = manual 且带了 label → 只给 HEAD 打 label，不新建提交，返回 HEAD 的 CommitView
  stream =
    "commit refs/heads/main\n"
    "author <A> <email> <unixSec> +0000\n" "committer labtex <labtex@localhost.invalid> <unixSec> +0000\n"
    "data <byteLen(msg)>\n<msg>"
    (有 head ? "from refs/heads/main^0\n" : "")
    for f in changed:  "M 100644 inline <path>\n" "data <size>\n" <bytes> "\n"
    for p in removed:  "D <path>\n"
  spawn('git', ['fast-import', '--quiet', '--date-format=raw'], { cwd: repo })，把 stream 写进 stdin
  newHead = git rev-parse refs/heads/main
  numstat = git diff --numstat --no-renames <head 或空树 4b825dc642cb6eb9a060e54bf8d69288fbee4904> <newHead>
  sections = 对 changed 里的 .tex 文件，用 shared/sections.ts 的 extractSections 分别取新旧两版的节（编号按各自那一版整个项目的主文件 include 树，sectionsInDocument；旧版只读改了或删了的文件的旧 blob），凡是 hunk 落进的节（按行号区间）记下 '<编号> <标题>'，去重，最多 8 个
  INSERT history_commits(…, sections)；UPDATE history_state SET head_sha, tree_files = {path: gitSha}, dirty_since = NULL, dirty_authors = '{}'
  events.publish({ type: 'history.commit', … }, { kind: 'project', projectId })
```

- `data <n>` 的 n 是**字节数**。minimal 第一次实测时把字符数当成字节数，fast-import 就报错了。
- 路径以 `"` 开头或含有 LF 时，按 fast-import 规范写成 C 风格的引号字符串。`paths.ts` 本来就禁止 LF，所以实际只需要处理 `"`。
- 二进制文件也走 `inline`，git 会自动按内容去重。
- git 存不了的路径段（`.git`、`git~1` 这一类，§3.4）现在 API 和 zip 导入都拒绝；规则生效前就存在的这类文件，快照跳过它们（不进 `tree_files`，记一条 warn，`history/fastimport.ts` 的 `gitRefusesPath()`），整篇恢复也不删它们。fast-import 失败后删掉它留下的 `fast_import_crash_*`。

### 7.5 查询、diff、恢复

| 端点 | 实现 |
|---|---|
| `GET …/history?before&limit&labeled` | 直接查 `history_commits`（`ORDER BY created_at DESC, sha DESC`，游标 `before=<createdAt>:<sha>`，每页最多 100 条），不调用 git；另返回 `history_state.dirty_since`（内存里还没落盘的也算），给历史页的"有未快照的改动"条目用 |
| `GET …/history/diff?from&to&path` | sha 在 handler 里校验（`resolveSha`；`API_SCHEMAS` 只限长度）：不是 40 位小写十六进制、或不是本项目 `history_commits` 里的提交 → 404，在任何 git 调用之前（`to` 还可以是 `HEAD`；`from` 还可以是空树 `4b825dc642cb6eb9a060e54bf8d69288fbee4904`，第一个快照"和上一个快照对比"用它）。执行 `git diff --no-color --no-ext-diff -U3 --find-renames <from> <to> [-- <path>]`，解析成 `FileDiff[]`；二进制文件另用 `git cat-file -s` 填 `oldSize`、`newSize`。单个文件的 diff 超过 1 MiB 时标 `tooLarge: true`，省略 hunks |
| `GET …/history/tree?sha` | 校验 sha（同上，404）；`git ls-tree -r -l --end-of-options <sha>` → `TreeEntry[]`（文本或二进制按 §3.4 的规则判定） |
| `GET …/history/file?sha&path` | 校验 sha，再用 §3.4 的路径规则校验 path，然后 `git cat-file blob <sha>:<path>`；带 `Content-Disposition: attachment` |
| `GET …/history/zip?sha` | 校验 sha；`git archive --format=zip --end-of-options <sha>` 流式返回，文件名 `<项目名>-<sha7>.zip`；弱 ETag，不支持 Range（§4.1） |
| `GET …/history/commits/:sha`（#103） | 校验 sha（404）；`store.commit` → `commitView`。深链 `/p/:id/history/<sha>` 用它一次拿到要看的快照，列表照旧从最新的一页开始 |
| `POST …/history/snapshot` | `snapshot(projectId, 'manual', { label, by })` |
| `POST …/history/restore {sha, paths?}` | 见下 |
| `PUT …/history/labels/:sha` | 更新 `history_commits.label`。项目有论文话题时，发一条 `version_labeled` 系统消息 |

**恢复**：

```
1. snapshot(projectId, 'pre-restore', { by })
2. git ls-tree -r -z <sha> 得到目标文件集合；git cat-file --batch 一次读出全部内容；挡路的文件夹行用 history/store.ts 的只读查询
   folders(projectId) 找出来（ProjectSnapshot 不含文件夹），计划在任何改动之前检查完，做不到就 409，不会半途而废
3. 指定了 paths 就只处理这些路径；否则恢复整个项目：目标里没有的当前文件 → docs.deleteFile
4. 对每个目标文件：
     文本，当前存在   → docs.replaceText(fileId, text, { userId, reason: 'restore' })   （逐行 diff，未改动的行保留原 item：光标、批注锚点不动；所有在线协作者实时看到）
     文本，当前不存在 → docs.writeFile(kind: 'text')
     二进制          → docs.writeFile(kind: 'binary')
5. snapshot(projectId, 'restore', { by, label: `Restore ${sha.slice(0, 7)}` })
6. 论文话题里发一条 history_restored 系统消息；写 audit_log
```

恢复**从不**执行 `git reset`：历史只增不减，"恢复"本身也是一个新版本，可以再恢复回去。

### 7.6 git over HTTPS：clone、pull、push（第二阶段）

每篇论文的裸仓库（§7.1）同时就是它对外的 git 仓库：`<publicUrl>/git/<projectId>.git`。实现：`history/githttp.ts`（CGI 桥）、`history/hooks.ts`（receive 钩子）、`history/push.ts`（推送计划，纯函数）、`GitHistory.prepareRefs / pushSession`（`service.ts`）。

**认证**：个人访问令牌（`access_tokens`，`auth/tokens.ts`；个人设置 → 访问令牌，DESIGN §2.9）。令牌是 `ltx_` + 32 字节随机数的 base64url，只在创建它的那次响应里出现，库里存 sha256。权限 `git:read`（clone、fetch、pull）、`git:write`（push，含 `git:read`）、`mcp`（§7.7）。git 用 HTTP Basic：用户名随便填，密码是令牌（只填了用户名时把用户名当令牌）；也接受 `Authorization: Bearer`。令牌的权限从不超过它的主人：每个请求照样按主人对这篇论文的角色检查。吊销立即生效；主人被禁用时令牌一并失效（查询 JOIN users）。同一客户端 IP 一分钟内猜错 10 次，这一分钟内的请求一律 429（`AuthService.verifyAccessToken`，§2.3）。

**只服务 smart HTTP**：

| 请求 | 要求 |
|---|---|
| `GET /git/<id>.git/info/refs?service=git-upload-pack` · `POST …/git-upload-pack` | 令牌有 `git:read`；`P:project.read` |
| `GET /git/<id>.git/info/refs?service=git-receive-pack` · `POST …/git-receive-pack` | 令牌有 `git:write`；`P:file.write`（归档的论文不能推送） |

其余路径（dumb HTTP 的 `HEAD`、`objects/…`，info/refs 不带 service）一律 404；没有令牌 401 并带 `WWW-Authenticate: Basic realm="labtex"`（git 据此提示输入）；令牌权限不够 403；没有角色 404。通过后以 CGI 方式运行 `git http-backend`（§7.1 的隔离环境，外加 `GIT_PROJECT_ROOT=$dataDir/git`、`PATH_INFO`、`REMOTE_USER=<username>`、`GIT_PROTOCOL`、gzip 请求体的 `HTTP_CONTENT_ENCODING`），git 配置只经 `GIT_CONFIG_COUNT` 传给这一个进程：`core.hooksPath=$dataDir/git-hooks`、`http.receivepack`（只在推送时为 true）、`receive.denyNonFastForwards=true`、`receive.denyDeletes=true`、`receive.fsckObjects=true`、`receive.autogc=false`（gc 仍由快照的节奏触发，§7.1）。请求体与响应都是流式的，git 无输入输出 120 s 即被杀掉。

**pull 拿到的是此刻的内容**：`info/refs?service=git-upload-pack` 先在项目锁里打一个 `pull` 快照（§7.2；只在有未快照的改动或还没有快照时），所以 `git pull` 带回网页上刚刚的改动，作者照常按 `dirty_authors` 记。推送前的 `info/refs?service=git-receive-pack` 只保证有一个 head，不打快照：推送基于的那个版本因此不会无谓地过时，之后的网页改动由推送本身合并。

**push 合进实时文档**（Y 始终是事实来源，git 不直接成为写入方）：

1. `git receive-pack` 把对象收进隔离目录（quarantine），然后运行 `pre-receive` 钩子。钩子是 core 启动时写进 `$dataDir/git-hooks` 的一个 Node 小脚本，把 ref 更新和 `GIT_QUARANTINE_PATH` POST 给 core 在 `127.0.0.1` 随机端口上开的钩子服务；请求必须带这次推送的 ticket（32 字节随机数，core 只放进这一个 http-backend 的环境变量）。Caddy 只反代 core 的主端口，钩子服务不对外。
2. core 拿项目锁，检查：只接受 `refs/heads/main` 一条更新（不能推别的分支、标签，不能删除 main）；`old` 必须等于 `history_state.head_sha`（否则"请先 git pull"；通常 git 客户端已经因为不是快进而拒绝了）；`old` 是 `new` 的祖先。隔离目录必须在本仓库的 `objects/tmp_objdir-incoming-*` 下，读推送的对象用 `GIT_OBJECT_DIRECTORY` + `GIT_ALTERNATE_OBJECT_DIRECTORIES`。
3. 推送计划（`push.ts planPush`）：对 `git diff --raw -M old new` 的每一条改动，在 base（old 里的版本）、live（实时文档现在的内容，按 git blob id 比较）、theirs（new 里的版本）之间三方判断：live = base → 用推送的（写、删、改名）；live = theirs → 不用动；两边都改了而且都是文本 → `git merge-file` 按行合并，重叠就算冲突；其余（一边删一边改、两边都新建了同名文件、二进制两边都改）都是冲突。推送没有碰的路径保持实时文档的内容。改名走 `DocService.moveFile`，文件 id 不变，批注和打开的编辑器都跟着走。同时检查项目规则：符号链接、子模块、§3.4 的路径规则和保留名、主文件被删（要换主文件先在网页上换）或变成二进制、文件和文件夹互相挡路、`limits.maxUploadMb`、`maxFilesPerProject`、`maxProjectMb`。有任何问题或冲突就整个拒绝，列出路径（最多 20 个），实时文档一个字都不改；推送的人 `git pull`（网页上的改动作为一个 `pull` 快照到达），在本地按平常的方式合并后再推。
4. 写入：先删、再删挡路的空文件夹、再改名、最后写和合并；`ChangeOrigin.reason = 'push'`。写已有文本文件用 `DocService.replaceTextIf`：比较和写入在同一个 Yjs 事务里，读和写之间有人打字就在新内容上重新合并（最多 5 次），不会覆盖别人刚打的字；未改动的行保留原 item，光标和批注锚点不动，在线的人实时看到。
5. 钩子答 ok，`receive-pack` 移动 `refs/heads/main`，再运行 `post-receive`；core 收到后把 new 记进索引：一行 `history_commits`（`trigger='push'`，作者是推送人，消息是最新提交的标题，多个提交时加"（共 N 个提交）"，节照常算），`history_state.head_sha` 和 `tree_files` 换成推送的树。推送人本地的提交原样留在 main 上，下次 pull 是快进。推送产生的改动事件（`onProjectChanged` 的 `reason='push'`）只标脏、不记作者权重：推送完成后，若实时文档和推送的树一致就清掉脏标记；若合进了网页上尚未快照的改动，就保留它们的脏标记和作者，下一个快照只包含网页上的改动。
6. 项目锁从 pre-receive 一直持有到 post-receive（或 http-backend 退出、或 5 分钟超时），期间没有快照能移动 main。ref 最终没有移动时（推送中途失败），实时文档已经含有推送的内容，于是按普通改动处理：标脏并记在推送人名下，下一个快照存下它。写一条审计 `git.push`。

迁移 `0600-wp6-git-triggers.sql` 给 `history_commits.trigger` 加了 `pull`、`push`。


### 7.7 MCP：让 Claude Code、Codex 直接改论文（第二阶段，`server/src/mcp/`）

**端点**：`POST <publicUrl>/mcp`，Model Context Protocol 的 Streamable HTTP 传输，无状态：每个 POST 是一条 JSON-RPC 消息（或一批），答复是 `application/json`；不开服务器推送流，不发会话 id。只实现工具服务器用得到的部分：`initialize`（答复客户端要的协议版本——认识的，或比我们知道的最新版还新的；否则答我们最新的 `2025-11-25`；附 `instructions`）、通知（202）、`ping`、`tools/list`、`tools/call`。工具执行失败是带 `isError: true` 的结果（模型读得到原因），不是 JSON-RPC 错误。没有用官方 SDK：core 的运行时依赖保持 §1.2 的 8 个。认证同 §7.6 的个人访问令牌，`Authorization: Bearer`，令牌须有 `mcp`；带 `Origin` 的请求必须来自本站（防 DNS rebinding）。每人每分钟最多 300 次调用；`compile` 受 `limits.manualCompilesPer10s`、`post_message` 受 `limits.messagesPer10s` 约束。每次 `initialize` 记一条 info 日志（User-Agent、客户端名、协议版本）。

**接入**（命令模板在 `shared/integrations.ts`，个人设置的令牌对话框直接给出）：

```
claude mcp add --transport http -s user labtex <publicUrl>/mcp --header "Authorization: Bearer <令牌>"
export LABTEX_TOKEN=<令牌>
codex mcp add labtex --url <publicUrl>/mcp --bearer-token-env-var LABTEX_TOKEN
```

Codex 默认每次调用会改东西的工具前都请求确认；想免确认，在 `~/.codex/config.toml` 的 `[mcp_servers.labtex]` 里加 `default_tools_approval_mode = "approve"`。2026-11-13 用 Claude Code 2.1.323（协议 2025-11-25）和 Codex 0.162.1（2025-06-18）实测：找论文 → 读 → `edit_file` → `compile` 全程走通。

**工具**（`tools.ts`；全部以令牌主人的身份、按主人在该论文上的角色执行，`can()` 与 HTTP API 相同）：

| 工具 | 要求 | 说明 |
|---|---|---|
| `list_papers` | — | 能访问的论文：id、名字、频道、我的角色、最近活动、是否归档 |
| `get_paper` | `project.read` | 文件列表、主文件、编译器、此刻谁在哪个文件哪一节哪一行编辑（presence，§5.7）、上次构建、git clone 命令 |
| `read_file` | `project.read` | 带行号的文本（可指定起始行和行数） |
| `search` | `project.read` | 全部文本文件里的字面子串，`path:line: text`，最多 200 条 |
| `edit_file` | `file.write` | `old_string` → `new_string`，`old_string` 必须恰好出现一次（或 `replace_all`）；用 `replaceTextIf` 写（读写之间有人打字就重读重算，最多 5 次）；**防撞车**：别人 15 s 内在同一文件、改动行 ±2 行内有输入（presence 的 `mode = editing` 和 `line`），就拒绝并说明是谁在哪一行 |
| `write_file` | `file.write` | 新建文本文件，或整体替换文本文件（逐行 diff，只改变了的行）；二进制文件请用 git |
| `move_file` · `delete_file` | `file.write` | 改名或移动（文件 id 不变，批注跟着走）；主文件不能删 |
| `compile` | `compile.run` | 手动 full 编译，等它结束（上限 `compile.fullTimeoutMs + 60 s`），返回结果、页数、前 20 条错误和前 10 条警告（文件、行、消息、上下文，来自 `log.json`） |
| `get_compile_log` | `project.read` | 最近一次构建原始日志的末尾若干行 |
| `get_pdf_link` | `project.read` | 最近一次 PDF 的下载链接：`/mcp/pdf/<随机 id>/<论文名>.pdf`，内存里记 15 分钟，不需要令牌，用时主人仍须有角色（`links.ts`） |
| `list_comments` | `comment.read` | 批注线程：位置、被批注的原文、回复（`CommentService.list`） |
| `reply_comment` | `comment.write` | 以本人名义回复，正文末尾加"（由 Claude Code 代写）"（名字按 User-Agent 识别：Claude Code、Codex、Cursor、Gemini CLI，其余写"AI 助手"） |
| `resolve_comment` | `comment.write`（规则同 #67） | 标记解决或重新打开 |
| `read_discussion` | 论文话题 `canRead` | 论文话题里最近的消息（按读者裁剪） |
| `post_message` | 论文话题 `canPost` | 以本人名义发到论文话题，同样带"由 … 代写"；不发 @ 通知 |

**写入的标记**：工具写正文时 `ChangeOrigin.reason = 'agent'`。历史照常把这段时间的改动记在令牌主人名下，另外在快照上标 `via_agent`（迁移 `0601`；脏状态里的 `dirty_agent` 跨重启保留），历史页在这样的快照上显示"AI"（DESIGN §2.7），`CommitView.viaAgent`。
---

## 8. 前端架构（`packages/web`）

### 8.1 路由（`app/router.tsx`，WP0 冻结；页面组件归各 WP）

这是唯一的路由表，DESIGN §1.3 引用它。分享出去的链接、`testids`、e2e 都依赖它。

| 路径 | 页面 | 归属 |
|---|---|---|
| `/login` | 登录（组名来自 `GET /api/public/info`） | WP1 |
| `/invite/:token` | 邀请落地页：lookup → 注册或登录 → accept → 跳转 | WP1 |
| `/settings` | 个人资料、颜色、密码、登录设备（会话）、编辑器偏好、个人词典、通知 | WP1 |
| `/admin/:section?` | 管理：`settings`（运行参数，按 §10.5 分组）/ `users` / `invites` / `compile`（队列与 worker）/ `net`（网络：每人的往返与下载速率，#102，2026-10-14 追加）/ `audit`；缺省 `settings`，其余 404。页面组件收到的 `section` 来自 `app/contracts.ts` 的 `ADMIN_SECTIONS`（顺序即 DESIGN §2.9 的导航顺序） | WP1（编译面板组件由 WP9 导出 `AdminCompilePanel`） |
| `/` | 首页：最近会话表（DESIGN §2.2，数据来自 #94） | WP2 |
| `/c/:channelRef` | 频道"全部消息"时间线（#89）。`channelRef` = `<channelId>` 或 `<channelId>-<slug>`，只认开头的数字；slug 只是给人看的提示，不一致时用 `history.replaceState` 改成当前 slug | WP2 |
| `/c/:channelRef/t/:topicId` | 话题消息流 | WP2 |
| `/c/:channelRef/t/:topicId/m/:messageId` | 定位到某条消息。消息被移动过（换话题、换频道、转为批注）时先 `GET /api/messages/:id`（#93）解析出现在的位置，再 `replaceState` 到正确的 URL；转进批注线程的消息跳到 `/p/:projectId?thread=<threadId>` | WP2 |
| `/projects` | 项目列表（全部 / 已归档 / 回收站） | WP3 |
| `/p/:projectId` | 编辑页。查询参数：`?quote=<messageId>`（打开引用锚点）、`?thread=<threadId>`（打开批注）、`?file=<fileId>&line=<n>`（锚点解析失败时的退路，也给日志跳转用）、`?follow=<userId>`、`?logs=1`（打开编译日志面板：PDF 窗格每个历史条目只打开一次，工作区在 PDF 被隐藏时先把它显示出来；频道里编译失败卡片的 [查看日志] 用它） | WP3（布局） |
| `/p/:projectId/history/:sha?` | 历史与 diff；带 sha 时选中那个快照（列表还没翻到它时用 #103 一次往返取到；不是本项目的快照 → 显示最新的快照并提示） | WP6 |
| `/p/:projectId/chat` | 讨论栏独立窗口（`ProjectChatPanel variant="popout"`）。URL 里没有论文话题 id：路由先 `GET /api/projects/:id` 取 `ProjectDetail.topicId` 再渲染 | WP2 |
| `*` | 404 | WP0 |

- **锚点跳转只有两种**：`?quote=<messageId>` 和 `?thread=<threadId>`，两者都有实体 id 可查（引用锚点存在消息行里，批注锚点存在线程行里），没有独立的 anchorId。解析失败（游离、文件已删）时退回 `&file=&line=`（用锚点里的 `lineHint`），并提示"原文已不在，已跳到附近"。
- 窄屏（< 600）下 `/p/:projectId` 渲染只读模式（DESIGN §2.10）：PDF 和讨论两个 tab。

所有页面组件都懒加载：编辑页一个 chunk（CM6 + lezer），PDF 一个 chunk（pdf.js 本体 + worker），频道页不加载这两者，但会在空闲时和悬停时预取它们（§8.13）。懒加载用 `readyLazy`（`app/lazy.ts`，final review 2026-10-19），不用 `React.lazy`：模块已经到了就当场同步渲染，还没到就把 fallback 当普通内容渲染、到了再重渲，**从不提交 Suspense fallback**——`React.lazy` 即使 chunk 早已加载也会挂起一次，React 19 随后按 300 ms 的 fallback 节流压住内容，每次热加载都要多看 300 ms 的转圈。路由页面、工作区的面板（`projects/workspace/modules.ts`）和 PDF 查看器（`pdf/ui/PdfPane.tsx`）都这样加载；模块加载器带 `peek()`，别处已经加载过的模块第一帧就能用。`preloadRoute(pathname)`（`router.tsx`）在第一次渲染之前开始加载这个 URL 要的模块：生产构建在模块加载时就启动，`main.tsx` 把它和恢复查询缓存、会话快照放在同一个 `Promise.all` 里（同样受 150 ms 预算约束，从不 reject）。

### 8.2 布局与尺寸

布局、尺寸、断点**一律以 DESIGN 为准**：断点 600 / 900 / 1200 / 1440 / 1600 见 DESIGN §2.0；应用外壳（左栏 320 = 64 条带 + 256 话题面板、时间线内容 760、右栏 360）见 §2.2–2.3；论文工作区见 §2.4；消息气泡和讨论栏紧凑行见 §4.6。本节只定组件归属和拼装方式。

**论文工作区**（`ProjectPage`，WP3 负责拼装，各面板归各 WP）：

```
顶栏 40：面包屑 │ 菜单栏（文件 编辑 插入 视图 格式，registerMenubarItem）│ 连接质量 │ 在场头像组 │ 跟随 │ 历史 │ 布局 │ 共享 │ 讨论栏开关
├ 工作区 rail 40 ┬ rail 面板 240（180–480，可折叠）┬ EditorPane（flex） ┬ PdfPane（flex） ┬ ProjectChatPanel 340（300–480，可折叠成 0）┤
│ 文件/搜索/批注  │ FileTreePanel + OutlinePanel     │ 文件 tab 36        │ PdfToolbar 36    │ variant="column"                       │
│ 设置/快捷键     │ 或 ProjectSearchPanel（WP3）      │ 格式工具栏 32      │ （编译按钮在这里） │                                       │
│                │ 或批注列表（WP8）                  │ CodeMirror         │ 画布 / 日志       │                                       │
```

- 分栏用 `react-resizable-panels`，带 `autoSaveId`，尺寸存 localStorage；"编辑器 : PDF" 默认 50 : 50。
- **批注面板不占分栏**：正文右侧的批注栏由 `registerCommentsIntegrations()` 注册的编辑器扩展 `'comments'` 挂进每个编辑器的 `scrollDOM`（自带 React root），宽 230，收起时是 24 px 细条（DESIGN §2.5）。`ProjectPage` 不给它留列。固定导出 `ReviewPanel({projectId})` 是 rail"批注"tab 的面板（全论文未解决批注列表 + "已解决 (n)"），它挂载时打开正文旁的批注栏；tab 角标 = `qk.threads(projectId)` 里当前文件未解决的批注数（WP8）。
- **编译按钮在 PDF 工具栏**：`PdfToolbar` 归 WP9，直接渲染 `CompileButton`；注册表的 `'pdf-toolbar-left'` 槽位留给其他 feature 往工具栏左组追加按钮。另外两个槽位（WP3）：`'left'` 在顶栏左段、菜单栏之后；`'right'` 在顶栏右段最前面、连接质量指示之前。
- **讨论栏** = `ProjectChatPanel({ projectId, topicId, variant: 'column' | 'popout' })`（WP2）：`column` 是工作区右栏，`popout` 是 `/p/:projectId/chat` 独立窗口。它代替 Overleaf 的项目内聊天。
- **连接质量指示**（2026-10-14 追加）：WP3 在顶栏右段、在场头像组左边挂 WP0 的 `ConnectionIndicator`（`app/ui`，DESIGN §4.17），数据来自 `useNet`（§5.5）。频道页不挂：那里只有 SSE，没有 RTT 样本。
- 窄屏行为（1200–1599 讨论栏默认折叠、900–1199 面板覆盖、600–899 编辑器和 PDF 二选一、< 600 只读）见 DESIGN §2.4"窄屏下的工作区"和 §2.10。

**频道视图**（WP2）：左栏（频道列表 / 条带 + 话题面板 / 收起的 rail）、中间时间线（"全部消息"带话题分段头，或单个话题）、右栏（频道信息或论文信息），规格见 DESIGN §2.2–2.3。

### 8.3 状态管理与模块边界

| 类别 | 工具 | 规则 |
|---|---|---|
| 服务端数据 | TanStack Query（`app/query.ts` 导出 `queryClient` 和 `qk` 键工厂，WP0） | 键统一在 `qk` 里定义，例如 `qk.channels()`、`qk.topics(channelId)`、`qk.recentTopics()`、`qk.messages(topicId)` 与 `qk.channelMessages(channelId)`（infinite，按 id 游标）、`qk.quotes(projectId, fileId)`、`qk.project(id)`、`qk.threads(projectId)`、`qk.compile(projectId)`、`qk.history(projectId)` |
| 实时增量 | `app/sse.ts`（WP0）：`onServerEvent(type, (ev, qc) => void)` | 各 feature 在自己的 `index.ts` 里注册处理器，用 `qc.setQueryData` 打补丁。收到 `resync` 或 `hello.epoch` 变化时 `qc.invalidateQueries()` |
| 短命共享状态 | zustand，每个 feature 一个 store，放在自己的目录里 | 跨 feature **不允许**直接 import 别人的 store，只能走 `app/contracts.ts` 和注册表 |
| 协同对象 | 不进 React 状态 | `CollabSession`（WP3）放在 React context 里；组件用 `useSyncExternalStore` 订阅 |
| 写操作 | `useMutation` + 乐观更新 | 发消息时先用 `clientNonce` 显示成"发送中"；响应或 SSE 回来后按 nonce 去重替换 |

| zustand store | 归属 | 内容 |
|---|---|---|
| `app/stores/session.ts` | WP0 | status、`verified`（下面的会话快照）、me、users（`Map<id, UserSummary>`，启动时 `GET /api/users` 加载一次，`user.presence` 事件更新 online）、publicSettings、SSE 连接状态、worker 状态、未读总数（标题前缀，§8.12） |
| `app/stores/net.ts` | WP0 | 连接质量 `useNet`：`rttMs`、`history`、`recentTimeouts`、`rtoMs`、`dlKbps`、`online`、`transportUp`、`quality`（§5.5）。写入方：WP3（`recordRtt` / `recordTimeout` 经 `netping.ts`、`setTransportUp`）、WP9（`setDlKbps`）、`installNetStatus()`（会话服务挂上，写 `online`）；读取方：`ConnectionIndicator` |
| `features/channels/store.ts` | WP2 | 当前频道/话题、草稿（按用户和话题存 localStorage：`lt.draft.<userId>.<key>`，前缀由 `app/browser-keys.ts` 的 `draftKeyPrefix(userId)` 给出；未登录时不读不写；"✕ 隐藏的置顶"同样按用户存 `lt.pinHidden.<userId>.<topicId>`）、live 汇总、正在输入的人（`typing`，5 s 过期） |
| `features/projects/store.ts` | WP3 | 打开的文件标签、当前文件、面板尺寸 |
| `features/editor/store.ts` | WP7 | 当前文件的 outline、跟随状态 |
| `features/comments/store.ts` | WP8 | 选中的线程、游离分组的折叠状态 |
| `features/pdf/store.ts` | WP9 | 每个项目的 PDF 视图状态（页、缩放、滚动）、当前显示的 buildId、`compile.state` |
| `features/history/store.ts` | WP6 | 选中的提交与 diff |

**Query 缓存持久化**（`app/query.ts`、`app/kv.ts`，WP0.5；latency-verify.md G8）：下次打开页面时频道列表、话题这些先用上次的数据画出来，不必每个查询等一个往返。

- **登记**：feature 在模块加载时调 `registerPersistedQueryKeys(prefixes)`，按 TanStack 查询过滤的规则匹配（`partialMatchKey`：`['topics']` 覆盖所有频道的话题列表，`qk.channels()` 只是频道列表），返回注销函数。**持久化哪些键由 feature 决定**（WP2 的清单见 §11 WP2），WP0 自己不登记。快照里记着当时登记的前缀，恢复后本会话继续视为已登记：没打开过的页面的 chunk 没加载，也不会把它的条目从下一份快照里抹掉。
- **存储**：IndexedDB 库 `labtex`、object store `kv`、键 `lt:<userId>:query`，值 `{ format, userId, epoch, savedAt, prefixes, state: DehydratedState }`（structured clone）。只存有数据的条目，状态一律记成 success；超过 7 天、格式不对、userId 不符的快照直接丢弃。`kv.ts` 在没有 IndexedDB 或出错时退化为"什么都没存"。
- **写**：已登记的条目变化后最多每 5 s 写一次；`pagehide` 和页面转为隐藏时立即写。恢复的条目 `gcTime` 24 h。
- **读**：`main.tsx` 首次渲染前 `restoreQueryCache()`，用 `localStorage['lt.lastUser']` 找上次的用户，预算 150 ms；超时就先渲染，快照到了再 hydrate（不覆盖更新的数据）。`loadSession()` 拿到 `/api/auth/me` 之后、页面渲染之前 `adoptQueryCacheUser(me.id)`：快照属于别的用户就清缓存并删掉那份快照。
- **校正**：第一条 SSE `hello`（`noteServerHello`）：有快照且 epoch 与它不同 → 全部失效重拉；否则从快照来的条目失效重拉，并在后台重拉每个在这条 hello 之前就开始取数的其他查询（`createQueryClient()` 从查询缓存的 `fetch` 动作记下它们；还在路上的等它答完再重拉，不取消；不活跃的只标成过期）。原因：页面加载期间服务端读完、而这条页面的第一条流还没订阅时发布的事件，两边都不在（新流没有 `Last-Event-ID` 可补），曾经让第二个人看不到刚出的构建；代价是冷启动时每个这样的查询多一次后台请求（WEB-15）。之后的 hello（重连）不再处理，补发是无损的。快照只是缓存，不是事实来源。
- **清除**：401 和登出（`clearSession` → `forgetQueryCache`）清缓存、删快照、忘掉 `lt.lastUser`，并把"第一条 hello"复位，下一个会话的流照样校正一次。**主动登出**（`signOut()`）另外删掉本人的草稿（localStorage 里 `lt.draft.<userId>.` 开头的键），与发件箱、`lt:<userId>:*` 本地库一起清；会话过期（401）不删，重新登录后接着写（WEB-12，共用电脑）。
- **会话快照**（`stores/session.ts`，WP0.5-gate）：`me`、`publicSettings`、`users` 在会话 store 里，不是 Query 键，另存一份快照，会话门因此不必等 `/api/auth/me` 一个往返。
  - 存储：同一个库 `labtex` / `kv`，键 `lt:<userId>:session`，值 `{ format, userId, savedAt, me, settings, epoch, users }`。会话服务里的 `startSessionPersistence()` 在服务端确认会话后立即写一次，之后的变化（在线状态、`settings.updated`、改个人资料）最多每 5 s 写一次，`pagehide` 和页面隐藏时立即写；未确认时不写。超过 7 天、格式不对、userId 不符的快照丢弃。
  - 读：`main.tsx` 与 `restoreQueryCache()` 并行调 `restoreSessionSnapshot()`，同一个 150 ms 预算、同一个 `lt.lastUser`。有快照时 store 直接是 `status: 'authenticated', verified: false`（别人的在线状态一律先显示离线），会话门立即渲染页面、启动 SSE，同时 `GET /api/auth/me` 在后台校验：200 → 用新值替换，`verified: true`；401 → 照常 `clearSession()` 去登录页；网络错误 → 继续显示快照（离线横幅、连接指示照常按网络状态显示），下一条 SSE `hello` 再校验一次。快照晚于预算到达时，只要服务端还没答复就照样用上。
  - 换了账号（cookie 属于另一个用户）：删掉上一个用户的两份快照，会话服务按 userId 重新挂载（SSE、两种持久化都换成新用户）。
  - 清除：401 和登出与 Query 快照一起删。
  - **`verified` 的约定**：会话门里的页面不用管它（快照不对时 401 处理器会把人送回登录页）；会话门之外按"是否已登录"分支的页面（WP1 的登录页、邀请页）把 `verified === false` 当作还不知道，等 `loadSession()` 的结果再决定跳转。

**几个 feature 共用的浏览器存储名**（`app/browser-keys.ts`，集成时收拢，D5）：`lastFileKey(projectId)` = `lt.lastFile.<id>`（编辑器写、工作区读，§8.13）、`draftKeyPrefix(userId)` = `lt.draft.<userId>.`（频道草稿，登出时删）、`SPELLING_CHANNEL = 'lt-spelling'` 与 `SpellingMessage = { type: 'learned'; word }`（个人词典对话框加词后在这个 BroadcastChannel 上广播，所有标签页里的拼写客户端去掉对应的波浪线，§8.5）。这些值已经落在用户的浏览器里、被别的标签页读，`browser-keys.test.ts` 把它们钉住，改名要连旧数据一起迁。

**网络变化**（`app/net.ts`，WP0.5）：`onNetworkChange(cb)` 报四种事件——`'online'`、`'offline'`（window）、`'connection-change'`（`navigator.connection` 的 change，只有 Chromium 有）、`'resume'`（`pageshow` 且 persisted、Page Lifecycle 的 `resume`、隐藏 ≥ 30 s 后变回可见；同一次返回 1 s 内只报一次）。SSE（§5.6）和 CollabSession（§5.5）各自决定怎么处理。

### 8.4 跨 feature 契约（`web/src/app/contracts.ts`、`app/registry.ts`、`app/anchors.ts`，WP0）

`app/contracts.ts` 里 §8.4 那一段的原文（注册表各函数的参数类型也定义在这里，feature 可以先声明再注册）：

```ts
export interface EditorBus {
  openFile(fileId: number, target?: { line?: number; column?: number; anchor?: { from: string; to: string }; flash?: boolean }): void;
  getCursor(): { fileId: number; line: number; column: number } | null;
  // Called after the frame that shows the change, at most once per frame, and only when the fileId, line, column or
  // section (compared by content) changed; getCursor() / getSelection() stay synchronous.
  onCursor(cb: (c: { fileId: number; line: number; column: number; section: OutlineItem | null }) => void): () => void;
  getView(fileId: number): EditorView | null;
  getSelection(): { fileId: number; from: number; to: number; text: string } | null;
  requestCompile(mode?: CompileMode): void;                // WP9 注册实现：先 collab.waitForSynced(1000)，再 POST compile；默认 'chain'
  showInPdf(fileId: number, line: number, column: number): void;   // WP9 注册实现（正向 SyncTeX）
  // 编辑器正显示 fileId 时：line 所在的大纲节（按主文件的 \input/\include 树连续编号，同大纲）；不在屏幕上或大纲未就绪时 null
  sectionAt(fileId: number, line: number): OutlineItem | null;
}
export interface OutlineItem { title: string; number: string | null /* numberSections 算出的 '3.2' */; level: number; line: number; from: number;
  includePath: string | null /* \\input / \\include 行：解析出的项目路径，用来挂"正在那个文件里的人" */ }
export interface EditorExtContext { projectId: number; fileId: number; file: FileHandle; role: ProjectRole; bus: EditorBus; collab: CollabSession }

// Registry entry shapes (the functions live in app/registry.ts; the parameter types are spelled out here
// so features can declare their items before registering them).

export type EditorExtensionFactory = (ctx: EditorExtContext) => Extension;

export interface EditorMenuItem {
  id: string;
  label: string;
  when(ctx: { hasSelection: boolean; role: ProjectRole }): boolean;
  run(ctx: EditorExtContext & { view: EditorView; from: number; to: number }): void;
}

export type ToolbarSlot = 'left' | 'right' | 'pdf-toolbar-left';
export type ToolbarItemComponent = ComponentType<{ projectId: number }>;

/** 顶栏菜单栏（DESIGN §2.4）：WP3 渲染，各 feature 往里加项。group 相同的项挨在一起，组间画分隔线 */
export type MenubarMenu = 'file' | 'edit' | 'insert' | 'view' | 'format';
export interface MenubarItem {
  id: string;
  label: string;
  group: number;
  shortcut?: string;
  when?(ctx: { role: ProjectRole; hasSelection: boolean }): boolean;
  run(ctx: EditorExtContext): void;
}

/** The EditorBus methods another feature implements (WP9) and the bus (WP7) looks up in the registry. */
export type BusImplKey = 'requestCompile' | 'showInPdf';
```

签名（`app/registry.ts`、`app/anchors.ts`；实现与测试在文件里，不逐字比对）：

```ts
// 注册表：WP2、WP8、WP9 往编辑器里加东西，不需要改 WP7 的文件
registerEditorExtension(id: string, factory: EditorExtensionFactory): void
registerEditorMenuItem(item: EditorMenuItem): void
registerToolbarItem(slot: ToolbarSlot, id: string, C: ToolbarItemComponent): void
registerMenubarItem(menu: MenubarMenu, item: MenubarItem): void
registerBusImpl<K extends BusImplKey>(k: K, fn: EditorBus[K]): void

// 锚点工具（WP2 的"发到频道"和 WP8 的批注共用）—— app/anchors.ts
makeAnchor(f: FileHandle, from: number, to: number, meta: { pathHint: string; section: SectionRef | null }): AnchorInput
   // from 用 assoc 0，to 用 assoc -1；同时记下 lineHint/lineEnd 和 quotedText（≤ 4000 字符）；空选区或越界抛 RangeError
resolveAnchor(f: FileHandle, a: { from: string; to: string; quotedText?: string }): { from: number; to: number; detached: boolean } | null
   // detached = 两端解析后 from ≥ to（原文删光了）或解析失败。带上 quotedText（任何 TextAnchor 都有）时，
   // 收拢点紧挨着一字不差的原文就重新挂上（shared/anchors.ts 的 reattachCollapsedQuote，§8.7）
```

**撤销删除与锚点**：Yjs 的 `followUndoneDeletions` 靠 `item.redone`，这个链接只存在于执行撤销的那个 Y.Doc 里，不进任何 update，也不进存储的状态；其他协作者、服务端的 Hocuspocus 文档、从 `ystate` 重新加载的文档在撤销之后**仍然**把锚点解析为收拢。所以统一靠 `reattachCollapsedQuote(text, at, quotedText)`：锚点收拢在 `at`，且 `at` 之后（或之前）紧挨着一字不差的 `quotedText` 时，返回那段范围（截断过的 quote 和空 quote 不参与）。代价：在收拢点原样敲回同样的文字也会重新挂上，和撤销无法区分。

**撤销删除与锚点（二）**：先有人在引文**里面**打过字、再整段删掉、再撤销时，撤销重新插入的是分两次插入的两段的副本，其余副本上两端会解析到不同的错误位置（例如引文 "quick brown fox" 现在是 "quick very brown fox"，却解析成 "very brown fox jumps …"）——不收拢，上面的规则不会运行。第二条规则 `repairDamagedQuote(text, from, to, quotedText)`（`@labtex/shared`）：范围里已经不按顺序含有引文的全部字符时，取附近最短的、按顺序包含它们的窗口（引文 ≥ 8 个字符且没截断；窗口与原范围重叠、在引文长度以内、不超过引文的两倍；原范围超过引文四倍长的不管）。web 的 `resolveAnchor` 对没收拢的范围套用它，服务端 §8.7 判定时套用并把修好的锚点写回。

每个 feature 的 `index.ts` 导出名固定，WP0 先放桩。props 类型和每个 feature 的导出集合（`AuthModule` … `HistoryModule`）都写在 `app/contracts.ts` 里，`router.tsx` 的动态 import 用这些接口标注，改名或改签名直接让 `tsc` 报错：

| feature | 导出 |
|---|---|
| `auth` | `LoginPage`, `InvitePage({token})`, `SettingsPage`, `AdminPage({section})`（`section ∈ ADMIN_SECTIONS` = `settings \| users \| invites \| compile \| net \| audit`，§8.1；缺省 settings，其余 404）, `InviteDialog({kind: 'site' \| 'channel', targetId: number \| null, onClose})`（频道邀请由 WP2 的右栏打开，站点邀请由管理页打开、没有 target，DESIGN §2.8 的骨架）, `InviteLinkSection({kind: 'project', targetId})`（WP3 的共享对话框嵌入它） |
| `channels` | `HomePage`, `ChannelLayout({channelId: number \| null, children})`（首页 `/` 时 channelId 为 null；在 `/` 与 `/c/…` 之间保持挂载，左栏状态不丢）, `ChannelSidebar({channelId: number \| null})`, `TopicPage({channelId, slug: string \| null, topicId: number \| null, messageId: number \| null})`（`topicId = null` 即"全部消息"时间线；slug 过期时 WP2 用 `replaceState` 改写）, `ProjectChatPanel({projectId, topicId, variant: 'column' \| 'popout'})`, `AnchorQuoteCard({anchor: TextAnchor \| null, state: AnchorState \| null, variant: 'bubble' \| 'bubble-out' \| 'compact' \| 'composer' \| 'comment'})`（`anchor = null` 是加载骨架；variant 对应 DESIGN §4.7 的各个出现位置；WP8 的游离卡片原文块也用它）, `QuickSwitcher`（无 props；⌘K 快速切换，DESIGN §4.15：`router.tsx` 在会话门里、路由旁边懒加载挂一次，自己的 Suspense，出错只去掉这个浮层；它自己读路由和查询缓存、管快捷键和 Dialog，关着时什么都不渲染；工作区里"文件"分组取当前项目的 `ProjectDetail.files`）, `registerChannelsIntegrations()`（注册"发到频道…"菜单项、页边"来自频道"标记） |
| `projects` | `ProjectListPage`, `ProjectPage({projectId})`, `FileTreePanel({projectId})`, `ProjectSearchPanel({projectId})`, `createCollabSession(projectId): CollabSession`, `NewProjectDialog({defaultChannelId: number \| null, onClose})`（WP2 频道右栏的 [+ 新建论文] 用）, `ProjectSettingsDialog({projectId, onClose})`（WP9 编译菜单页脚用）, `ShareDialog({projectId, onClose})`（WP2 论文上下文的 [共享] 用） |
| `editor` | `EditorPane({projectId})`, `OutlinePanel({projectId})`, `createEditorBus(): EditorBus` |
| `comments` | `ReviewPanel({projectId})`, `registerCommentsIntegrations()` |
| `pdf` | `PdfPane({projectId})`, `CompileButton({projectId})`, `AdminCompilePanel`, `registerPdfIntegrations(): Promise<void>`（编辑器扩展注册好才 resolve；路由等它完成再挂工作区） |
| `history` | `HistoryPage({projectId, sha: string \| null})`（`/p/:projectId/history/:sha?`，sha 已按 `GIT_SHA_RE` 校验） |

`ProjectPage`（WP3）负责布局、创建 `CollabSession` 和 `EditorBus`，把它们放进 context；各面板都从 context 里取，不互相 import。

`app/feature-exports.test.ts` 按上表逐个 feature 检查导出名（不多不少）、组件是组件、函数是函数，`modules: [AuthModule, …]` 在编译期对上接口，三个 `register…Integrations()` 可以并列调用、重复调用不重复注册，`registerPdfIntegrations()` 返回 promise（集成时取代了 WP0 的桩测试，D7）。

### 8.5 编辑器（WP7）

- **扩展栈**：`lineNumbers`、`highlightActiveLine`、`drawSelection`、`bracketMatching`、`closeBrackets`（LaTeX 配置从 Overleaf `close-bracket-config.ts` 移植）、`search`（CM 自带面板）、`autocompletion`、`indentOnInput`、`EditorView.lineWrapping`。
  - 补全：命令和环境的静态表从 Overleaf `completions/` 移植；`\ref` 和 `\cite` 的键先只从已打开的文档里收集，全项目索引放到第二阶段。
  - `newGroupDelay` 设 250 ms（Overleaf 的值）。
- **语言**：`lang-latex` 用 Overleaf `features/source-editor/lezer-latex/` 里的 `latex.grammar` 和 `tokens.mjs`（**AGPL-3.0**）。`npm run grammar` 生成 `latex.mjs` 和 `latex.terms.mjs`，生成物提交进仓库。`lang-bibtex` 同理。
- **协同**：`yCollab(handle.text, null, { undoManager: new Y.UndoManager(handle.text) })`；undo 只作用于 `content`。远端光标由 `presence/remote-cursors.ts` 读写 file awareness（§5.3 第 1 层）。
- **`openFile(fileId, target)` 的落点**（`session.ts`，契约的 `target` 里没有"滚到哪儿"，由 WP7 统一定）：带 `anchor` 的（引用、批注）放在视口上方 1/3 处；带 `line` 且 `flash: true` 的放在编辑器顶部往下 72 px（`JUMP_LINE_TOP_PX`：SyncTeX、日志条目、搜索结果、`?file=&line=` 深链）；不带 `flash` 的行（大纲、跳到某人的位置）居中。数值见 DESIGN §2.4、§4.7。
- **只读**：`handle.readOnly` 为真时加 `EditorState.readOnly.of(true)`，但 commenter 仍然可以选中文字，用来发批注或发到频道。角色变化会触发 collab 重连，重连后重新计算。
- **outline**：移植 Overleaf `utils/tree-operations/outline.ts` 和 `languages/latex/document-outline.ts`（AGPL-3.0），做成 StateField；节编号用 `shared/sections.ts` 的 `numberSections`，和历史快照的"改动的节"同一套算法。**按主文件的 `\input` / `\include` / `\subfile` 树连续编号；主文件够不到的文件不编号**（final review 2026-10-19，`numberInDocument`）：从主文件起按顺序走每个 include，计数器和 `\appendix` 跨文件延续，正在编辑的文件用实时大纲，其余文件用文本（打开着的 handle，否则 `GET /api/files/:id/raw`，缓存 30 s），还在路上的文件读到之前这一页暂不编号；没有主文件时按本文件自己编号。include 的参数相对主文件目录解析（`resolveIncludePath`）。大纲、`presence.section`、光标报告、跟随横幅、频道的引用（`EditorBus.sectionAt`）、服务端的批注汇总行（`comments/digest.ts sectionOfFile`，`sectionsInDocument`）和历史快照的"改动的节"都是这套编号。`\appendix` 的位置用同一文件的 `findAppendix(text)`（与 `extractSections` 是同一次扫描：有 `\begin{document}` 就从它开始，跳过注释、转义、verbatim 类环境和节标题的参数），`outline/appendix.ts` 只管增量：改动可能有影响时（改动的行含 `\ % { } [ ]` 之一或是空行，并且在已找到的 `\appendix` 之前）才重新扫，全文没有 `\appendix` 这串字时不扫。`outline.test.ts` 用语料和随机编辑对比 `extractSections` + `numberSections`。光标移动时用二分查找定位所在节，写进 `presence.section`（带 `number`）。大纲旁的在场头像按 §5.3 第 3 条匹配（先比 fileId）。
- **三层 presence、跟随、最近插入淡色底**：数据规则见 §5.3，样式见 DESIGN §2.4"远程光标"和 §3.4。远端光标由 `presence/remote-cursors.ts` 自己画在 CodeMirror 的两个 layer 里，类名沿用 y-codemirror.next 的（`.cm-ySelection`、`.cm-ySelectionCaret`、`.cm-ySelectionCaretDot`、`.cm-ySelectionInfo`，§0.5 第 7 条）：2 px 竖线、顶端 6×6 小旗、名签 11/16 600、对方动过后显示 3 s、被我跟随的人名签常驻、同文件同色号时后来者画虚线。颜色按 `colorIndex` 取 `--u: var(--lt-user-N)`，亮暗主题自动跟随（e2e `editor/collab.spec.ts`）；awareness 里的 `color` / `colorLight` 仍按 §5.3 写给别的 y-codemirror 客户端，labtex 自己不读。WP7 第一天核对过 0.3.6：CSS 变量能直接写进 inline style，`userHex` 退路用不上（§8.11）。
- **光标汇报**（`EditorBus.onCursor`、presence 的 `section` / `cursor`、file awareness 的 `cursor`）：都在显示这次改动的那一帧画出之后统一跑一次（`features/editor/frame.ts` 的 `afterFrameTask`：rAF 里再发一个 0 ms 定时器，后台标签页另有 100 ms 上限），每帧最多一次，只有 fileId、行、列或所在节（按内容比较，不比 `from`）变了才回调；别人的改动没碰到我的选区时不重算、不重发。所以监听者（文件树、讨论栏、SyncTeX 胶囊、工具栏）的渲染不排在显示按键的那一帧之前（§11 WP7 的 32 ms 预算）。`getCursor()` / `getSelection()` 仍是同步的。读 file awareness 的 `cursor` 和 `Y.Array('recent')` 条目时先用 `RelPosJSONSchema` 校验（`features/editor/relpos.ts`），不合法就当没有：服务端不校验 file 文档的 awareness（§5.3、§5.4）。
- **拼写检查**：`nspell` 加 `dictionary-en`，放在 Web Worker 里。词典（`dictionary-en` 的 `.dic` 有 552 KB）**只在 Worker 里**加载（`new Worker(new URL('./spell.worker.ts', import.meta.url), { type: 'module' })`，Worker 里再 import 词典），绝不进编辑器 chunk；首次检查等词典到了再画波浪线（2026-10-14 追加）。只检查视口内的文本段：移植 Overleaf `getNormalTextSpansFromLine` 的思路，跳过命令、数学、注释和 `\cite`/`\ref` 的参数。300 ms 防抖；跳过 CJK 字符（只检查英文）；个人词典走 `/api/me/dictionary`；`/settings` 的词典对话框（WP1）加词成功后在 `SPELLING_CHANNEL` 上发 `{ type: 'learned', word }`（`app/browser-keys.ts`，§8.3），本标签页和其他标签页的拼写客户端立刻去掉这个词的波浪线；删词没有广播，编辑器下次加载词典时生效。界面（波浪下划线 `--lt-spell`、右键或菜单键 / Shift+F10 打开的建议菜单、"加入个人词典""忽略"）见 DESIGN §2.4"拼写检查"；不用 Mod+.，它和编译的 Ctrl+. 冲突。
- **快捷键**：唯一的表在 DESIGN §6.3（照搬 Overleaf，加 labtex 自己的）。WP7 注册编辑类快捷键；编译、SyncTeX 类由 WP9 注册；加批注由 WP8 注册。
- **字数统计**（菜单"文件 → 字数统计"）：纯前端，只统计当前文件，去掉命令、注释、数学环境后按英文单词 + 中文字符计数；不需要服务端。
- **默认外观**：字号 14 px（可选 12–20），行高 1.6（compact 1.33、wide 2），见 DESIGN §2.4、§3.7。字体用 `JetBrains Mono Variable`（OFL-1.1，代替 Overleaf 默认字体栈里的专有字体 Monaco）。语法色板见 DESIGN §3.6（亮色基于 `textmate`、暗色基于 `overleaf_dark`，已调到对比度 ≥ 4.5）。`EditorPrefs.editorTheme = 'light'` 时编辑器始终用亮色 token。

### 8.6 PDF 与编译 UI（WP9）

- 用 `pdfjs-dist/web/pdf_viewer.mjs` 的 `PDFViewer` + `EventBus` + `PDFLinkService`（Overleaf 的 `pdf-js-wrapper.ts` 也是这样接的）。加载参数照搬 Overleaf：`disableAutoFetch: true`、`disableStream: true`、`rangeChunkSize: 131072`、`enableXfa: false`（Overleaf 的 `isEvalSupported: false` 在 pdf.js 6.x 里已经没有这个开关，不传；2026-10-18 集成，contract-changes "WP9 · pdf.js 6.4.299 …"）。
- 遇到缺少 `ToUnicode` 的嵌入式中文字体时，PDF.js 通过 `cMapUrl` 按需读取同源的压缩 CMap。Vite 从 `pdfjs-dist/cmaps/` 提供这些文件，生产构建保留原文件名和许可证，按库版本放入 `/assets/pdfjs-<版本>/cmaps/`。这些映射表不进入首屏脚本或 Service Worker 预缓存。
- **一个共享的 pdf.js worker**（2026-10-14 追加，latency-verify.md G7）：启动时创建一次 `const pdfWorker = new PDFWorker({ port: new Worker(new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url), { type: 'module' }) })`，之后每次 `getDocument({ url, …, worker: pdfWorker })`。显式传入的 worker 不会被设成 `task._worker`，销毁旧文档（下面"新文档首帧之后才 destroy 旧文档"）不会连带销毁它。**不要**只设 `GlobalWorkerOptions.workerPort`：那样所有文档共用的 PDFWorker 会在旧文档 `destroy()` 时被销毁，紧接着来的新构建会抛 "PDFWorker.create - the worker is being destroyed"。
- **首屏 Range、之后后台补齐**（2026-10-14 追加，G4）：首屏仍走 Range（`disableAutoFetch: true`，只取可见页需要的块）；首屏渲染完后，在 `requestIdleCallback` 里调 `pdfDocument.getData()`，它触发 `requestAllChunks` 在后台把整个文件拉完，之后翻页不再等网络。**只在没有更新的构建要来时才拉**（final review 2026-10-19，`pdf/viewer/swapper.ts`）：编译作业排着或在跑、或者 `compile.state.autoAt` 已设、或者还有一次加载在进行时先等，每秒复查一次；更新的构建一到就取消，从不为已被取代的构建拉全文件（原来每次构建都在后台整份拉，连续编辑时把观看者的链路占满）。不要按文件大小改成整体拉取：窄带上 3 MB 走 10 Mbps 约 2.4 s，还会抢首屏块的带宽。
- **测下载速率**（2026-10-14 追加）：用 `performance.getEntriesByType('resource')` 里该 PDF 的 Range 请求（`transferSize`、`responseEnd − responseStart`，只取 ≥ 64 KiB 的响应）估算速率，按最近几次取中位数写 `useNet.getState().setDlKbps(kbps)`（kbit/s）；NetPing 把它带给服务端，管理页"网络"分节显示 p50（§5.5、#102）。
- **编译期间保留旧 PDF 和滚动位置**：
  - 收到 `compile.build`、且它比当前显示的新时，在后台加载新文档；
  - 加载完后记下 `{ pageNumber, 页内顶部偏移比例, currentScaleValue }`，`viewer.setDocument(newDoc)`；
  - 在 `pagesinit` 里恢复缩放，并用 `scrollPageIntoView({ pageNumber, destArray: [null, { name: 'XYZ' }, left, top, null] })` 恢复位置；
  - 替换期间锁住容器高度，防止塌陷；旧文档在新文档首帧渲染完成之后才 `destroy()`。
  - 换上去的那一下（`viewer/transition.ts swapWithTransition`）：浏览器有元素级 View Transition（`Element.startViewTransition`）时做 250 ms 交叉淡入；不用文档级的 `document.startViewTransition`，它在过渡期间冻结整页输入。没有元素级的、标签页隐藏、减少动效，以及**本地用户最近 2 s 内编辑过**时直接换：过渡要给窗格拍快照、播 250 ms，期间的按键都要等它（集成者决定 D8）。"编辑过"来自 `app/local-edits.ts`：编辑器对每个不是经 Yjs 来的文档改动调 `noteLocalEdit()`，这里用 `editedWithin(2000)`；presence 的 `lastInputAt` 不合用（它也算光标移动和滚动，最多 15 s 写一次）。
- **状态文字与徽标**（外观和文案见 DESIGN §2.6、§4.12、§4.14；这里定数据来源）：
  - `排队中（第 N 位）`、`编译中 3.2s`、触发人：来自 `compile.job`（`requestedBy`、`then`）；
  - `预览（单遍）`：当前显示的是 fast 构建；`完整编译中…`：chain 的第二步或 background full 在跑；
  - `有改动未编译` / `已过期` / `2.5s 后自动编译`：只看 `compile.state`（`dirty`、`autoAt`，§6.5），前端不自己推断；
  - 错误和警告数、页数、谁触发的、超时时长：来自 `BuildView`（`errors`、`warnings`、`pageCount`、`requestedBy`、`timeoutMs`）；
  - `worker 不在线`：`worker.status` 事件，红色提示，手动编译按钮禁用。
- **编译菜单**（唯一一份，DESIGN §2.6 画的就是这份）：
  1. 自动编译：`本论文开启自动编译`（项目级 `auto_compile`；editor 及以上可改，其他人看到只读状态）；`我不触发自动编译`（个人 `EditorPrefs.autoCompileTrigger = false`，即不上报 `pdfOpen`）。
  2. 编译范围：`全文`；`快速预览范围…`（打开 `\include` 勾选列表，写 `includeOnly`；需要 `settings.compile`）。full 永远编全文。
  3. `单遍预览`（`mode: 'fast'`，Shift+Mod+Enter）、`强制重新编译`（`force: true`）、`停止编译`、`清除缓存后重新编译`。
  4. 页脚：引擎 · 主文件 · `论文设置…`。
  - 不做：草稿档、"在第一个错误处停止"、前端语法检查（§0.4）。
- **includeOnly 提示条**：项目 `includeOnly` 非空时，PDF 工具栏下方对**所有人**显示一条 28 高的提示条"快速预览只含 ch2、ch3 · 张三设置 · [编全文]"（设置人来自 `includeOnlyBy`，实时更新靠 `project.settings` 事件）；[编全文] = 手动 `mode: 'full'`。
- **快捷键**（通过 `registerEditorExtension` 注册 keymap；完整表见 DESIGN §6.3）：`Mod-Enter`、`Mod-s`、`Ctrl-.` → 手动编译（chain）；`Shift-Mod-Enter` → 单遍预览。正向 SyncTeX 不设默认快捷键（`Mod-Alt-ArrowRight` 在 macOS Chrome 上是"下一个标签页"），只用分隔条上的胶囊按钮。这些扩展在编辑器第一次构建之前就注册好：`registerPdfIntegrations()` 当场加载 state / view、用真正的工厂注册 `pdf.compile-keymap` 和 `pdf.compile-lint`，返回的 `Promise<void>` 在注册完成时 resolve、从不 reject；路由的 `loadIntegrations()` 等它之后才挂工作区（§8.4）。先注册占位工厂、加载完再换的做法有约 120 ms 的空档，Mod-Enter 会落到 `insertBlankLine`、往共享论文里插空行（e2e "Mod-Enter compiles from the editor's first frame"）。
- **手动编译流程**：按钮状态 `idle → waiting-sync（最长 1 s，CollabSession.waitForSynced）→ queued → running(fast) → running(full) → idle`。chain 的 fast 结果一到就替换显示，不等 full。
- **日志面板**：只在 `errors + warnings > 0` 或面板打开时才取日志；列表用 `log.json?view=summary`（没有 `raw`），展开某一条时再取 `log.json?entry=<i>`（§6.13，2026-10-14 追加）。按 error / warning / typesetting 分组，样式见 DESIGN §2.6、§4.13。点条目调用 `bus.openFile(fileId, { line, flash: true })`。另外通过 `registerEditorExtension` 把错误标到行上：用 `@codemirror/view` 的 gutter 标记、行装饰和 tooltip 画，不用 `@codemirror/lint`；扩展用到的 CodeMirror 由 `registerPdfIntegrations()` 动态加载（只有 state、view，与编辑器同一份），PDF chunk 里没有 `@codemirror/*`（2026-10-18 集成者决定 D1）。连带错误由服务端去掉（WP4），不显示。有 `ruleId` 时显示**中文**提示（WP9 把 Overleaf 规则的英文提示译成中文，指向 Overleaf 文档站的链接删掉；除 Overleaf 的 34 条提示外，labtex 为字体缺字提供中文排版建议，见 DESIGN §4.13）。下载列表只列 `build.artifacts` 里有的文件（`output.pdf`、`.log`、`.synctex.gz`、`.blg`、`.aux`、`.bbl`）。
- **SyncTeX**：PDF 上双击 → 反向查询 → `bus.openFile`（带 `flash`，目标行落在编辑器顶部往下 72 px，与日志、搜索结果的行跳转相同，DESIGN §2.4）。分隔条 PDF 一侧的胶囊按钮（整个在 PDF 窗格里，不压编辑器和批注细条；只在位置真的变了时更新状态，光标移动不让它重渲染） → 正向查询 → 在 PDF 上画高亮框（用 `viewport.convertToViewportPoint` 换算矩形的两个角；pdf.js 6.x 没有 `convertToViewportRectangle`），样式和时长见 DESIGN §2.4。胶囊只在当前构建 `artifacts` 含 `output.synctex.gz` 时显示（三种引擎都会产出，§0.5 第 5 条）。
- **pdfOpen 上报**：`PdfPane` 挂载并可见（`IntersectionObserver` 加 `document.visibilityState`），并且 `EditorPrefs.autoCompileTrigger` 为真时，设 `collab.presence.setLocal({ pdfOpen: true })`；卸载、隐藏或关掉个人开关时设为 `false`。服务端据此判断"至少一人开着 PDF 才自动编"。

### 8.7 批注（WP8）

界面规格（面板位置、卡片、浮层、游离卡片、已解决列表）见 DESIGN §2.5、§4.10；这里定行为和数据。

- 选中文字后弹出浮动按钮"批注"（commenter 及以上可见），点击后先 `collab.waitForSynced(1000)`，再 `makeAnchor()` → `POST /api/projects/:id/threads`。服务端建线程前调 `history.ensureSnapshot`，结果写进 `snapshot_sha`（游离卡片的 [查看快照]）。
- 编辑器里用 `Decoration.mark` 高亮锚定区间。批注面板由 `registerEditorExtension` 用 portal 挂进 `scrollDOM`（§8.2），卡片按锚点所在行的 `view.lineBlockAt(pos).top` 对齐，重叠时依次下推（移植 Overleaf `utils/position-items.ts` 的算法，间距等数值见 DESIGN §2.5）。
- 游离批注：服务端设了 `detachedAt`，或者本地 `resolveAnchor` 返回 detached 的，集中放在面板顶部的"游离批注"分组；editor 可以选中新的文字重新锚定（`PATCH thread.anchor`，需要 `comment.moderate`）。已解决的批注默认隐藏。
- 卡片上的动作：回复、解决或重开、"发到频道讨论"（`POST …/promote` → 论文话题里出现一条普通的 `quote` 消息，带"批注线程 · N 条回复"胶囊，§3.4）、删除。线程有新回复、被解决或重开时，WP8 调 `channels.publishMessageUpdated(promoted_message_id)` 刷新那条消息的胶囊（首条批注被编辑时由 WP2 刷新"来自批注"摘录，§3.4）。
- 频道里的引用消息"转为批注"：`POST /api/messages/:id/to-comment`。服务端**移动**这条消息，并在原话题里留一条 `moved_to_comment` 系统消息。
- **批注汇总**：每建一个线程、每解决一个线程，WP8 用 `channels.upsertSystem` 写 `comments_digest`（§4.7），同一个人 5 分钟内合并成一行，论文话题里显示"张三 添加了 3 条批注 · §3.2 [查看]"。不计未读。
- **批注里的 @**：`POST /api/threads/:id/messages` 解析 @；对该项目有 `comment.read` 的人收到 `mention` 事件（`container = {kind:'thread', …}`），其余写进响应的 `ignoredMentions`，前端提示"李四 看不到这篇论文，没有通知他"。
- **服务端锚点判定**（`server/src/comments/detach.ts`，订阅 `docs.onDocStored`，每次 store 对这个文件做一遍，**双向**）：
  1. 该文件所有**未解决**的线程（包括已游离的）：用 `Y.createAbsolutePositionFromRelativePosition` 解析。`from ≥ to` 时先用 `reattachCollapsedQuote`（`@labtex/shared`，§8.4）判定：收拢点紧挨着一字不差的 `quotedText` 就在那里重建 RelativePosition（from 的 assoc 为 0，to 的为 −1），写回 `anchor_from/anchor_to`、清 `detached_at`——撤销删除在服务端文档上看到的就是这个样子（`followUndoneDeletions` 只在执行撤销的那一端成立）。`from < to` 时先用 `repairDamagedQuote`（§8.4 撤销删除与锚点（二））：范围被撤销弄错位时在修好的范围重建并写回（`how: 'repaired'`）。不命中、或解析失败 → 设 `detached_at`；能解析且 `from < to` 而原来是游离的 → 清 `detached_at`。状态变了就发 `thread.upsert`。
  2. 仍然游离、且 `quotedText` 长度 ≥ 8 的线程：在全文里找 `quotedText`，**恰好出现一次**时，在那里重建 RelativePosition（from 的 assoc 为 0，to 的为 −1），写回 `anchor_from/anchor_to`，清 `detached_at`，发 `thread.upsert`。这就是 DESIGN §2.5 的"剪切后原样粘贴回来就重新挂上"；由服务端做，commenter 不需要 `comment.moderate`。在游离点**原样**敲回同样的文字会挂回去（与撤销无法区分，第 1 步），敲别的文字不会。
  3. 该文件的 `kind='quote'` 消息（`MessageRepo.listQuotes(projectId, fileId)`，走表达式索引）：解析失败或 `from ≥ to` → `detached`；`text.slice(from, to) !== quotedText` → `modified`；否则 `ok`。和 `messages.anchor_state` 不同时 `MessageRepo.update(id, {anchorState})`，再 `channels.publishMessageUpdated(id)`（按读者裁剪后发 `message.updated`）。频道页不连 Hocuspocus，只渲染这个字段，不自己算。
  - 文件被删时（`file_id` 变成 NULL），线程标为游离；锚点指向它的 quote 消息标为 `detached`。
- **页边"来自频道"标记**（DESIGN §2.4）：WP2 通过 `registerEditorExtension` 注册，数据来自 `GET /api/projects/:id/quotes?fileId`（#98）加 `message.created/updated` 增量；在批注面板收起后的 24 px 细条里画对话气泡图标，点击跳到 `/c/:channelId/t/:topicId/m/:messageId`。

### 8.8 频道（WP2）

外观（左栏三种状态、LIVE 条目、话题条目、气泡、紧凑行、锚点卡、系统 chip 和生命周期卡片、输入框、右栏）一律见 DESIGN §2.2–2.3、§4.1–4.9。这里只定行为和数据规则。

- **首页最近会话表**：`GET /api/topics/recent`（#94），按 `last_message_at` 降序；"我参与的"用 `participated`，"只看论文"用 `kind = 'paper'`，论文列的在编辑人数和编译状态来自 `presence.project` 和 `Topic.compileStatus`。
- **"正在编辑"区**（Twitch LIVE 列表）：数据来自 `GET /api/live` 加 `presence.project` 事件；只收存在 `mode = 'editing'` 用户的论文，按编辑人数降序、再按最近 `lastInputAt` 排；`users = null`（无权看详情）的条目只显示人数。点人名进编辑页并跟随（`/p/:id?follow=<userId>`）。
- **频道列表**：按 `channels.position`（频道管理员设置的全局顺序）、再按 `lastMessageAt` 排；第二行用 `Channel.recentTopics`。文件夹 tab 只有内置的"全部 / 未读 / @我"三个（"@我"只算话题里的 @，批注里的 @ 走通知和批注面板角标）。
- **加入公开频道**：显式点 [加入频道]，弹确认框"加入后你将获得本频道 N 篇论文的 <角色> 权限"（N 和角色由前端从 `GET /api/channels/:id/projects` 里 `channel_role ≠ 'none'` 的项目算出）；guest 看不到这个按钮。
- **话题列表**：顺序 = 一般（固定第一）→ 置顶话题 → 其余（有人正在编辑的论文话题排在最前，然后按 `last_message_at` 降序）→ "已解决""已关闭"两个折叠分组。论文话题第二行优先显示"谁在改哪一节"（`presence.project`），其次是"正在输入"（`typing` 事件），再次是最后一条消息。
- **时间线**：
  - "全部消息"视图走 #89，每当相邻两条消息的 `container.topicId` 不同就插一条话题分段头；单个话题视图走 #37。
  - 分组：同一作者、600 s 内、不跨天、不跨未读分隔线、不跨话题的连续消息合并（telegram.md §4.2）；系统 chip、生命周期卡片、从批注提升来的消息各自另起一组。
  - 滚动到顶部时（IntersectionObserver）加载更早的 `MESSAGE_PAGE_SIZE = 50` 条；DOM 中最多保留 `MESSAGE_DOM_LIMIT = 400` 条（`shared/constants.ts`），时间线和讨论栏共用这两个常量。
  - 贴底状态机、跳转高亮、回到底部按钮：DESIGN §2.3、§4.6.5。
  - Markdown 用 `markdown-it`（`html: false`、`linkify: true`、`breaks: true`），加一个约 40 行的 `$…$` / `$$…$$` KaTeX 规则。KaTeX 选项固定为 `{ trust: false, strict: 'ignore', maxSize: 20, maxExpand: 500, throwOnError: false }`（禁止 `\href{javascript:…}` 之类，防止巨型 rule 和宏展开拖死页面）。KaTeX（JS 和 CSS、字体）**按需加载**（2026-10-14 追加）：消息正文含 `$` 时才 `import('katex')`，加载完成前先显示原文，到了再原位替换，不进频道页的入口和常驻 chunk。`@username` 补全。
  - arXiv 编号、DOI 只在客户端识别成纯文本胶囊，不抓取外网（链接预览 v2）。
- **引用卡片**（`AnchorQuoteCard`，WP2，也导出给 WP8）：点击 → `/p/:projectId?quote=<messageId>`。状态只看服务端给的 `anchorState`（§8.7）和 `anchor.redacted`：`ok` / `modified`（可按 `anchor.sha` 打开当时的版本）/ `detached` / 无权限（`redacted`）。
- **从批注提升来的消息**：普通 quote 消息，多一个"批注线程 · N 条回复"胶囊（`promotedThread`），点胶囊跳 `/p/:projectId?thread=<promotedThreadId>`。在频道里回复它是普通的话题回复（§3.4）。
- **系统消息**：`SystemEvent` 各类型对应的 chip 或卡片见 DESIGN §4.8；认不出的类型显示通用 chip"一条无法显示的事件"。
- **置顶消息**：`PUT /api/topics/:id/pin`（#91），`topic.upsert` 带回 `pinnedMessageId`，频道头下面显示置顶条。
- **正在输入**：输入框有内容变化时最多每 3 s 调一次 `POST /api/topics/:id/typing`（#92）；收到 `typing` 事件后显示 5 s。
- **"发到频道"**：通过 `registerEditorMenuItem` 加一个"发到频道…"菜单项和浮层按钮（DESIGN §2.5）：打开讨论栏，输入框里预填锚点条，话题默认是论文话题。发送前先 `collab.waitForSynced(1000)`；服务端写消息前调 `history.ensureSnapshot` 填 `anchor.sha`。
- **附件**：拖放或粘贴 → `POST /api/attachments` → 发送时带上 `attachmentIds`。弱上行（会场、手机热点）下的做法（2026-10-14 追加，latency-verify.md G12）：
  - **客户端压缩截图**：粘贴或拖入的图片大于 1 MB 或长边大于 2560 px 时，先在客户端缩到长边 2560、编码成 WebP（quality 0.85）；`canvas.toBlob('image/webp')` 实际给出的不是 WebP 时（Safari 可能回落成 PNG）改用 JPEG 0.85。附件条上有"原图"开关，勾上就发原文件。GIF、SVG、PDF 和非图片文件不处理。
  - **乐观预览**：选好就用 blob URL 显示缩略图和上传进度，失败时原地显示重试。
  - **IndexedDB 发件箱**：待发消息（正文、`clientNonce`、附件的 Blob）先写进 IndexedDB，发送失败按指数退避重试，刷新或重开页面后继续；重试一律用**同一个 `clientNonce`**，服务端按 nonce 去重（§3.3），不会重复发出。登出时清空发件箱（主动登出同时删掉本人的草稿，§8.3）。论文话题里附件的"加入论文"走 #99（`from-attachment`），拖到"加入论文 · figures/"落点直接走项目上传 #59。
- **右栏**：频道上下文的"论文"tab 走 #95，"成员"走 #30，"文件"走 #96；"链接"tab v2。邀请信息行只有一个 [生成邀请链接] 按钮（链接只在生成时显示一次）。

### 8.9 Vite

- 开发：`vite` 跑在 5173 端口，`server.proxy = { '/api': { target: 'http://127.0.0.1:3001' }, '/collab': { target: 'ws://127.0.0.1:3001', ws: true } }`。SSE 经过 Vite 代理时是否会被缓冲为 **UNVERIFIED**；如果会，开发时前端改为直连 3001，并在服务端给 dev origin 开 CORS（只在 `devOrigins` 非空时开）。
- 生产：`npm run build:web` = `vite build packages/web && node scripts/precompress.mjs packages/web/dist`，由 core 用 `@hono/node-server/serve-static` 托管（`http/static.ts`）。
  - **缓存策略**：`/assets/*`（带哈希）`public, max-age=31536000, immutable`；`index.html` 和 SPA 回退一律 `no-cache`；`/sw.js` `no-cache`。Caddy、CDN 都不得给 `/sw.js` 和 `index.html` 加长缓存。
  - **不对外的构建文件**：`*.map`（任何路径，包括 `/sw.js.map`）和 `/.vite/*`（manifest）一律 404，不回 SPA 页面（`static.ts`，集成者决定 D10）。它们留在 `dist/` 里：Service Worker 的构建插件和 `bundle-budget.ts` 在构建时从磁盘读，浏览器用不着它们，也不该拿到源码和 chunk 清单。所以构建用 `sourcemap: 'hidden'`（final review 2026-10-19）：照样写 `.map`，但 chunk 末尾不再带 `//# sourceMappingURL=` 注释（反正 404；PDF 一行省下约 0.35 KB br）。RUNBOOK 1.6 测带宽时从公开的 `/sw.js` 预缓存表里找 PDF 查看器的 chunk，不读 manifest。
  - **预压缩**（WP0.5，G10）：`scripts/precompress.mjs` 给 js/mjs/css/svg/json/html/wasm 写 `.br`（brotli 11）、`.zst`（zstd 19）、`.gz`（gzip 9），mtime 与源文件相同（各编码的 Last-Modified 一致）；不比源文件小的变体不写（并删掉旧的），小于 256 B 的文件和 source map 跳过，可重复运行。`static.ts` 的 `serveStatic` 打开 `precompressed: true`，按 br > zstd > gzip 选，带 `Content-Encoding` 和 `Vary: Accept-Encoding`（这些类型的未压缩响应也带 `Vary`），`Content-Type` 仍是原文件的。Caddy 的 `encode` 不会再压已有 `Content-Encoding` 的响应。实测（WP0.5 的私有构建）：9 个文件 771 KiB → br 171 KiB，0.9 s。
  - **两个入口**（WP0.5，G11）：`index.html` 和 `src/sw.ts`；后者固定输出为 `/sw.js`（不带哈希）。`build.manifest: true`；插件 `serviceWorkerBuild()` 在写完产物后读 `.vite/manifest.json`，用 `app/sw/routing.ts` 的 `precacheFromManifest` 算出预缓存表（`/`、入口、各路由 chunk、全部 CSS；**不含字体**和其他资源），版本号 = sha256(index.html + 预缓存表) 的前 16 位，以 `self.__LT_SW_BUILD__ = { version, precache }` 追加在 sw.js 末尾（source map 注释之前）。每次发版 sw.js 都会变，浏览器据此安装新版。`build:web` 先跑 vite 再跑 precompress，sw.js 的预压缩变体包含追加的版本信息。
  - **应用外壳 Service Worker**（`src/sw.ts`，手写，不用 workbox）：install 时把这一版预缓存进 `lt-shell-<version>` 并 `skipWaiting`（final review 2026-10-19，`app/sw/routing.ts fillPrecache`：内容哈希的 `/assets/*` 在旧版本的 `lt-shell-*` 缓存里已有就直接复制，其余照常取，只有 `/` 绕过 HTTP 缓存，所以发版只下载变了的 chunk、首次访问不把页面刚下过的 chunk 再下一遍；任何一个取失败整个安装失败，半满的缓存随之删除）；activate 时保留本版和上一版的缓存（`lt-meta` 记着版本顺序），删更早的，`clients.claim()`，有上一版时给所有页面发 `{ type: 'update-available', version }`。fetch：页面导航先回缓存的 `index.html`，网络副本**只用来比较**（不写回缓存），不同就 `registration.update()`，这样缓存里的 `index.html` 和它引用的 chunk 永远是同一版；`/assets/*` 先查缓存再走网络。**从不拦截** `/api/*`、`/collab`、`/healthz`、`/git`、`/sw.js`、其他源和非 GET 请求。只在生产构建、`isSecureContext`（HTTPS 或 localhost）时于 `load` 事件之后注册（`app/sw/client.ts`），之后每小时 `update()` 一次。
  - **新版提示与旧 chunk**：收到 `update-available` 弹常驻 Toast"新版本可用 · [刷新]"（DESIGN §4.16）。发版后旧页面懒加载的 chunk 可能已不在服务器和缓存里。在线时遇到 `vite:preloadError` 重新加载一次，一分钟内再出错就交给 ErrorBoundary（`sessionStorage['lt.preloadReloadAt']`）。浏览器报告离线时保留当前页面，由调用方处理失败，例如中文字体样式表加载失败时继续使用系统字体。
  - **字体**（G6）：`build.assetsInlineLimit` 对字体文件返回 false，任何字体都不以 base64 进 CSS；一个 PostCSS 小插件去掉 fontsource `@font-face` 里的 `.woff` 回退（构建目标都读 woff2）。入口 CSS 只有 Inter 和 JetBrains Mono；Noto Sans SC 在单独的 CSS 块里延迟加载（§1.4、DESIGN §3.7）。
  - **入口里的 zod**：`@labtex/shared` 声明了 `"sideEffects": false`，没用到的模块整个丢掉；但入口要用 `netq.ts` 的 `netQuality()`，而 `netq.ts` 顶层有 `z.object(…)` 调用，打包器不知道它们没有副作用。web 的 `vite.config.ts` 用 `treeshake.manualPureFunctions: ['z']` 让结果没被用到的 `z.*` 调用被丢掉（代价：将来裸调用的 `z.config(…)` 也会被丢，目前仓库里没有）。更干净的做法是 shared 给这些 schema 常量加 `/*#__PURE__*/`，之后删掉这一行。
  - **`main.tsx` 不用顶层 await**：入口模块带顶层 await 时，懒加载 chunk 不能再从入口 import，打包器会把 React 和共用 UI 另拆成一个 chunk，关键路径上多一个请求。顺序是 promise 链：主题 → `installPreloadRecovery` → `restoreQueryCache` → 渲染 → `loadDeferredFonts` → `registerServiceWorker`。
  - **体积**（WP0.5 实测，私有构建）：入口 CSS 27 290 B（gzip 5 917，br 5 203；原 386 272 B，其中 356 KB 是 Noto 的 `@font-face`）；入口 JS 327 285 B（gzip 104 623，br 90 541）；延迟加载的中文字体 CSS 186 241 B（br 19 409）；sw.js 2 495 B；dist 7.7 MB / 238 个文件（原 19.3 MB / 619 个）。CI 的体积预算见 §11 WP10。

### 8.10 e2e 选择器（`web/src/app/testids.ts`，WP0 落盘，各 WP 必须挂上）

```ts
export const T = {
  loginUser: 'login-username', loginPassword: 'login-password', loginSubmit: 'login-submit',
  inviteUsername: 'invite-username', inviteDisplayName: 'invite-display-name', invitePassword: 'invite-password', inviteAccept: 'invite-accept',
  channel: (id: number) => `channel-${id}`, topic: (id: number) => `topic-${id}`, topicNew: 'topic-new', topicAll: 'topic-all', channelJoin: 'channel-join',
  composer: 'composer', composerSend: 'composer-send', message: (id: number) => `msg-${id}`, quoteJump: 'msg-quote-jump',
  livePaper: (projectId: number) => `live-paper-${projectId}`,
  projectNew: 'project-new', projectName: 'project-name',
  fileItem: (path: string) => `file-${path}`, fileAvatar: (path: string, userId: number) => `file-avatar-${path}-${userId}`,
  editor: 'editor', outlineItem: (line: number) => `outline-${line}`, outlineAvatar: (line: number, userId: number) => `outline-avatar-${line}-${userId}`,
  presenceAvatar: (userId: number) => `presence-${userId}`, follow: (userId: number) => `follow-${userId}`, followBanner: 'follow-banner',
  sendToChannel: 'send-to-channel', addComment: 'add-comment',
  compile: 'compile', compileMenu: 'compile-menu', compileStatus: 'compile-status', includeOnlyBanner: 'include-only-banner',
  pdfViewer: 'pdf-viewer', logEntry: (i: number) => `log-${i}`, synctexForward: 'synctex-forward',
  reviewPanel: 'review-panel', thread: (id: number) => `thread-${id}`, threadReply: 'thread-reply', threadResolve: 'thread-resolve', threadsDetached: 'threads-detached',
  history: 'history', commit: (sha: string) => `commit-${sha.slice(0, 7)}`, saveVersion: 'save-version', restore: 'restore',
  offlineBanner: 'offline-banner', notifyPrompt: 'notify-prompt', chatPanel: 'chat-panel', promotedThreadPill: 'promoted-thread-pill',
} as const;
```

### 8.11 设计 token（`web/src/app/styles/tokens.css`，WP0 落盘）

**唯一来源是 DESIGN §3.11**：WP0 把那段 CSS **逐字**落盘为 `web/src/app/styles/tokens.css`，不改名、不改值（来源、对比度核验和主题机制见 DESIGN §3）。要点：变量统一 `--lt-` 前缀；两套主题用 `light-dark()` 写在同一行，`<html data-theme="light|dark">` 强制主题；非颜色的主题相关值（选区、淡色底、物件色混合比例）按"系统暗色 + `data-theme`"两个选择器各写一遍；`<html data-motion>` 控制减少动效；人和物件的颜色用作用域变量 `--u`、`--o`、`--o-top`（`data-ucolor`、`data-ocolor`）。

WP0 验收加两条：
- `tokens.css` 与 DESIGN §3.11 的代码块逐字一致（测试里从 `docs/DESIGN.md` 抽出代码块比对）；
- `grep -rhoE --include='*.css' --include='*.tsx' --include='*.ts' -e '--[a-zA-Z][a-zA-Z0-9-]*' packages/web/src` 的结果里，除 `--lt-*`、`--u`、`--o`、`--o-top` 外没有别的自定义属性（CodeMirror、pdf.js 自带的 CSS 变量在它们自己的样式表里，不在 `src/` 里）。注意 `--` 不能写在 `--include` 前面：`--` 之后的参数都被当成文件名，`--include` 就不生效了。`app/styles/tokens.test.ts` 按同样的规则自动检查。

**用户色**（`shared/colors.ts`，WP0）：每个用户一个 `color_index`（0–7，DESIGN §3.4）。同一个色号在编辑器光标、选区、名签、聊天名字、头像、大纲徽标里统一使用，"编辑器里看到的那个人"和"频道里说话的那个人"颜色一致（telegram.md §9.3 的约定）。色值只在 `tokens.css` 里（`--lt-user-0…7`，亮暗各一个，已逐个核对 AA），TS 里不写色值：

```ts
export const COLOR_COUNT = 8;

export const ColorIndexSchema: z.ZodType<ColorIndex> = z.literal([0, 1, 2, 3, 4, 5, 6, 7]);

export function isColorIndex(v: unknown): v is ColorIndex {
  return Number.isInteger(v) && (v as number) >= 0 && (v as number) < COLOR_COUNT;
}

/** 写进 awareness 的 user.color / colorLight（§5.3）：CSS 变量，跟随当前主题 */
export function awarenessColors(i: ColorIndex): { color: string; colorLight: string } {
  return { color: `var(--lt-user-${i})`,
           colorLight: `color-mix(in srgb, var(--lt-user-${i}) var(--lt-user-sel-alpha), transparent)` };
}
```

签名（实现在同一文件）：

```ts
/** 注册时的默认色号：使用人数最少的色号，平局取最小（counts[i] = 当前用这个色号的未禁用用户数）；缺的项按 0 算 */
pickColorIndex(counts: readonly number[]): ColorIndex
/** 按当前主题返回 DESIGN §3.4 表里的 hex；越界抛 RangeError（原是 y-codemirror.next 不接受 CSS 变量时的退路，用不上，见下） */
userHex(i: ColorIndex, theme: 'light' | 'dark'): string
```

`userHex` 里的 16 个 hex 是 DESIGN §3.4 表的拷贝；WP0 的单测从 `tokens.css` 里解析 `--lt-user-N` 的 `light-dark()` 两个值，断言与 `userHex` 一致，防止两处漂移。退路本身没用上：WP7 核对过 y-codemirror.next 0.3.6 把颜色原样写进 inline style，而且远端光标最终由 labtex 自己画（§5.3 第 1 层、§8.5），应用代码里没有调用 `userHex` 的地方，它只剩这条一致性检查的用处。

### 8.12 通知（WP0 的 `app/notify.ts`，各 feature 调用）

需求是替代微信群：不开着标签页也要知道有人找你。v1 只做浏览器内通知，不做邮件（机器上没有 SMTP）。

- **触发**：SSE `mention` 事件（话题里和批注线程里的 @ 都算，§5.6）；用户对某频道设了 `notify = 'all'` 时，该频道的新消息也算。
- **权限请求**：不在页面加载时直接弹系统权限框。第一次收到 `mention` 时，在页面顶部显示一条提示条（DESIGN §2.2"通知权限提示条"）"有人 @ 了你。开启桌面通知，不开着这个标签页也能收到 · [开启] [不再提示]"；点 [开启] 时在点击回调里调用 `Notification.requestPermission()`（Firefox 要求在用户手势里调用）。选择存在 localStorage `lt.notify.prompt`。
- **展示**：标签页不可见（`document.visibilityState !== 'visible'`）且已授权 → `new Notification(title, { body, tag: 'msg-<id>' })`，点击后 `window.focus()` 并跳到消息（`/c/…/m/:id` 或 `/p/:projectId?thread=…`）。标签页可见、但用户不在那个话题或线程里 → 应用内 Toast（DESIGN §4.16，带 [查看]）。正在看那个话题 → 不提示。
- **标题前缀**：`document.title = '(N) ' + 原标题`，N = 各频道 `mentions` 之和 + `notify = 'all'` 的频道 `unread` 之和；N = 0 时去掉前缀。
- **提示音**：v1 不做。
- **Web Push**（Service Worker + VAPID，标签页关掉也能收）：可选，见 §12.2 Q12。它要求服务器能访问浏览器厂商的推送服务，能否满足为 **UNVERIFIED**。

### 8.13 预取（2026-10-14 追加；latency-verify.md G3）

跨境链路上每个串行往返都是 40–200 ms。打开论文要先拿 REST 数据、再下编辑器和 PDF 的 chunk、再连协同；能在用户点下去之前做完的，提前做。规则：

- **悬停预取**（WP2）：指针在论文话题条目或 LIVE 条目上**停留 150 ms**，就：
  - 预取这篇论文的 REST 查询：`queryClient.prefetchQuery` 取 `qk.project(id)`、`qk.compile(id)`（有缓存且未过期时什么都不做）；
  - `import()` 编辑器 chunk 和 PDF chunk（只下载、不执行页面）。
  - **绝不**在悬停时建 WebSocket、调 `openFile` 或 `createCollabSession`：那会做认证、让服务端加载文档，鼠标划过一排论文就是一排连接。
- **空闲预取**：频道页渲染完、主线程空闲时（`requestIdleCallback`，没有时用 2 s 定时器）预取编辑器 chunk；用户开着"省流量"（`navigator.connection.saveData`）时不预取。final review 2026-10-19 起：页面挂载 3 s 之后、而且没有查询在拉的时候才开始，不和冷启动抢带宽；首次访问时 Service Worker 正在安装（它会预缓存所有 chunk）就跳过。
- **打开时并行**（WP3）：`ProjectPage` 挂载时立即预取它要的查询，并立即 `openFile(上次打开的文件)`（文件 id 记在 localStorage `lt.lastFile.<projectId>`，键名由 `app/browser-keys.ts` 的 `lastFileKey()` 给出，§8.3），不等文件树和布局渲染完；有本地副本时编辑器 0 RTT 出字（§5.5）。
- 预取的结果都进同一个 `queryClient`，SSE 照常打补丁；预取失败静默，不弹错误。

---

## 9. 测试策略（全部能在本机跑）

### 9.1 分层与命令

| 层 | 工具 | 命令 | 本机可跑？ |
|---|---|---|---|
| 类型检查 | `tsc -b`（solution：shared、server、web、e2e、tools，§2.1） | `npm run typecheck` | ✓ |
| 单元（shared / server / web） | vitest 5（web 用 happy-dom） | `npm test` | ✓ |
| core 集成：真实启动 core，在 Node 里驱动 HocuspocusProvider、读 SSE | vitest + `startTestServer`（runner = fake） | `npm test -- --project server` | ✓（Node 24 自带全局 `WebSocket`，Provider 默认就用它） |
| core ↔ Rust worker 联调（fake 引擎） | vitest：`compile/worker-joint.test.ts`（§9.5 第 6–11、17 条，`runner: 'worker'`，按 `compiles` 行和 SSE 事件断言，另含格式缓存和 memoize）；没有 `target/debug/labtex-worker` 时 skip | `cargo build -p labtex-worker` 后 `npm test -- --project server` | ✓ |
| 调度器确定性测试 | vitest（纯状态机）；autotrigger 用 `vi.useFakeTimers()` | 同上 | ✓ |
| 协议契约（TS 侧） | vitest：zod 解析 `fixtures/protocol/*.json` | 同上 | ✓ |
| worker 单元、沙箱、HTTP 端到端 | `cargo test` | `npm run test:worker`（= `cargo test -p labtex-worker`） | ✓（需要 bwrap） |
| 协议契约（Rust 侧） | `cargo test`：serde 往返 `fixtures/protocol/*.json` | 同上 | ✓ |
| cgroup 限制器 | `cargo test -- --ignored cgroup`，放在 `systemd-run --user --scope -p Delegate=yes` 下执行 | `npm run test:cgroup` | ✓（§0.5 第 3 条已验证前提） |
| 真实编译（tectonic） | worker：`cargo test -- --ignored tectonic`；core：`startTestServer({ runner: 'worker', engine: 'tectonic' })` | `npm run warm:tectonic`（联网，只需一次）→ `npm run test:tectonic` | ✓（缓存缺失时 skip 并打印原因） |
| texlive 命令行 | worker 里 `plan()` 是纯函数，做黄金测试 | `cargo test engine::texlive` | ✓ |
| texlive 真实编译 | 同一组测试，`#[ignore]` 且检测到 `latexmk` 才跑；缺 xelatex、ctex、mylatexformat 或字体的 TeX Live 跳过对应夹具并打印 `skipping`（2026-10-18 集成） | `LABTEX_TEXLIVE_ROOT=<TeX Live> cargo test -p labtex-worker -- --ignored texlive` | 部分：本机 scheme-basic（`~/.local/texlive/2026`）跑 pdflatex 的夹具；scheme-full 的全部用例 **UNVERIFIED**（生产清单） |
| 浏览器 e2e | Playwright 1.64 + `/usr/bin/google-chrome-stable`（150） | `npm run e2e` | ✓（**UNVERIFIED**：两者的 CDP 兼容性，WP10 第一天确认；不行就改用本机 Firefox） |
| 延迟回归（2026-10-14 追加） | Playwright（`@integration`）：3000 行文档 + 3 个远端打字者时本地按键到下一帧 p95 < 32 ms（`PerformanceEventTiming`，WP7）；两个浏览器 A → B 按键可见 p95 < 50 ms（localhost，WP10） | `npm run e2e -- --grep @latency` | ✓ |
| 体积预算（2026-10-14 追加） | `node packages/server/src/cli/bundle-budget.ts <dist> --require-all`：读 `dist/.vite/manifest.json`、各 chunk 的 source map 和 `.br` 变体，口径见 §11 WP10（WP10） | `npm run ci`（budget 一步） | ✓ |
| 文档逐字块（2026-10-18 集成） | vitest：`testing/verbatim-blocks.test.ts` 把本文和 DESIGN 的 23 个逐字代码块与文件比对（§2.2 第 3 条） | `npm test`（server 项目） | ✓ |

根 `package.json` 的 scripts（WP0）：`dev`、`typecheck`（= `tsc -b`）、`test`、`test:worker`、`test:cgroup`、`test:tectonic`、`build:web`（= `vite build packages/web && node scripts/precompress.mjs packages/web/dist`，§8.9）、`build:worker`（`cargo build --release -p labtex-worker`）、`grammar`、`warm:tectonic`、`e2e`、`ci`（= `scripts/ci.sh`）。

### 9.2 core 测试夹具（`server/src/testing/`，WP0 交付，各 WP 共用）

签名（不逐字；WP0 在文件里另加了几个成员，见块后）：

```ts
export async function startTestServer(opts?: {
  runner?: 'fake' | 'worker';            // fake = 进程内 FakeWorker（默认）；worker = 拉起 target/debug/labtex-worker（找不到二进制就 skip）
  engine?: 'fake' | 'tectonic';          // 只在 runner = 'worker' 时有意义
  settings?: DeepPartial<RuntimeSettings>;
  dataDir?: string;                      // 默认在 os.tmpdir() 下新建
  http?: Partial<BootConfig['http']>;    // WP0.5：trustedProxies、maxBodyBytes；缺省值与没写 http 的配置文件相同
}): Promise<TestServer>;                 // 端口 0；close() 时清理临时目录

export interface TestServer {
  url: string; wsUrl: string; deps: Deps; dataDir: string;
  createUser(p?: { username?: string; siteRole?: SiteRole /* 含 'guest' */; displayName?: string; colorIndex?: ColorIndex }): Promise<TestUser>;
  createChannel(admin: TestUser, p?: { name?: string; visibility?: ChannelVisibility }): Promise<Channel>;   // 同时建好"一般"话题
  createProject(owner: TestUser, p?: { name?: string; files?: Record<string, string | Uint8Array>; channelId?: number /* 缺省时为 owner 新建一个频道 */; mainPath?: string }): Promise<ProjectDetail>;
  connectDoc(u: TestUser, docName: string): Promise<{ provider: HocuspocusProvider; doc: Y.Doc; text: Y.Text; awareness: Awareness; destroy(): void }>;
  events(u: TestUser): EventStream;      // fetch('/api/events', { headers: { cookie } })，流式解析
  crash(): Promise<void>;                // 模拟 kill -9：不 flush Hocuspocus，直接销毁 socket、关掉 DB 句柄
  restart(): Promise<TestServer>;        // 用同一个 dataDir 重新启动
  close(): Promise<void>;
}
export interface EventStream { next<K extends ServerEvent['type']>(type: K, timeoutMs?: number): Promise<Extract<ServerEvent, { type: K }>>; close(): void }
export interface TestUser { id: number; username: string; token: string; cookie: string;
  api<K extends keyof Api>(route: K, params: PathParams<K>, body?: Api[K]['req']): Promise<Api[K]['res']> }
```

WP0 在文件里另加的成员：`startTestServer` 的 `overrides`（`ServiceOverrides`，替换任意服务）、`mount`、`hub`；`TestServer` 的 `core`、`addProjectMember`、`addChannelMember`、`newSession(u)`（同一用户的第二个会话）；`TestUser` 的 `sessionId`、`displayName`、`siteRole`、`colorIndex`、`password` 和 `fetch(path, init)`（带 cookie 和 CSRF 头）；`events(u, { lastEventId })`。

`runner: 'worker'` 时 worker 的配置写 `listen: "127.0.0.1:0"`，由内核在绑定时挑一个空闲端口；`testing/worker-process.ts` 的 `workerListening()` 从 worker 的 "labtex-worker listening" 日志行（JSON 行，`fields.listen`）读出实际地址，worker 先退出或超时就报错并附上它的 stderr。e2e harness 用同一个函数（集成时改：原先先找空闲端口再写进配置，共用机器上中间可能被别的进程抢走）。

`testing/fakes.ts` 的假实现：`FakeDocService`（带版本号）、`FakePresence`、`FakeCollabAdmin`、`FakeChannels`、`FakeProjects`、`FakeCompile`、`FakeHistory`、`FakeComments`、`FakeAuth`、`FakeEventHub`，以及 WP0.5 的 `FakeNetStats`（`recorded` 记录每次 `record` 调用，`stats` 用真实现聚合，`cannedStats` 可固定返回值）；`fakeServices()` 一次给出全部，并附 `overrides`。

**权限表驱动测试**（WP0 写框架 `testing/permissions.ts`，各 WP 登记自己的路由；框架对路由表是泛型的，缺省是 `Api`。它的自测用 `testRoutes()` 在 `/api/__test/` 下注册样例端点（§4.5），不和模块的真实路由重名，仍检查写松了 `perm` 的 handler 会被报出来）：对每条用 `route()` 注册、声明了 `perm` 的路由，用 4 种项目角色（再加非成员、guest 和 admin）各请求一次，断言 2xx 或 403/404 与 `PROJECT_ACTION_MIN_ROLE`、`CHANNEL_ACTION_RULES` 一致。另有几条固定用例：
- 用 viewer 项目邀请注册的 guest，对同频道其他论文的 `projectRole` 为 null，`GET /api/channels` 不含该频道；
- `channel_role = 'none'` 的论文：频道成员收到的 `presence.project` 里 `users = null`，读到的 quote 消息 `anchor.redacted = true` 且 `quotedText = ''`，编译失败卡里没有 `firstError`；`GET /api/live` 和 SSE 结果一致；
- 搜索：批注线程里的消息正文永远不出现在 `GET /api/search` 的结果里；
- 退出后旧 cookie 立即 401，WS 重连被拒（会话 LRU 同步失效）。

示例（WP3 的验收测试之一）：

```ts
test('editors converge; commenter is read-only; awareness identity is server-assigned', async () => {
  const s = await startTestServer();
  const [a, b, c] = [await s.createUser(), await s.createUser(), await s.createUser()];
  const p = await s.createProject(a, { files: { 'main.tex': '\\documentclass{article}\n\\begin{document}\nX\n\\end{document}\n' } });
  await a.api('PUT /api/projects/:projectId/members/:userId', { projectId: p.id, userId: b.id }, { role: 'editor' });
  await a.api('PUT /api/projects/:projectId/members/:userId', { projectId: p.id, userId: c.id }, { role: 'commenter' });
  const fid = p.files.find(f => f.path === 'main.tex')!.id;
  const [A, B, C] = await Promise.all([a, b, c].map(u => s.connectDoc(u, `file:${fid}`)));
  A.text.insert(0, '% a\n'); B.text.insert(0, '% b\n');
  await waitFor(() => A.text.toString() === B.text.toString() && C.text.toString() === A.text.toString());
  C.text.insert(0, '% c\n');                                           // 服务端不应用只读连接的写入
  await sleep(300); expect(A.text.toString()).not.toContain('% c');
  C.awareness.setLocalStateField('user', { id: a.id, name: 'Spoofed', color: '#000', colorLight: '#000' });
  await waitFor(() => [...A.awareness.getStates().values()].some(st => st.user?.id === c.id));   // 被改写回 c 的真实身份
  await s.close();
});

test('kill -9 loses no acknowledged edit', async () => {
  const s = await startTestServer();
  const a = await s.createUser(); const p = await s.createProject(a, { files: { 'main.tex': 'x' } });
  const fid = p.files[0].id; const A = await s.connectDoc(a, `file:${fid}`);
  A.text.insert(1, 'yz');
  await waitFor(() => A.provider.unsyncedChanges === 0);             // 服务端已经应用并确认
  await s.crash();                                                     // 防抖 2 s 之内，doc_state 还没合并
  const s2 = await s.restart();
  expect(s2.deps.docs.getText(fid)).toBe('xyz');                       // 来自 doc_updates 的重放
});
```

### 9.3 调度器用例（纯状态机，不需要计时器；WP4 必须全部覆盖）

| # | 场景 | 期望 |
|---|---|---|
| S1 | P 正在运行时来了 3 个 auto 请求 | 只有 1 个 pending；运行结束后恰好再跑 1 次 |
| S2 | latest-wins | pending 开跑时才取快照（FakeDocService 的版本号 +1），用的是最新内容 |
| S3 | W=1，P1 的 auto 与 P2 的 manual 同时排队 | P2 先跑 |
| S4 | W=1，A、B、C 三个项目持续请求 auto | 运行顺序 A,B,C,A,B,C（先来先服务，没有饿死） |
| S5 | 老化 | background 等满 15 s 时有效优先级为 1，满 30 s 时为 0 |
| S6 | W=1，P1 的 background 正在跑（已跑时间 < 0.5 × est），P2 来了 manual | P1 被 abort（reason `preempted`），P2 开跑；P1 得到一个 background pending，enqueuedAt 沿用原值。已跑时间 ≥ 0.5 × est 时不抢，P2 等它结束 |
| S7 | P1 的 background 正在跑（< 0.5 × est，且上次成功 full 在 fullMaxStaleMs 之内），P1 来了 auto | abort P1，pending 为 auto·fast，新内容先出 fast。已跑 ≥ 0.5 × est 时：不抢，auto·fast 进 pending，full 跑完 |
| S8 | manual 请求的 key 等于 lastBuild（full、ok）的 key | 返回 `cached`，不发 `start`，发 `compile.build(cacheHit)` |
| S9 | manual 请求的 key 等于正在跑的作业的 key | 返回 `attached`，`requestedBy` 合并 |
| S10 | stop | running 被 abort（`cancelled`），pending 被清空 |
| S11 | formatWanted | 不占项目的 running 位；只在 bg+format 数 < Wbg、且全 worker 没有别的 dump 时运行；运行期间同项目来了 auto **不**抢占它；别的项目的 manual 等不到槽时先抢它 |
| S12 | 合并表（§6.4） | 每一格一个用例，包括两条例外 |
| S13 | W=3，R=1，有 3 个项目的 auto 在排队 | 只跑 2 个；随后来了 manual，立即用保留槽开跑 |
| S14 | worker 不在线 | 不派发；恢复后继续 pump；不在线期间运行中的作业记为 `internal / worker_down` |
| S15 | 缓存的 outcome 规则 | auto 请求命中上一次 `failed` 的 key → cached；manual 遇到同样情况 → 重跑；`force` → 一律重跑 |
| S16 | 手动专用槽不被老化后的 auto 占用 | W=3，一个 auto 等了 20 s（有效优先级 0）→ 仍然不能进保留槽 |
| S17 | 持续 auto 下的防饿死 | 每 2.5 s 一个 auto、full 估计 20 s：上次成功 full 超过 fullMaxStaleMs 后，background full 不再被 auto 抢占，并在 fullMaxStaleMs + est 之内完成 |
| S18 | dump 与同项目编译并发 | P1 的 dump 在跑时，P1 的 auto·fast 照常派发，两者同时 running；dump 结束后 `format = null`，不影响 fast |
| S19 | 手动 chain | 一次 manual·chain 产生两个 `start`：先 fast，fast 的 `finished` 之后立即 manual·full（不等 fullAfterIdleMs，enqueuedAt 沿用），`requestedBy` 相同；fast 失败时没有 full |
| S20 | chain 的缓存 | key 已有 full 构建 → 整条命中，回 `cached`；只有 fast 构建 → 先发 `compile.build(cacheHit)`，再只跑 full |
| S21 | chain 的合并与 attach | pending manual·full + 新 manual·fast → manual·chain；running 同 key 的 fast + 新 manual·chain → attach 并设 `then = 'full'` |

**autotrigger**（`vi.useFakeTimers()`）：

- 每 1 s 改一次、连续改 12 s → 在 t≈5 s 和 t≈10 s 触发（maxWait 生效），停止后 2.5 s 再触发一次；
- 没人开 PDF → 不触发；`pdfViewerCount` 从 0 变 1 且结果过期 → 立即触发；
- fast 成功 5 s 后、期间没有新改动 → 发 background full；期间有改动 → 不发；
- `coldStart` 的 fast 完成 → 立即发 background full；manual chain 的 fast 完成 → 不发 background（chain 自己接 full）；
- `compile.state`：改动 → `dirty = true`、`autoAt` 正确；派发取快照后 → `dirty = false`；同一项目每秒最多发 2 次；
- auto 请求的 `requestedBy` = 最近一次改动的人；
- worker 不在线时 auto 被丢弃，`onWorkerUp` 对 dirty 且有人开 PDF 的项目补发一次；
- `memoize.extracted > 0` 的构建 → 立即补一个同 stage 的 background。

### 9.4 worker 测试（`cargo test -p labtex-worker`，WP5）

- **同步**：首次全量写；第二次只写变化的文件（`filesWritten == 1`）；删除的输入被删、空目录被清；aux 类文件保留；`killed` 标志导致冷启动；`bad_path`（`../x`、`/etc/passwd`、`a//b`、`output.pdf`）全部被拒。
- **aux-good**：正常结束后快照；被取消后 `.aux` 恢复成运行前的内容。
- **符号链接**（§6.7）：`%!fake symlink=output.pdf:/etc/passwd` → 产物里没有 output.pdf（或内容不是 passwd），`stdoutTail` 记了跳过；`%!fake symlinkdir=chapters:/tmp` → 宿主 `/tmp` 没有新文件，下一次 prepare 把 `chapters` 恢复成目录；aux-good 不复制符号链接。
- **memoize**（fake）：`%!fake memoize=2` + `job.memoize` → 第一次 `memoize.extracted = 2`，第二次 0；`output.mmz` 在 prepare 后仍在；派生主文件的 `\documentclass` 行尾有注入、行数不变；主文件自带 `\usepackage{memoize}` 时 `injected = false`。
- **dump 硬链接副本**：`cp -al` 只含 state.json 里的源文件，不含 `output.*` 和 aux；dump 期间对同项目跑一个作业，collect 正常（`st_nlink == 1`）。
- **bwrap 参数**：texlive 的 {fast, full, format} × {pdflatex, xelatex, lualatex} × {off, restricted, full}，以及 tectonic、fake，生成的 argv 与 `tests/golden/*.txt` 完全一致。
- **导言区拆分**：
  - pdflatex 不做变换；
  - xelatex 加 fontspec 时，插入后行数不变、插入位置正确；
  - `ctexart` → disabled（hint `class_loads_fonts`）；`article` + 单独一行 `\usepackage[UTF8]{ctex}`（`fixtures/tex/zh-ctex`）→ 在 ctex 行之前插入，dumpable 不含 ctex 行；用户自带 `\endofdump` 时尊重它；lualatex → unsupported；没有 `\begin{document}` → disabled；memoize 注入和 endofdump 插入同时发生时两者都在、行数不变。
- **格式缓存**（fake 引擎）：
  - miss → dump → 下一次 used；
  - 改了被 `\input` 的 `.sty` → deps 不匹配 → missing；
  - `fmt=fail` → 24 h 内为 failed；
  - `fmt=badfmt` → 同一作业内回退，`state = fallback`，有 PDF。
- **沙箱**：
  - 沙箱里 `getent hosts example.com` 失败；
  - 写 `/usr/x` 失败，写 `/work/x` 成功；
  - `head -c 300M /dev/zero > /tmp/x` 失败（`--size`）；
  - `unshare -U true` 失败（`--disable-userns`）；
  - fake 的 `outcome=timeout` 在超时后 1 s 内被杀，`pgrep` 找不到残留；`outcome=crash` 记为 finished，`hasPdf = false`。
- **限制器**：探测顺序正确。在 delegated 环境下（`--ignored cgroup`），`memoryMb = 64` 配 fake `oom` → `reason = 'oom'`，并且有 `memPeakMb`。
- **HTTP**：用 reqwest 跑完整的 fake 作业；同一个项目并发请求 → 409；超过 slots → 503；cancel 端点；错误的 Bearer → 401。
- **真实编译（tectonic，`--ignored tectonic`）**：编 `fixtures/tex/minimal`、`multi-file`、`xelatex-fonts`、`zh-ctex`，产出 `output.pdf`（以 `%PDF-` 开头）和 `output.synctex.gz`；`\write18` 不生效。

### 9.5 core 集成场景（vitest，各 WP 写自己的；括号里是归属）

1. 两个 provider 并发插入后收敛到相同文本；store 之后 `doc_state.text` 与之相等（WP3）。
2. viewer 和 commenter 的写入被拒（WP3）。
3. kill -9 不丢字，覆盖"从未合并过"和"已合并 + 增量"两种情况（WP3）。
4. 降为 commenter 后连接被断开，重连后是只读（WP3）。
5. presence：两个 tab 设置 `pdfOpen` 和 `section`，1.5 s 内收到 `presence.project`，同一用户合并成一条，`tabs = 2`（WP3）。
6. 编译主路径：手动请求（chain）→ `compile.job`（槽位满时先是 `queued`；槽位空闲时请求在同一次转移里就派发，第一个事件直接是 `running`）`→ compile.job(running, fast) → compile.build(fast) → compile.job(running, full) → compile.build(full)`，两个 build 的 `requestedBy` 都是请求人；`GET output.pdf` 带 `Range: bytes=0-99` 返回 206；再请求一次 → `cached`（WP4）。
7. 去重：两个用户 50 ms 内各请求一次 → 只有 1 个作业，两人收到同一个 `buildId`（WP4）。
8. latest-wins：一个作业运行期间（`%!fake delay=800`）连发 5 个 auto 请求 → 总共恰好 2 个作业，第 2 个作业的 manifest 是最后一次的内容（WP4）。
9. 超时：`%!fake outcome=timeout`，`fastTimeoutMs = 1000` → 2.5 s 内 outcome 为 `timeout`（WP4）。
10. 日志与 SyncTeX：fake 产物的 `log.json` 第一条是 `{ path: 'main.tex', line: 12, level: 'error' }`；正向查询第 L 行落在规格（§6.15）给出的页上；反向查询往返误差 ±1 行（WP4）。
11. 编译失败卡片：手动编译失败 → 论文话题里出现 1 张卡；再失败一次 → 同一张卡 `rev = 2`；成功 → `state = recovered`（WP4，ChannelService 用 fake）。
12. 真实编译（`runner: 'worker', engine: 'tectonic'`）：
    - `fixtures/tex/minimal` 出 PDF，`errors = 0`；
    - `fixtures/tex/error` 第 12 行 → `outcome = 'errors'`，日志条目指向 `main.tex:12`；
    - `multi-file` 第二次编译只改 `chapters/intro.tex` → `filesWritten = 1`（WP4）。
13. 历史：空闲快照（`idleSnapshotMs = 200`）的作者归属正确；恢复单个文件后 Y 文本等于旧内容，未改动区域的批注仍未游离（WP6）。
14. 频道：同一 `clientNonce` 重发只插入一次；private 频道的消息不会推给非成员；在一个会话标记已读 → 另一个会话收到 `read.updated`；中文搜索"编译优"能命中（WP2）。
15. 批注游离：用 Node 的 Y 文档构造锚点、建批注 → 用 provider 删掉被批注的文字 → store 之后 `detachedAt` 非空，并推送了 `thread.upsert`；撤销删除 → store 之后 `detachedAt` 清空；剪切后把同样的文字粘到别处 → 重新挂上；同一文件的 quote 消息依次变成 `detached` / `ok` / `modified`，每次都有 `message.updated`（WP8）。
16. 邀请并发：对同一个 `max_uses = 1` 的邀请并发两次 register → 恰好一个 200、一个 410（WP1）。
17. 产物路径：`GET /api/projects/1/builds/..%2F2%2F<id>/files/output.pdf` 和别的项目的合法 buildId 都返回 404（WP4）。
18. 论文换频道：PATCH `channelId` → 论文话题和它的消息（`messages.channel_id`）一起移过去，两个频道各一条 `topic_moved`，失去派生角色的人被断开 collab（WP3 + WP2 的 fake）。
19. 批注提升：`promote` 生成一条 `kind='quote'`、`promotedThreadId` 指向线程的消息，计入未读；线程再回复一次 → 这条消息收到 `message.updated`，`promotedThread.replyCount` 加 1（WP8）。
20. guest：项目邀请注册 → `siteRole = 'guest'`；能读写这一篇的论文话题；`GET /api/channels` 为空；`POST /api/projects` 返回 403（WP1 + WP2）。

第 6–11、17 条另有 `runner: 'worker'`（Rust worker，fake 引擎）的联调版 `compile/worker-joint.test.ts`（§9.1、§11 WP5 验收）：Rust worker 的内部看不到，所以按 `compiles` 行数作业、按 API 和 SSE 事件断言，不看 FakeWorker 的 `jobs`、`down`；另外端到端走一遍格式缓存和 memoize。

### 9.6 浏览器 e2e（Playwright，WP10 维护 harness）

```ts
import { defineConfig } from '@playwright/test';
import { BASE_URL, webServerCommand } from './e2e/harness/env.ts';

export default defineConfig({
  testDir: 'e2e', timeout: 30_000, workers: 1, fullyParallel: false, retries: 0,
  use: { baseURL: BASE_URL, headless: true, trace: 'retain-on-failure',
         launchOptions: { executablePath: '/usr/bin/google-chrome-stable' } },
  webServer: { command: webServerCommand(), url: `${BASE_URL}/healthz`,
               timeout: 180_000, reuseExistingServer: false },
  globalSetup: './e2e/harness/global-setup.ts',
});
```

- `globalSetup` 只做种子用户 + storageState（alice(admin)、bob、carol 和一个 guest，每人一份 storageState）；dataDir 由 `server.mjs` 每次清空。原因：Playwright 1.64 的任务顺序是 webServer → globalSetup（`createGlobalSetupTasks`），globalSetup 运行时 core 已经打开了库，不能再清它的 dataDir。WP10 换成 CLI 种子时同理。
- `e2e/harness/server.mjs`：每次启动先清空 harness 状态目录（缺省 `os.tmpdir()/labtex-e2e-4310`，`LABTEX_E2E_DIR` 可覆盖；只清带 `.labtex-e2e` 标记的目录），在 core 启动前建库、迁移、写好 e2e 用的运行参数（见下），再用临时配置启动 core（端口 4310）。其余环境变量（`LABTEX_E2E_PORT`，`auto` = 空闲端口；`LABTEX_E2E_WEB_DIST`、`LABTEX_E2E_SKIP_BUILD`、`LABTEX_E2E_WORKER_BIN`）只为共用机器和 `scripts/ci.sh`，说明在 `e2e/harness/env.ts` 开头。环境变量 `LABTEX_E2E_RUNNER`：
  - `fake`（默认）：进程内 FakeWorker，各 WP 并行开发时就能跑；
  - `worker`：先 `cargo build -p labtex-worker`，再拉起 worker（`engine: fake`）；这一种和下面两种 runner 的 worker 都绑 `127.0.0.1:0`，harness 从它的 "labtex-worker listening" 日志行读端口（`testing/worker-process.ts`，§9.2），日志照样打印；
  - `tectonic`：拉起 worker（`engine: tectonic`，bwrap）；先 `npm run warm:tectonic`；
  - `texlive`（2026-10-18 集成追加）：拉起 worker（`engine: texlive`，bwrap，站点 latexmkrc 用 `deploy/latexmkrc`），TeX Live 取 `LABTEX_TEXLIVE_ROOT`（缺省 `/usr/local/texlive/2026`，与 worker 的 `--ignored texlive` 测试同一个变量）。那套 TeX Live 没有 `memoize.sty` 时（例如 scheme-basic），harness 把站点 `compile.memoize` 关掉并打印一行；生产机不会遇到这种 TeX Live（selftest 第 7 项会 FAIL）。
- 自动编译的时间参数在 e2e 里调小：`autoIdleMs = 300`、`autoMaxWaitMs = 600`、`fullAfterIdleMs = 500`（都在 §10.5 的范围内）。
- 需要两个人协作的场景，用两个 `browser.newContext({ storageState })`。
- 需要空库的用例（引导邀请注册管理员）用 harness 提供的 `freshServer()`：另起一个空 dataDir 的 core 实例，不受 global-setup 种子用户影响。
- **两阶段**：WP0 先交付最小 harness（`e2e/harness/server.mjs` 只支持 `fake` runner；`global-setup` 用 `testing/factories` 直接插入用户和会话并写 storageState），各 WP 并行开发时就能写 spec；WP10 再把它扩展成三种 runner 和 CLI 种子。各 WP 的 spec 一律打 `@integration` 标签，并行阶段不要求跑通，第 4–5 天由集成者统一运行（§11.0）。

| spec | 场景 |
|---|---|
| `latency.spec.ts`（WP10，`@latency`，2026-10-14 追加） | 两个浏览器（两个 context）连同一文件，A 每 100 ms 敲一个带序号的字符，B 用 `MutationObserver` 记下出现时间，A → B 可见延迟 p95 < 50 ms（localhost，fake runner）；结果写进 CI 日志，便于看趋势 |
| `smoke.spec.ts`（WP10） | 登录 → 建频道 → 建论文 → 输入 → 自动编译出 PDF canvas → 在频道里看到"直播中的论文"；`scripts/ci.sh` 用 `fake` 和 `worker` 两种 runner 各跑一遍 |
| `auth/*`（WP1） | 用引导邀请注册管理员（`freshServer()`）；用项目邀请注册第二个用户后落在项目页、角色正确、是 guest；过期邀请被拒；退出后 WS 断开 |
| `channels/*`（WP2） | 发消息，另一个人实时收到；未读数；`$x^2$` 渲染出 KaTeX；搜索中文子串；粘贴图片附件；"全部消息"视图出现话题分段头；正在输入；390×844 视口下频道列表 → 话题 → 时间线逐层推入 |
| `projects/*`（WP3） | 文件树新建、改名、上传图片；Bob 的头像出现在 Alice 的文件树上；删除后从回收站恢复；390×844 视口下 `/p/:id` 只有 PDF 和讨论两个 tab |
| `editor/*`（WP7） | 两人同时输入后收敛；远端光标标签可见；outline 头像（两人在不同文件、行号重叠时，头像只挂在各自文件的大纲上）；跟随模式会切换文件、本地滚动进入暂停、点提示条恢复；最近插入淡色底；亮暗主题切换后远端光标颜色跟着变；`@latency`（2026-10-14 追加）：3000 行文档、3 个远端打字者持续输入时，本地按键到下一帧 p95 < 32 ms（`PerformanceEventTiming` 的 `keydown` / `keypress` 条目，`duration` 取 p95）。两个条件（WP7）：Chrome 用 GPU 合成（`--enable-gpu --use-angle=gl`，打印的 renderer 不能是 SwiftShader，否则 p95 高一档、不能和 32 ms 比），测量期间自动编译用 §10.5 的生产时序（e2e 的短时序每 0.6 s 换一次 PDF）；在空闲机器上跑 |
| `comments/*`（WP8） | commenter 加批注、editor 解决；删光原文后进入游离分组，撤销后回来；提升到频道后频道里出现带"批注线程 · N 条回复"胶囊的消息；引用消息转为批注 |
| `compile/*`（WP9） | 手动编译先出预览再出完整结果；点错误跳到行；编译中旧 PDF 不消失，第二次构建后滚动位置误差在 ±20 px 内；PDF 双击跳到源码；设置 includeOnly 后另一个人也看到提示条。spec 里的论文同时是真 LaTeX（每节以 `\clearpage` 结束，出错的论文在 fake 指令报错的那一行真的有未定义命令），所以 `tectonic`、`texlive` 两种 runner 下也跑：只有靠 fake 指令控制时长、读 fake 页眉的用例跳过，SyncTeX 双向跳转和错误行都对真实引擎的产物验证；`@tectonic @texlive` 标签的用例只在真实引擎下跑 |
| `history/*`（WP6） | 编辑后手动快照；diff 显示；恢复后两个 context 的编辑器文本同时变回去 |


### 9.7 TeX 测试夹具（`fixtures/tex/**`，WP0 原样落盘；WP4、WP5 只读）

WP4 的真实编译测试、WP5 的 worker 测试和 `scripts/warm-tectonic.mjs` 都读这些目录，所以由 WP0 一次写好。每个目录的主文件都是 `main.tex`。行号有意义的文件（`error`）按下面逐行落盘，不加空行。

| 目录 | 文件与内容 | 用途 |
|---|---|---|
| `minimal/` | `main.tex`：`\documentclass{article}` / `\begin{document}` / `Hello, labtex.` / `\end{document}` | 最小可编译 |
| `refs-bib/` | `main.tex`：`\documentclass{article}` / `\begin{document}` / `See \cite{knuth1984}.` / `\bibliographystyle{plain}` / `\bibliography{refs}` / `\end{document}`；`refs.bib`：`@book{knuth1984, author = {Donald E. Knuth}, title = {The {\TeX}book}, publisher = {Addison-Wesley}, year = {1984}}` | bibtex、`output.blg`、`output.bbl` |
| `multi-file/` | `main.tex`：`\documentclass{article}` / `\begin{document}` / `\section{Intro}\label{sec:intro}` / `\input{chapters/intro}` / `\section{Next}` / `See Section~\ref{sec:intro}.` / `\end{document}`；`chapters/intro.tex`：`This is the introduction.` | 增量同步（`filesWritten = 1`）、交叉引用、多文件大纲 |
| `error/` | `main.tex` 共 15 行：1 `\documentclass{article}`，2 `\usepackage{amsmath}`，3 `\begin{document}`，4 `\section{Error}`，5–11 依次是 `Line five.` … `Line eleven.`，12 `\undefinedcommand`，13 `%!fake outcome=errors`，14 `%!fake error=12:Undefined control sequence.`，15 `\end{document}` | 第 12 行的错误（真实引擎和 fake 一致） |
| `xelatex-fonts/` | `main.tex`：`\documentclass{article}` / `\usepackage{fontspec}` / `\setmainfont{TeX Gyre Termes}` / `\begin{document}` / `Hello, XeTeX.` / `\end{document}` | 字体按名查找（selftest 同款）、xelatex 拆分 |
| `zh-ctex/` | `main.tex`：`\documentclass{article}` / `\usepackage{amsmath}` / `\usepackage{graphicx}` / `\usepackage[UTF8]{ctex}` / `\begin{document}` / `你好，labtex。` / `\end{document}` | `article-zh` 模板同款；ctex 行之前可 dump |
| `includeonly/` | `main.tex`：`\documentclass{article}` / `\begin{document}` / `\include{ch1}` / `\include{ch2}` / `\end{document}`；`ch1.tex`：`\section{One}\label{one} See \ref{two}.`；`ch2.tex`：`\section{Two}\label{two} See \ref{one}.` | `\includeonly` 注入 |
| `memoize-tikz/` | `main.tex`：`\documentclass{article}` / `\usepackage{tikz}` / `%!fake memoize=1` / `\begin{document}` / `\begin{tikzpicture}\draw (0,0) circle (1);\end{tikzpicture}` / `\end{document}` | memoize 注入与作业后抽取（texlive 与 fake；tectonic 不注入） |
| `eps/` | `main.tex`：`\documentclass{article}` / `\usepackage{graphicx}` / `\begin{document}` / `\includegraphics{figures/plot}` / `\end{document}`；`figures/plot.eps`：`%!PS-Adobe-3.0 EPSF-3.0` / `%%BoundingBox: 0 0 100 100` / `newpath 10 10 moveto 90 90 lineto stroke` / `showpage` | shell-escape 关着时的 EPS 预转换（只在 TeX Live 上验证） |
| `fake-directives/` | `main.tex`：`%!fake delay=800` / `\documentclass{article}` / `\begin{document}` / `\section{A}` / `x` / `\section{B}` / `y` / `\end{document}` | fake 引擎的分页、SyncTeX、可取消 |
| `fake-symlink/` | `main.tex`：`%!fake symlink=output.pdf:/etc/passwd` / `%!fake symlinkdir=chapters:/tmp` / `\documentclass{article}` / `\begin{document}` / `x` / `\end{document}` | §6.7 的不跟随符号链接（只在 worker 的 fake 引擎上跑） |

### 9.8 schema 约束测试（`packages/server/src/db/schema.test.ts`，WP0）

在 `:memory:` 上执行 `0000-init.sql`（开 `foreign_keys`），逐条断言下面的用例（本机已用 `scratchpad/fix2/test-schema.mjs` 跑通同一组，52 项）：

- 能插入：用户（含 guest）、频道 + "一般"话题、项目 + 论文话题、文本 / 二进制 / 文件夹三种文件、`doc_state` 与 `doc_updates`、话题消息、引用消息（带 `anchor_state`）、系统消息、批注线程（带 `snapshot_sha`）、提升来的 quote 消息（带 `promoted_thread_id`）、置顶消息、附件、站点和项目邀请、编译记录、`anchor` 触发的快照（带 `sections`）、settings、audit。
- 必须拒绝：用户名大小写重复；`color_index = 8`；未知 `site_role`；同频道第二个"一般"话题；关闭"一般"话题；没有频道的项目；没有项目的论文话题；有项目的讨论话题；第二个 owner；二进制没有 blob；文本带 blob；路径重复；路径以 `/` 开头；话题消息缺 `channel_id`；线程消息带 `channel_id`；同时属于话题和线程；`text` 消息带 `anchor_state`；`text` 消息带 `promoted_thread_id`；nonce 重复；`system_key` 重复；系统消息带作者；quote 没有锚点；线程里的系统消息；`use_count > max_uses`；项目邀请的 owner 角色；带目标的站点邀请；`include_only` 不是数组；删除还有项目的频道（RESTRICT）；不先转换论文话题就物理删除项目。
- 行为：邀请的条件递增第二次 `changes = 0`；FTS trigram 能搜到"编译优"，改正文和软删除后搜不到；删除文件 → 线程 `file_id` 为 NULL、`doc_*` 行级联删除；GC 先把论文话题改成 `discussion` 再删项目 → 成功，提升来的消息 `promoted_thread_id` 被置 NULL；`EXPLAIN QUERY PLAN` 显示按文件查引用消息走 `messages_quote_file`、"全部消息"分页走 `messages_channel`；最后 `foreign_key_check` 为空、`integrity_check = ok`。

---

## 10. 部署

公网部署是默认形态（REQUIREMENTS「部署与校外使用」）：组员常在校外、会场和境外，入口只开 80/443，worker 只听 127.0.0.1。本章按 REQUIREMENTS「部署目标定稿」（2026-10-14）改写：**主线是一台香港三网精品回程云主机**；以后能做 ICP 备案时迁到大陆多线 BGP（§10.7）；闲置机器 + 隧道降为附录（§10.8）。`deploy/RUNBOOK.md`（WP10）按 §10.0 → §10.1 → §10.4 → §10.6 的顺序写成"一台全新的香港云主机 → 能用"的一条龙。

### 10.0 部署目标、选线与主机（2026-10-14 追加）

**线路**（选线证据与修正见 `docs/research/latency-verify.md` 第三节，以它为准）：

- **主线：香港三网精品回程**，三家运营商的回程都走精品网：电信 CN2 GIA（AS4809，回程路由里能看到 59.43.x.x）、联通 9929 / CUG、移动 CMI（AS58453 / AS58807）。免 ICP 备案，按月购买。优先大厂官方的精品产品（阿里云香港 BGP(多线)_精品、腾讯云 Dedicated BGP），其次是回程走上述网络的商家；去程和回程都要验。
- **普通香港 BGP / 廉价港机不可用**：晚高峰丢包 3–30%、可能绕美（数字是降级证据，定性成立）。当前"先上香港"只在买到精品回程时成立。
- 精品带宽通常窄，PDF 和首次加载受带宽限制；服务端开 BBR（下面的 sysctl）的收益主要就在这一档。
- 海外成员：欧美到香港和到大陆的 RTT 相近；日韩新等亚洲成员到香港明显更快。

**验收在先**（RUNBOOK 第 1 章；不达标就退订换一家）：

1. 连续三个晚上 20–23 点，分别从电信、联通、移动家宽，校园网，手机流量，用 `mtr` 或 NextTrace 测**去程和回程**：回程 AS 必须是上面的精品网（4809 / 9929 或 CUG / 58453 或 58807），记下各段丢包和延迟。
2. 用 itdog 的 TCPing（443 端口）看各省各运营商的延迟和丢包分布。
3. 部署好之后，在每种网络上打开一篇约 10 页的论文，记 PDF 首屏时间（开发者工具里从第一个 Range 请求发出到第一页画出）和首次打开工作区的时间。
4. 经验阈值（没有来源）：晚高峰丢包 > 0.5% 或抖动 > 50 ms，比 RTT 多 30 ms 更值得换线路。
5. 上线后用管理页"网络"分节（#102，每人的往返 p50 / p95 和 PDF 下载速率）长期看真实数据；它只在内存里，core 重启后从零开始。

**主机规格**（10–30 人）：

| 项 | 建议 | 说明 |
|---|---|---|
| CPU | 4 核起，8 核从容 | 编译并发由核数决定：worker 自动槽位 `slots = max(1, min(⌊nproc/2⌋, ⌊(内存MB − 2048) / compile.memoryMb⌋, 12))`（§6.10），4 核 8 GB → 2 个，8 核 16 GB → 4 个 |
| 内存 | 8 GB 起，16 GB 推荐 | 每个编译作业默认上限 2 GB（`compile.memoryMb`）；core 的 unit 上限 8 GB；tmpfs 热目录 8 GB 是上限，不是常驻占用 |
| 磁盘 | SSD 60 GB 起 | TeX Live full 约 8 GB（**UNVERIFIED**，按往年估计）+ 数据（SQLite、blob、git 仓库）+ 产物（每个项目保留 10 个构建）+ 格式缓存（2 GB 上限）+ 本机备份 |
| 带宽 | 5 Mbps 起，10–30 Mbps 更好 | 决定 PDF 首屏和首次加载；按流量计费时把峰值带宽设高。入口资源 br 后约 100 KB（§8.9），编辑器和 PDF 的 chunk 另算 |
| 系统 | Debian 12 / 13 | Ubuntu 23.10+ 默认 `kernel.apparmor_restrict_unprivileged_userns = 1`，bwrap 起不来；只能用 Ubuntu 24.04 时按 RUNBOOK 给 `/usr/bin/bwrap` 加 AppArmor profile，`labtex-worker selftest` 会检出并打印这条修复办法 |

**网络与内核**（RUNBOOK 第 2 章；两段配置是 WP10 交付的 `deploy/` 文件）：

```bash
# 防火墙：只开 TCP 22/80/443 和 UDP 443（HTTP/3）；worker 的 3101 和 core 的 3001 只听 127.0.0.1，不开。云厂商的安全组同样只放这几个。
# sshd 不在 22 端口时先改文件里那一行，重新登录成功之前保持云厂商的网页控制台开着
nft -c -f deploy/nftables.conf && install -m 0755 deploy/nftables.conf /etc/nftables.conf && systemctl enable --now nftables
# 传输层调优（latency-verify.md G13 与第三节）
install -m 0644 deploy/sysctl-labtex.conf /etc/sysctl.d/90-labtex.conf && sysctl --system
```

`deploy/nftables.conf`（逐字取自文件；比只放行几个端口多两条：丢掉 `ct state invalid` 的包，`forward` 链一律丢弃）：

```nft
#!/usr/sbin/nft -f
# Firewall of a labtex host (ARCH §10.0; RUNBOOK §2.2): only SSH, HTTP, HTTPS and HTTP/3 come in.
# The worker's 3101 and core's 3001 listen on 127.0.0.1 and are never opened. Mirror the same four rules in the
# cloud provider's security group.
#   nft -c -f deploy/nftables.conf && install -m 0755 deploy/nftables.conf /etc/nftables.conf && systemctl enable --now nftables
# Before enabling: if sshd listens on another port than 22, change it below first, and keep the provider's
# web console open until you have logged in again.
flush ruleset
table inet filter {
  chain input {
    type filter hook input priority 0; policy drop;
    ct state established,related accept
    ct state invalid drop
    iif lo accept
    meta l4proto { icmp, ipv6-icmp } accept
    tcp dport { 22, 80, 443 } accept
    udp dport 443 accept
  }
  chain forward {
    type filter hook forward priority 0; policy drop;
  }
}
```

`deploy/sysctl-labtex.conf`（逐字取自文件）：

```ini
# Transport tuning for a labtex host (ARCH §10.0).
#   install -m 0644 deploy/sysctl-labtex.conf /etc/sysctl.d/90-labtex.conf && sysctl --system
# fq + BBR: pacing and a congestion control that does not collapse on random loss — helps the server→user
# direction (PDF, pages) on lossy cross-border links. Takes effect for new connections; the fq qdisc for an
# interface that already has one after a reboot (or `tc qdisc replace dev <if> root fq`).
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
# A PDF fetched after a quiet minute starts at full speed instead of from a small congestion window.
net.ipv4.tcp_slow_start_after_idle = 0
# Little unsent data queued per socket in the kernel: small SSE and WebSocket frames on a shared HTTP/2
# connection do not wait behind a large response.
net.ipv4.tcp_notsent_lowat = 16384
```

- BBR + fq 只改善服务器 → 用户方向（PDF、页面），在丢包的跨境链路上收益最大；`tcp_slow_start_after_idle = 0` 让空闲一阵后的 PDF 下载不从小拥塞窗口重来；`tcp_notsent_lowat` 限制每条连接在内核里排队的未发送数据，同一条 HTTP/2 连接上的 SSE、WebSocket 小包不会被堵在大响应后面。
- 域名：A 记录（有 IPv6 再加 AAAA）指向主机；Caddy 自动申请证书（§10.1）。不需要 ICP 备案。

### 10.1 推荐：两个 systemd 系统服务 + Caddy（与本机验证过的路径一致）

主机按 §10.0 选好、调好网络之后。一次性准备（root）：

```bash
# 系统软件。Node 24 用官方二进制包或 NodeSource（Debian 源里的太旧）；Caddy 用官方 apt 源（要 ≥ 2.6：servers 的 protocols、trusted_proxies）
# bubblewrap 要 ≥ 0.11（§1.6：--disable-userns、--overlay-src/--tmp-overlay、--size）。Debian 13 源里的版本预计够用、Debian 12 的不够
# （UNVERIFIED，以 `apt policy bubblewrap` 为准），不够就从 backports 或源码装；selftest 第 2 项会检出缺的参数
apt install -y git bubblewrap nftables caddy gcc libc6-dev   # gcc：Rust 用系统的 cc 链接 worker，rustup 不带链接器
# 家目录就是数据目录，由下面的 install -d 建；不用 --create-home：它会拷进 /etc/skel 的 0644 文件，doctor 会判"组可读"
useradd --system --home-dir /var/lib/labtex --no-create-home --shell /usr/sbin/nologin labtex
useradd --system --no-create-home --shell /usr/sbin/nologin --groups labtex labtex-worker   # worker 用单独的用户；附加组 labtex 用于读 blobs、写 builds
install -d -o labtex -g labtex -m 0750 /var/lib/labtex
install -d -o labtex -g labtex -m 2750 /var/lib/labtex/blobs               # worker 只读
install -d -o labtex -g labtex -m 2770 /var/lib/labtex/builds              # worker 写 .tmp，core 定稿
install -d -o labtex -g labtex -m 0700 /var/lib/labtex/git /var/lib/labtex/git-home /var/lib/labtex/tmp   # 组不可读
install -d -o labtex-worker -g labtex-worker -m 0700 /var/cache/labtex-worker /var/lib/labtex-work
echo 'tmpfs /var/lib/labtex-work tmpfs size=8g,mode=0700,uid=labtex-worker,gid=labtex-worker 0 0' >> /etc/fstab && mount /var/lib/labtex-work
install -d -m 0755 /etc/labtex
head -c 32 /dev/urandom | basenc --base64url > /etc/labtex/worker.secret && chown root:labtex /etc/labtex/worker.secret && chmod 0640 /etc/labtex/worker.secret
install -m 0644 deploy/latexmkrc /etc/labtex/latexmkrc
install -m 0640 -g labtex deploy/core.example.json /etc/labtex/core.json
install -m 0640 -g labtex deploy/worker.example.json /etc/labtex/worker.json

# TeX Live 2026 full（UNVERIFIED：本机没有 TeX Live；体积按往年 full 估计约 8 GB）
./install-tl --profile=deploy/texlive.profile       # selected_scheme scheme-full；TEXDIR /usr/local/texlive/2026；tlpdbopt_install_docfiles 0；tlpdbopt_install_srcfiles 0
apt install fonts-noto-cjk ghostscript                # 中文字体（OFL）；ghostscript 给 epstopdf 用
# 让 XeTeX 能按名字找到 TeX Live 自带的字体（TeX Gyre、Latin Modern OTF 等），并建好系统级 fontconfig 缓存（TeX Live 安装说明里的步骤）
ln -s /usr/local/texlive/2026/texmf-var/fonts/conf/texlive-fontconfig.conf /etc/fonts/conf.d/09-texlive.conf
fc-cache -fsv
# 预热 TEXMFVAR 种子（luaotfload 名字库）和 fontconfig 用户缓存：沙箱里用 overlay 只读挂载，写入丢弃（§6.9 的 XDG_CACHE_HOME 指向它）
# 两级目录都写出来：install -d 只把属主给最后一级；runuser 属于 util-linux，最小安装的 Debian 也有（不假定装了 sudo）
install -d -o labtex-worker -g labtex-worker /var/cache/labtex-worker/texmf-var-seed /var/cache/labtex-worker/texmf-var-seed/cache
runuser -u labtex-worker -- env PATH=/usr/local/texlive/2026/bin/x86_64-linux:$PATH \
  TEXMFVAR=/var/cache/labtex-worker/texmf-var-seed XDG_CACHE_HOME=/var/cache/labtex-worker/texmf-var-seed/cache \
  sh -c 'luaotfload-tool -u && fc-cache -v'        # 失败就中止部署，不吞错误

# 软件
# 构建前端要 Vite（devDependency），所以先装全部依赖、构建，再只留生产依赖
git clone <repo> /opt/labtex && cd /opt/labtex && npm ci && npm run build:web && npm prune --omit=dev && npm run build:worker
install -D -m 0755 target/release/labtex-worker /opt/labtex/bin/labtex-worker
install -m 0644 deploy/labtex-core.service deploy/labtex-worker.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now labtex-worker labtex-core
```

`deploy/labtex-core.service`（逐字取自文件；systemd 没有行尾注释，注释都单独一行）：

```ini
# labtex core: HTTP API, collaboration, events, compile scheduler (ARCH §10.1).
# Install: deploy/RUNBOOK.md §2.9 — install -m 0644 deploy/labtex-core.service /etc/systemd/system/
# systemd has no end-of-line comments (a "#" after a value becomes part of it), so every note has its own line.

[Unit]
Description=labtex core (API + collab + events + scheduler)
After=network-online.target labtex-worker.service
Wants=network-online.target labtex-worker.service

[Service]
User=labtex
Group=labtex
# labtex.db, git/ and tmp/ stay unreadable for the labtex group, which the worker is in;
# core chmods blobs/ and builds/ explicitly (§3.1).
UMask=0077
WorkingDirectory=/opt/labtex
Environment=NODE_ENV=production LABTEX_CONFIG=/etc/labtex/core.json
ExecStart=/usr/bin/node /opt/labtex/packages/server/src/main.ts
Restart=always
RestartSec=2
KillMode=mixed
# SIGTERM: stop taking compile jobs → flush the collaboration documents → shutdown snapshots of dirty
# projects (20 s budget) → exit.
TimeoutStopSec=40
MemoryMax=8G
LimitNOFILE=65536
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/var/lib/labtex

[Install]
WantedBy=multi-user.target
```

`deploy/labtex-worker.service`（逐字取自文件。数据目录在 worker 的挂载命名空间里是只读的空 tmpfs，只把 `blobs/`（只读）和 `builds/` 绑回来；上线时按 RUNBOOK 2.14 用 `nsenter` 查）：

```ini
# labtex compile worker (ARCH §6, §10.1). Listens on 127.0.0.1:3101 only; core is its only client.
# Install: deploy/RUNBOOK.md §2.9 — install -m 0644 deploy/labtex-worker.service /etc/systemd/system/
# systemd has no end-of-line comments (a "#" after a value becomes part of it), so every note has its own line.

[Unit]
Description=labtex compile worker
After=network-online.target local-fs.target

[Service]
User=labtex-worker
Group=labtex-worker
# The labtex group gives read access to blobs/ (2750) and write access to builds/ (2770), nothing else (§3.1).
SupplementaryGroups=labtex
UMask=0007
# The worker manages its own cgroup subtree (cpu, memory, pids) for the compile jobs: limiter "cgroup".
Delegate=yes
# Refuses to start (and says how to fix it) when the sandbox, the limiter, the TeX installation or the
# directory permissions are not right; never falls back to running without a sandbox.
ExecStartPre=/opt/labtex/bin/labtex-worker selftest --config /etc/labtex/worker.json
ExecStart=/opt/labtex/bin/labtex-worker serve --config /etc/labtex/worker.json
Restart=always
RestartSec=2
# SIGTERM: refuse new jobs, give running jobs 30 s, then cgroup.kill.
TimeoutStopSec=40
# The directories the worker writes besides builds/ (no ProtectSystem here: the effect on bwrap's overlays is
# unverified, so the list documents the intended write set rather than enforcing it).
ReadWritePaths=/var/lib/labtex-work /var/cache/labtex-worker
# A second line of defence besides the file modes: in the worker's mount namespace the data directory is an
# empty read-only tmpfs with only blobs/ (read-only) and builds/ bound back in, so even after a sandbox escape
# labtex.db (and its -wal / -shm, whenever SQLite creates them), git/, git-home/ and tmp/ do not exist for it.
# Per-file InaccessiblePaths= cannot do this: a path missing when the unit starts (the database on a fresh
# install, -wal / -shm after a clean core shutdown) is skipped and never masked later.
TemporaryFileSystem=/var/lib/labtex:ro
BindReadOnlyPaths=/var/lib/labtex/blobs
BindPaths=/var/lib/labtex/builds
# Do not add RestrictNamespaces=yes or PrivateUsers=yes: bwrap creates user namespaces.

[Install]
WantedBy=multi-user.target
```

`selftest` 依次检查：

1. bwrap 能否创建 user namespace，断网是否生效；失败时读 `/proc/sys/kernel/apparmor_restrict_unprivileged_userns`，为 1 时明确报"Ubuntu 的 AppArmor 禁止了非特权 user namespace"，并打印给 `/usr/bin/bwrap` 装 AppArmor profile 的完整命令（2026-10-14 追加，WP5）；
2. `--disable-userns`、`--size`、`--tmp-overlay` 是否可用；
3. 限制器探测结果（只探测，不建 cgroup；cgroup 子树由 `serve` 建）；
4. 引擎二进制和版本（texlive 时 `pdftex --version` 第一行加 `latexmk -v`），以及 `engineImpl`；
5. 用当前引擎编译一个 hello 文档；
6. texlive 时：用 xelatex 和 lualatex 各编一次 `fixtures/tex/xelatex-fonts` 同款文档（`\setmainfont{TeX Gyre Termes}`），都要在 7 s 内完成（2026-10-19 在第一台生产机上实测：预热后 lualatex 2.8–3.7 s，取约 2 倍；没预热是几十秒）——慢说明字体缓存没预热好；
7. texlive 时：memoize 走一遍真实作业路径（`memoize: true` 编一个含 `\mmz{…}` 的文档：注入后无错误、写出 memo、作业后 `memoize-extract.pl` 抽出 ≥ 1 个 extern），`epstopdf --version` 能在沙箱里运行；
8. 权限：以 worker 身份读 `/var/lib/labtex/labtex.db`、`git/` 必须失败，读一个探针 blob、在 `builds/` 里写一个文件必须成功。（在上面的 unit 里库和 `git/` 根本不存在，这一项也通过；上线时用 RUNBOOK 2.14 的 `nsenter` 检查区分"遮住了"和"还没建"。）

任何一项失败都以非 0 退出，并打印修复建议。例如 Ubuntu 23.10 以后默认的 `kernel.apparmor_restrict_unprivileged_userns = 1`，需要给 `/usr/bin/bwrap` 加 AppArmor profile。**不会**静默退回到无沙箱模式。

Caddy（自动 HTTPS；HTTP/2 绕开 SSE 在 HTTP/1.1 下每个来源 6 条连接的限制，HTTP/3 在丢包链路上没有 TCP 队头阻塞）。`deploy/Caddyfile`，逐字取自文件。`encode` 不作用于 `/api/events`（事件帧要写出即下发）和 `/collab`（WebSocket 升级不经过 encode，压缩由 permessage-deflate 负责；集成者决定 D11）：

```caddyfile
# Caddy in front of labtex core (ARCH §10.1). Install: deploy/RUNBOOK.md §2.10.
#   sed 's/tex.lab.example/<your domain>/' deploy/Caddyfile > /etc/caddy/Caddyfile
#   caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
#
# - Automatic HTTPS: the domain's A (and AAAA) record must point here and ports 80/443 must be open.
# - HTTP/2 lifts the six-connections-per-origin limit of HTTP/1.1 (one SSE stream per tab would eat them);
#   HTTP/3 (QUIC, UDP 443 in the firewall) avoids TCP head-of-line blocking on lossy cross-border links.
#   Browsers fall back to HTTP/2 by themselves where QUIC is blocked.
# - Client addresses: Caddy trusts no incoming X-Forwarded-For and sets it to the address that connected to it;
#   core trusts only loopback (http.trustedProxies = ["127.0.0.1", "::1"]), so both agree and core's
#   clientIp() sees the user's address (rate limits, the session list). With a CDN or another proxy in front of
#   Caddy, list its ranges in BOTH places: trusted_proxies below and http.trustedProxies in core.json.
# - Never override Cache-Control: core sends no-cache for /sw.js and index.html and immutable for /assets/*;
#   a long-cached /sw.js keeps every user on the old version (§8.9).
{
	# email admin@lab.example
	servers {
		# Caddy's default, spelled out: h3 needs UDP 443 open (nftables and the cloud security group).
		protocols h1 h2 h3
		# Only with a CDN / proxy in front of Caddy; the same ranges go into core's http.trustedProxies:
		# trusted_proxies static 203.0.113.0/24
	}
}

tex.lab.example {
	# Compresses only dynamic responses: static files come precompressed from core (Content-Encoding set),
	# and Caddy leaves those alone. Not the event stream: its frames are small and must leave the moment they
	# are written, which through a compressor rests on the encoder being flushed with every frame. Not the
	# collaboration WebSocket (/collab) either: the upgrade must not pass through encode, and the socket is
	# already compressed end to end by permessage-deflate, which core negotiates with the browser.
	@compressible not path /api/events /collab
	encode @compressible zstd gzip

	# Must be at least core's http.maxBodyBytes (default 100 MiB); core then answers oversized bodies with a
	# 413 that carries details.maxBytes, which the zip import shows.
	request_body {
		max_size 256MB
	}

	# HTTPS only, from now on, for this name (passwords are typed here). No includeSubDomains: other names
	# under the same domain are not ours to decide.
	header Strict-Transport-Security "max-age=31536000"

	reverse_proxy 127.0.0.1:3001 {
		# Server-sent events (/api/events) must reach the browser as they are written, not when a buffer fills.
		flush_interval -1
	}
}
```

- worker 只监听 127.0.0.1:3101，Caddy 不暴露它。
- **真实客户端 IP**：Caddy 缺省不信任客户端带来的 `X-Forwarded-For`，自己重写成"直连它的地址"；core 缺省只信任环回（`http.trustedProxies = ["127.0.0.1", "::1"]`，§10.4），两边正好对上，core 的 `clientIp(c)` 拿到的就是用户的地址（§4.1）。Caddy 前面再有 CDN（例如 Cloudflare 橙云）时，两边都要配：Caddy 的 `trusted_proxies` 和 core 的 `http.trustedProxies` 都加上 CDN 公布的网段，否则限流会把整个 CDN 节点当成一个用户。
- **缓存头不要改**：`/sw.js` 和 `index.html` 由 core 发 `no-cache`，`/assets/*` 发 `immutable`（§8.9）。Caddy 上不要加覆盖 `Cache-Control` 的 `header` 指令；前面有 CDN 时同样不得给 `/sw.js`、`index.html` 加长缓存，否则用户收不到新版。Service Worker 只在 HTTPS 下注册（localhost 例外），纯 HTTP 的内网地址上没有离线外壳。

**升级**：先 `labtex backup`（RUNBOOK B.1），再 `git pull && npm ci && npm run build:web && npm prune --omit=dev && npm run build:worker && install … && systemctl restart labtex-worker labtex-core`。迁移在 core 启动时自动执行（每个迁移一个事务）；不做自动的 `VACUUM INTO pre-migrate-…` 副本，升级前的那次 `labtex backup` 就是回退点（D13）。有未执行的迁移时，`labtex` 的写命令拒绝执行。中断 2–5 s，客户端的 collab 和 SSE 会自动重连；开着的页面收到 Service Worker 的"新版本可用 · 刷新"提示（§8.9），没刷新的页面按需加载到已删除的旧 chunk 时会自动重新加载一次。`build:web` 已包含预压缩，不需要单独一步。

**TeX Live 换版**：每年固定一个版本，装到新路径，改 worker 配置里的 `texlive.root`、`texlive.bin`、`texlive.engineImpl`，重启 worker。`engineImpl` 写在缓存键和格式键里，旧缓存自然失效，不会混用。

### 10.2 备选：Docker（**UNVERIFIED**：本机没有 docker，也没有 TeX Live）

- `deploy/Dockerfile.core`：基于 `node:24-bookworm-slim`。构建阶段装全部依赖、构建并预压缩前端、`npm prune --omit=dev`（与 §10.1 相同）；运行阶段装 `git`，拷 `node_modules` 和 `packages/`，按 §3.1 的权限预建数据目录；`USER node`；`CMD ["node","packages/server/src/main.ts"]`。
- `deploy/Dockerfile.worker`：两阶段。第一阶段 `rust:1.96-bookworm` 执行 `cargo build --release -p labtex-worker`；第二阶段基于 `texlive/texlive:latest`（官方镜像，资料显示是 scheme-full、每周重建，只有二手来源），装 `bubblewrap fonts-noto-cjk ghostscript`，把 TeX Live 的 `texlive-fontconfig.conf` 链到 `/etc/fonts/conf.d/09-texlive.conf` 后 `fc-cache -fsv`，在 seed 目录里执行 `luaotfload-tool -u` 和带 `XDG_CACHE_HOME` 的 `fc-cache -v`（同 §10.1）。
- 实现与上面描述的差异（WP10，contract-changes "WP10 · Docker（§10.2，UNVERIFIED）与 ARCH 描述的差异"，仍 **UNVERIFIED**，验证步骤在 RUNBOOK 附录 C）：`compose.yaml` 里 worker 只挂数据卷的 `blobs/`（只读）和 `builds/` 两个子路径（`volume.subpath`，Docker Engine ≥ 26），看不到 `labtex.db` 和 `git/`；core 和 worker 在固定子网 `172.30.57.0/24` 里通信（不是 `network_mode: "service:core"`），core 只发布到宿主机的 `127.0.0.1:3001`，`docker/core.json` 的 `http.trustedProxies` 加上网关 `172.30.57.1`；`Dockerfile.worker` 构建时从镜像里找 TeX Live 的年份和 bin 目录，`engineImpl = texlive-<年>-<tlpdb 的 sha256 前 8 位>`，TEXMFVAR 种子预热在镜像里的 `/opt/texmf-var-seed`。
- `deploy/compose.yaml`（原设计）：`core` 和 `worker` 两个服务，共享 `data` volume；worker 用 `network_mode: "service:core"`，这样两个进程都能用回环地址通信。worker 需要：

  ```yaml
  security_opt: ["seccomp=unconfined", "apparmor=unconfined"]   # bwrap 要在容器里创建 user namespace（UNVERIFIED）
  tmpfs: ["/var/lib/labtex-work:size=8g,mode=0700"]
  ```

  容器里通常拿不到 cgroup 委派，限制器会退化成 `rlimit`，管理页显示黄色告警。这也是推荐 systemd 部署的主要原因。
- 宿主机不装 `deploy/nftables.conf`：它的 `flush ruleset` 会清掉 Docker 自己的规则，改用云厂商的安全组加 Docker 的默认规则（RUNBOOK 附录 C）。

### 10.3 开发环境（本机）

`npm run dev`（`scripts/dev.mjs`，WP0）：

1. 生成 `.data/worker.secret`（不存在时）；
2. 起 worker：`systemd-run --user --scope --quiet -p Delegate=yes cargo run -p labtex-worker -- serve --config worker.dev.json`（limiter 走 `cgroup`，本机已验证；`systemd-run` 不可用时直接 `cargo run`，limiter 退化为 `rlimit`）；
3. 起 core：`node --watch packages/server/src/main.ts --config labtex.dev.json`；
4. 起 Vite：端口 5173。

`labtex.dev.json` 里把 `worker.runner` 设成 `"fake"`，就可以不编译 Rust、完全用进程内的 FakeWorker 开发前端。

### 10.4 启动配置（文件；改了要重启）

`/etc/labtex/core.json`：

```jsonc
{
  "listen": { "host": "127.0.0.1", "port": 3001 },
  "publicUrl": "https://tex.lab.example",
  "devOrigins": [],                                   // 开发时 ["http://localhost:5173"]
  "dataDir": "/var/lib/labtex",
  "webDist": "/opt/labtex/packages/web/dist",
  "cookieSecure": true,
  "worker": {
    "runner": "http",                                 // "http" = Rust worker；"fake" = 进程内 FakeWorker（开发和测试）
    "url": "http://127.0.0.1:3101",
    "secretFile": "/etc/labtex/worker.secret"
  },
  "http": {                                           // WP0.5；整段可省略，缺省值如下
    "trustedProxies": ["127.0.0.1", "::1"],           // 反向代理 / 隧道端点的 IP 或 CIDR（§4.1 clientIp）；[] = 从不信任 X-Forwarded-For
    "maxBodyBytes": 104857600                         // 单个请求体上限（字节，≥ 1024），流式计数（§4.1）；缺省 100 MiB
  }
}
```

- **`http.trustedProxies`**：同机的 Caddy、cloudflared 用缺省值即可；core 前面还有 CDN（橙云直连）时把 CDN 公布的网段加进来（Caddy 的 `trusted_proxies` 同理，§10.1）；frp 中转时 frps 不在本机，要加 frpc 连进来的地址（§10.8）。校验在 `config/boot.ts`（`isIpOrCidr`），错误时指出 `http.trustedProxies.<i>`。REQUIREMENTS 里的 `trustProxy` 就是它。
- **`http.maxBodyBytes`**：不要超过入口的上限（Cloudflare 免费版 100 MB），也不要超过 Caddy 的 `request_body max_size`；超限的 413 带 `details.maxBytes`，zip 导入据此提示"压缩包超过 N MB"。它和运行参数 `limits.maxUploadMb`（单个文件上传上限）是两回事：后者管业务，前者是所有请求的硬上限，单路由取两者较小的（§4.5）。

`/etc/labtex/worker.json`：

```jsonc
{
  "workerId": "box1",
  "listen": "127.0.0.1:3101",
  "secretFile": "/etc/labtex/worker.secret",
  "blobsDir": "/var/lib/labtex/blobs",
  "buildsDir": "/var/lib/labtex/builds",
  "workRoot": "/var/lib/labtex-work",                 // tmpfs
  "cacheRoot": "/var/cache/labtex-worker",
  "engine": "texlive",                                // "texlive" | "tectonic" | "fake"
  "sandbox": "bwrap",                                 // "none" 只在 engine=fake 且命令行带 --insecure-dev 时允许
  "limiter": "auto",                                  // "auto" | "cgroup" | "systemd-run" | "rlimit"
  "slots": 0,                                         // 0 = 自动（§6.10）
  "maxWarmProjects": 64, "maxProjectWorkMb": 1024, "fmtCacheMaxMb": 2048,
  "tz": "Asia/Shanghai",
  "texlive": { "root": "/usr/local/texlive/2026", "bin": "/usr/local/texlive/2026/bin/x86_64-linux",
               "latexmkrc": "/etc/labtex/latexmkrc", "texmfVarSeed": "/var/cache/labtex-worker/texmf-var-seed",
               "engineImpl": "texlive-2026" },
  "tectonic": { "bin": "/usr/bin/tectonic", "cacheDir": "/var/cache/labtex-worker/tectonic" }   // 路径字符串支持 ${VAR} 展开；labtex-worker 没有家目录，所以不用 ${HOME}
}
```

环境变量覆盖：`LABTEX_CONFIG`、`LABTEX_PORT`、`LABTEX_DATA_DIR`、`LABTEX_WORKER_URL`（core）；`LABTEX_WORKER_CONFIG`、`LABTEX_ENGINE`（worker）。worker 只要求当前 `engine` 那一段（`texlive` 或 `tectonic`）的路径能展开，另一段里展开不了的 `${VAR}` 原样保留（没有 `$HOME` 的系统用户跑 texlive 时，tectonic 段的 `${HOME}` 不会让它起不来；WP5）。两边的配置都用 schema 校验（core 用 zod，worker 用 serde 的 `deny_unknown_fields`），有错误就拒绝启动并指出具体字段。worker 的 `listen` 端口写 0 时由内核挑一个空闲端口，worker 在 "labtex-worker listening" 日志行（`fields.listen`）里写出实际地址：测试和 e2e harness 这样起 worker（§9.2）；生产固定 3101，core 的 `worker.url` 要和它对上。

### 10.5 运行参数（`settings` 表；管理员在 `/admin` 里改，热生效）

`packages/shared/src/settings.ts`（WP0）。不加类型注解，`RuntimeSettings` 由它推导出来：

```ts
export const DEFAULT_RUNTIME_SETTINGS = {
  site: { groupName: 'labtex' },                            // 登录页、左栏头部显示的组名
  compile: {
    slots: 0, reservedManualSlots: 1,                       // 0 = 用 worker 上报的 slots
    fastTimeoutMs: 60_000, fullTimeoutMs: 180_000, formatTimeoutMs: 120_000, maxProjectTimeoutMs: 1_800_000,
    autoIdleMs: 2_500, autoMaxWaitMs: 5_000, fullAfterIdleMs: 5_000, fullMaxStaleMs: 120_000, agingMs: 15_000,
    requirePdfViewerForAuto: true,
    memoryMb: 2048, cpuPercent: 200, tasksMax: 256, fsizeMb: 1024, tmpMb: 256, outputMaxMb: 300,
    keepBuilds: 10,
    formatCache: true, formatCacheStages: ['fast'] as Array<'fast' | 'full'>, formatXelatex: false,
    memoize: true,
    allowedCompilers: ['pdflatex', 'xelatex', 'lualatex'] as Compiler[], defaultCompiler: 'pdflatex' as Compiler,
    allowFullShellEscape: false, allowProjectLatexmkrc: false,
  },
  limits: {                                                 // 数量类 0 = 不限（需求 1：没有会员、没有编译限制，数量都由管理员配置）
    maxProjectsPerUser: 0, maxCollaboratorsPerProject: 0, maxFilesPerProject: 0, maxProjectMb: 0,
    maxUploadMb: 100, maxTextFileMb: 4, maxImportFiles: 2000,
    manualCompilesPer10s: 6, messagesPer10s: 30,
    editorsCanInvite: true, membersCanCreateChannels: true, inviteMaxHours: 720,
  },
  history: { idleSnapshotMs: 60_000, maxSnapshotIntervalMs: 600_000 },
  editor: { recentEditWindowMin: 10, activeThresholdMs: 60_000 },
  channels: { compileFailureCards: true, compileFailureCardAfterMs: 120_000 },
};
```

元数据的类型（同一文件的原文）：

```ts
export type SettingsGroup = 'site' | 'compile' | 'limits' | 'history';
export type SettingUnit = 'ms' | 's' | 'min' | 'MB' | '%' | '个' | '次' | 'h';
export interface SettingMeta {
  group: SettingsGroup;          // admin navigation section (DESIGN §2.9)
  label: string; help: string;   // label 14/20 + help 12/16, at most two lines (DESIGN §2.9)
  unit?: SettingUnit;            // unit of the stored value
  display?: 's' | 'min';         // stored in ms, shown and edited in seconds or minutes
  min?: number; max?: number;    // inclusive, in the stored unit; for text settings: length in characters
  zeroMeansUnlimited?: boolean;  // the form shows an "unlimited" checkbox that submits 0
  readonly?: boolean;
}

/** Dotted path of every leaf setting, e.g. 'compile.fastTimeoutMs'. */
export type SettingPath = {
  [G in keyof RuntimeSettings]: `${G & string}.${keyof RuntimeSettings[G] & string}`;
}[keyof RuntimeSettings];
```

签名（实现在同一文件）：`SETTINGS_META: Record<string, SettingMeta>`（键是点路径，迭代顺序即管理页组内顺序；内部用 `satisfies Record<SettingPath, SettingMeta>`，每个设置恰好一条）；`RuntimeSettingsSchema: z.ZodType<RuntimeSettings>`（strict，数值范围取自 `SETTINGS_META`，另有跨字段规则"默认引擎必须在可用引擎里"）；`RuntimeSettingsPatchSchema: z.ZodType<DeepPartial<RuntimeSettings>>`（每个字段可省、单独校验，跨字段规则在合并后由前者判定）；`mergeSettings(base, patch)`（深合并，数组整体替换）、`getSetting(s, path)`、`settingPatch(path, value)`。

管理页的表单由 `SETTINGS_META` 生成（WP1），DESIGN §2.9 只引用键名，不另列默认值。下表就是 `SETTINGS_META` 的内容；**标签以 DESIGN §2.9 的写法为准**（§2.2 第 9 条，UI 文案取 DESIGN），help 是下表摘要的展开：

| 键 | 标签（help 摘要） | 默认 | 范围 | 单位 / 显示 |
|---|---|---|---|---|
| `site.groupName` | 课题组名称（登录页和左栏头部显示） | `labtex` | 1–60 字符 | — |
| `compile.fastTimeoutMs` | 预览编译超时 | 60 000 | 500 – 86 400 000 | ms / 秒 |
| `compile.fullTimeoutMs` | 完整编译超时 | 180 000 | 500 – 86 400 000 | ms / 秒 |
| `compile.formatTimeoutMs` | 预编译导言区超时 | 120 000 | 500 – 86 400 000 | ms / 秒 |
| `compile.maxProjectTimeoutMs` | 项目可自设的超时上限 | 1 800 000 | 500 – 86 400 000 | ms / 秒 |
| `compile.memoryMb` | 内存上限（单次编译，cgroup `memory.max`） | 2048 | 64 – 1 048 576 | MB |
| `compile.cpuPercent` | CPU 配额（100 = 1 核） | 200 | 10 – 6400 | % |
| `compile.tasksMax` | 进程数上限 | 256 | 16 – 65 536 | 个 |
| `compile.fsizeMb` / `tmpMb` / `outputMaxMb` | 单文件大小 / 沙箱 /tmp / 产物总量 | 1024 / 256 / 300 | 1 – 1 048 576 | MB |
| `compile.slots` | 全站同时编译数（0 = 按 worker 自动） | 0 | 0 – 64 | 个 |
| `compile.reservedManualSlots` | 手动编译专用槽（W ≥ 3 时生效） | 1 | 0 – 8 | 个 |
| `compile.autoIdleMs` | 自动编译：空闲触发 | 2 500 | 100 – 60 000 | ms |
| `compile.autoMaxWaitMs` | 自动编译：持续编辑时最长间隔 | 5 000 | 200 – 300 000 | ms |
| `compile.requirePdfViewerForAuto` | 至少一人开着 PDF 才自动编译 | 开 | — | 开关 |
| `compile.fullAfterIdleMs` | 预览成功后多久补完整编译 | 5 000 | 100 – 600 000 | ms |
| `compile.fullMaxStaleMs` | 完整编译最长过期时间（超过后不再被抢占） | 120 000 | 1 000 – 86 400 000 | ms / 秒 |
| `compile.agingMs` | 排队老化步长 | 15 000 | 1 000 – 600 000 | ms |
| `compile.keepBuilds` | 每个项目保留的编译产物 | 10 | 1 – 1000 | 次 |
| `compile.formatCache` / `formatCacheStages` / `formatXelatex` | 预编译导言区 / 预编译导言区用于哪档 / xelatex 预编译导言区 | 开 / 预览 / 关 | — | 开关、多选 |
| `compile.memoize` | TikZ 缓存（memoize） | 开 | — | 开关 |
| `compile.allowedCompilers` / `defaultCompiler` | 可用引擎 / 新建论文的默认引擎 | 三种 / pdflatex | 至少选一种；默认值必须在可用里 | 多选、下拉 |
| `compile.allowFullShellEscape` | 允许论文所有者打开完整 shell-escape | 关 | — | 开关 |
| `compile.allowProjectLatexmkrc` | 执行论文里的 latexmkrc | 关 | — | 开关 |
| `limits.maxProjectsPerUser` | 每人可创建的项目数 | 0（不限） | 0 – 1 000 000 | 个 |
| `limits.maxCollaboratorsPerProject` | 每个项目的协作者数（**只计显式成员**，不含频道派生成员和 owner） | 0（不限） | 0 – 1 000 000 | 个 |
| `limits.maxFilesPerProject` | 每个项目的文件数 | 0（不限） | 0 – 1 000 000 | 个 |
| `limits.maxProjectMb` | 单个项目总大小（文件 `size` 之和） | 0（不限） | 0 – 1 048 576 | MB |
| `limits.maxUploadMb` | 单个文件上传上限（含 zip） | 100 | 1 – 102 400 | MB |
| `limits.maxTextFileMb` | 单个文本文件上限 | 4 | 1 – 64 | MB |
| `limits.maxImportFiles` | zip 导入最多文件数 | 2000 | 1 – 1 000 000 | 个 |
| `limits.manualCompilesPer10s` | 每人每 10 秒手动编译次数 | 6 | 0 – 1000（0 = 不限） | 次 |
| `limits.messagesPer10s` | 每人每 10 秒发消息条数 | 30 | 0 – 1000（0 = 不限） | 次 |
| `limits.editorsCanInvite` | 编辑者可以生成论文邀请 | 开 | — | 开关 |
| `limits.membersCanCreateChannels` | 成员可以建频道 | 开 | — | 开关 |
| `limits.inviteMaxHours` | 邀请最长有效期 | 720 | 1 – 87 600 | h |
| `history.idleSnapshotMs` | 空闲多久提交快照 | 60 000 | 100 – 86 400 000 | ms / 秒 |
| `history.maxSnapshotIntervalMs` | 持续编辑时最长快照间隔 | 600 000 | 1 000 – 86 400 000 | ms / 分钟 |
| `editor.recentEditWindowMin` | "别人最近插入的文字淡色底"保留时长 | 10 | 1 – 1440 | min |
| `editor.activeThresholdMs` | "正在编辑"的活跃阈值 | 60 000 | 5 000 – 3 600 000 | ms / 秒 |
| `channels.compileFailureCards` | 在论文话题里发编译失败卡片 | 开 | — | 开关 |
| `channels.compileFailureCardAfterMs` | 自动编译连续失败多久后发卡片 | 120 000 | 0 – 86 400 000 | ms / 秒 |

- `group` 按键前缀定：`compile.*` → `compile`（编译）；`limits.*` → `limits`（配额）；`history.*`、`editor.*`、`channels.*` → `history`（历史与事件）；`site.*` → `site`（站点）。管理页按 编译 → 配额 → 历史与事件 → 站点 分组（DESIGN §2.9），组内顺序同这张表。
- 超时类的上限 1 天只防手误（例如把秒填成毫秒），不是套餐限制。
- **启动配置项**（`worker.json` 的 `maxProjectWorkMb`、`maxWarmProjects`、`workRoot`、`engine`、`limiter`、自动算出的 `slots`）改了要重启 worker，管理页只读展示，数据来自 `BootInfo.worker`（`WorkerHealth`）。
- 测试和 e2e 用的小数值（`fastTimeoutMs = 1000`、`autoIdleMs = 300`、`autoMaxWaitMs = 600`、`fullAfterIdleMs = 500`、`idleSnapshotMs = 200`）都在上面的范围内，`startTestServer({ settings })` 照常走 schema 校验。
- 写死在代码里的只有防滥用的限流（登录、邀请 lookup、正在输入，§4.1）和协议层的帧大小，它们不是配额。

修改走 `PATCH /api/admin/settings`：深合并 → zod 校验 → 整份写回 `settings` 表的 `runtime` 行 → 写审计 → `SettingsStore.onChange` → 发 `settings.updated`。调度器每次派发时读取最新值，限额随 `JobRequest.limits` 下发，所以**不需要重启**。

### 10.6 运维命令（`server/src/cli/main.ts`，WP10；`labtex` 是 `node packages/server/src/cli/main.ts` 的别名）

- 全局选项：`--config <core.json>`（缺省 `$LABTEX_CONFIG`，再缺省 `/etc/labtex/core.json`）、`--data-dir <dir>`（此时可以没有配置文件）、`--json`、`--help`；退出码 0 / 1（检查失败、操作被拒）/ 2（用法错误）。所有命令拒绝以数据目录属主以外的身份运行（root 跑会留下 root 的 `-wal` / `-shm`），`deploy/labtex` 包装脚本自动切到 labtex 用户。有未执行的迁移时写命令拒绝执行；数据库被更新的版本迁移过（`schema_migrations` 里有本地没有的迁移，升级后又检出旧版本时就是这样）时写命令同样拒绝，读的命令（backup、verify、doctor）照常；core 这时拒绝启动（`migrate()` 抛 MigrationError，列出这些迁移），紧急时可用环境变量 `LABTEX_ALLOW_NEWER_SCHEMA=1` 让它只警告；回退见 RUNBOOK 附录 B.1。
- `labtex admin:create --username <u> [--display-name <名字>] [--password-stdin]`
- `labtex user:create --username <u> --display-name <名字> [--email <e>] [--admin | --guest] [--color <0-7>] --password-stdin`（e2e 种子数据也用它）
- `labtex backup <dir>`：
  - `VACUUM INTO '<dir>/labtex.db'`；
  - `blobs/` 用硬链接复制（内容寻址、不可变），对上一份备份是增量；
  - 每个仓库 `git bundle create <dir>/git/<id>.bundle --all`；ref（和 HEAD）与上一份备份的包完全相同的仓库直接硬链接那个包（manifest 里记 `linkedFrom`），日备之间只多改过的论文的包；
  - 写 `manifest.json`（版本、计数、DB 的 sha256），最后写，没有它的目录是没做完的备份。
  - `builds/` 不备份，可以重新编译。运行中也能做：CLI 拿不到 core 进程内的项目锁，一致性靠顺序——**数据库先复制、仓库后打包**（`fast-import` 先写对象再移动 ref，`bundle create` 先解析 ref 再打包，库里记的提交一定在包里）。与 WP3 的每日 GC 并发时，在副本里补完 GC 做了一半的删除（没人引用、文件已删的 `blobs` 行；仓库已删的已删除项目的 `history_*` 行），记进 manifest。
- `labtex restore <backup-dir> [--no-verify]`：校验 sha256 → 放回 `labtex.db`、blob（硬链接或复制）、每个 bundle `git clone --mirror` 回 `git/<id>.git` → 删掉 `compiles` 的全部行（`builds/` 不在备份里，留着的话最新一次构建仍是论文显示的结果、PDF 404，又是未改动源码的缓存命中，谁也不会重新编译；删掉以后论文打开时按"从没编译过"自动编译，`compile_episodes` 保留）→ 默认跑 `verify --full`。目标必须是空的数据目录。
- `labtex backup:prune <root> [--keep-daily 7] [--keep-weekly 4] [--dry-run]`：保留最近 N 天每天最新的一份、最近 M 个 ISO 周每周最新的一份；只动带 `.labtex-backup` 标记的目录。
- `labtex verify [--full]`：
  - `PRAGMA integrity_check`、`PRAGMA foreign_key_check`；
  - 每个文档用 `ystate` 加日志重放出文本，与 `doc_state.text_hash` 比对；
  - 抽 1% 的 blob 重算 sha256（`--full` 时全部）；
  - 每个仓库 `git fsck --connectivity-only`。
- `labtex doctor [--worker-config <worker.json>] [--backup-root <dir>]`：worker 的 `/v1/health`（另外检查 worker 配置与 core 是否指向同一组目录、密钥和端口）、git 版本（≥ 2.32）、`dataDir` 剩余空间、`workRoot` 是否是 tmpfs；`labtex.db`（含 -wal、-shm）、`git/`、`tmp/` 对 labtex 组不可读，否则以非 0 退出；数据库被更新的版本迁移过是 FAIL；备份目录（`--backup-root`，否则 `$LABTEX_BACKUP_ROOT`，再否则 `/var/backups/labtex`）里最新一份完整备份超过 36 小时 WARN、超过 72 小时 FAIL；结果打印成表。
- 建议用 systemd timer 每天 03:30 跑一次 `labtex backup /var/backups/labtex/$(date +%F)`，保留 7 份日备和 4 份周备（`deploy/RUNBOOK.md` 写明恢复演练步骤）。`labtex-backup.service` 是 `ProtectSystem=strict`，`ReadWritePaths=` 只写一项 `/var`：每一项都是单独的挂载点，跨挂载点 `link(2)` 是 EXDEV，拆成数据目录和备份目录两项，blob 就每晚复制一遍。**异地备份**（REQUIREMENTS「部署目标」）：每天把备份目录同步到另一台机器（例如学校的机器，`rsync -aH` 保留 blob 的硬链接）或对象存储（restic，`forget --group-by host,tags`）。异地那份要防这台主机被攻破，所以首选学校机器来拉（主机上那把钥匙限定为 `rrsync -ro /var/backups/labtex`），主机推送时钥匙在学校那边限定为 `rrsync -wo <这台主机的目录>`、放在 `/etc/labtex` 而不是 core 能写的家目录、ssh 带 `-F none`；学校那边每天另存一份 root 所有的快照；每台主机一个目录（迁移时两台机器不能 `--delete` 进同一个目录）。RUNBOOK 写一次完整的恢复演练（§10.7 的步骤 2–4 在另一台机器上做一遍）：演练机不申请证书、不改 DNS，`publicUrl` 写 `http://localhost:3001`，浏览器经 `ssh -L` 访问。

### 10.7 迁移到大陆（2026-10-14 追加；REQUIREMENTS「部署目标定稿」「访问速度」第 4 条）

学校或单位能做 ICP 备案以后，迁到大陆**明确含教育网**的全动态多线 BGP 云（华为云官方已列出教育网；阿里云、腾讯云要售前书面确认，或者从校园网跑 mtr 实测），机房放在成员集中的大区。数据只有 SQLite、blob 和 git 仓库，迁移就是一次备份恢复：

1. **备案在先**：ICP 备案 3–22 个工作日，开通后 30 日内做公安联网备案（聊天属于"交互式服务"，有的地方要求到场审查）；用 edu.cn 子域名时由学校在这家云厂商做接入备案。备案期间香港那台照常用。
2. **新机准备**：按 §10.0（换成大陆主机：系统、防火墙、sysctl 不变）、§10.1 装好 TeX Live、node、worker、Caddy、两个 unit，先不启动 core；`/etc/labtex/core.json` 的 `publicUrl` 改成备案域名。域名还解析到旧机时 Caddy 的站点先不启用（申请不到证书，而且失败后的重试间隔越拉越长），配置写到别处、只做 `caddy validate`。
3. **切换窗口**（预计 10–30 分钟，提前在频道里通知）：旧机 `systemctl stop labtex-core labtex-worker`、`systemctl disable --now labtex-backup.timer` → `labtex backup /var/backups/labtex/final` → 拷到新机（`rsync -aH`）→ 新机 `labtex restore`：`labtex.db` 放回 `$dataDir`，`blobs/` 原样拷回（权限 2750 / 0440），每个 `git/<id>.bundle` 执行 `git clone --mirror` 回 `git/<id>.git`，`builds/` 不迁、编译记录删掉（论文打开时重新编译）→ `labtex verify --full` → 启动 worker 和 core。
4. **切 DNS**：把 A 记录改到新机（提前一天把 TTL 调到 300 s），解析生效后装上 Caddy 的站点配置、`systemctl restart caddy`，在日志里看到证书申请成功。旧机保留一周只读兜底，确认无误后退订。新机的异地备份用新的目录（RUNBOOK 5.4）。客户端：会话 cookie 和 IndexedDB 按来源（域名）存，域名不变时用户无感；换了域名要重新登录，旧域名下 IndexedDB 里没同步的修改迁不过去——所以切换前请大家在旧机上确认"已全部同步"（离线横幅不出现）。
5. 可选：留一台香港精品线小机器做海外入口，Caddy 反代到大陆源站时设 `header_up Host <已备案域名>` 并用这个域名做 TLS SNI（否则源站的 80/443 会被云厂商当成未备案拦截）。Origin 检查（§4.1）只认 `publicUrl` 的来源，所以海外入口也用同一个域名（GeoDNS 按地区解析到香港入口），不另起域名；香港入口的地址要同时加进大陆 Caddy 的 `trusted_proxies` 和 core 的 `http.trustedProxies`（§10.1），否则海外成员在限流器眼里都是同一个地址。Let's Encrypt 的验证节点在大陆以外，经 GeoDNS 解析到的是香港入口，所以源站证书改用 DNS-01，或由海外入口把 HTTP-01 验证转发给源站（RUNBOOK 5.5，**UNVERIFIED**）。

### 10.8 附录：闲置机器 + 隧道（2026-10-14 追加；REQUIREMENTS「部署目标补充」，已降为附录）

手头的闲置机器在 NAT 后面、没有公网 IPv4 时的几种入口。github.io 只能托管静态文件，不能跑后端，也不能把域名指到自己的机器，不采用。这些入口在大陆访问最慢，只作省钱兜底或临时试用，不作正式入口。每一种都要做 §10.0 的验收（从大陆测延迟和 PDF 首屏时间）。RUNBOOK 附录按下面的提纲写：

1. **Cloudflare 命名隧道**（Cloudflare Tunnel，免费；首选）：需要一个托管在 Cloudflare 的域名（eu.org 免费域名或便宜的付费域名）。`cloudflared tunnel create labtex` → 配置 `ingress: [{ hostname: tex.example, service: http://127.0.0.1:3001 }]` → systemd 跑 `cloudflared tunnel run`。cloudflared 在本机，core 的 `http.trustedProxies` 用缺省值即可（客户端地址在 `X-Forwarded-For` 里，§4.1）。Caddy 可以省掉（Cloudflare 终止 TLS）。上传上限 100 MB（`http.maxBodyBytes` 缺省值就是它）；空闲连接约 100 s 超时，SSE 25 s 心跳、WebSocket 20 s ping 已满足。大陆访问会两次跨境，慢；China Network 要 Enterprise 套餐加 ICP。
2. **为什么不能用 trycloudflare.com 快速隧道**：地址每次重启都变；**不支持 SSE**（我们的事件通道就是 SSE，`/api/events` 收不到任何事件）；并发上限 200；官方只建议测试用。
3. **Tailscale Funnel**（快速试用）：免费送 `机器名.tailnet名.ts.net` 的 HTTPS 地址，只能用 443 / 8443 / 10000 端口，带宽有不可调的上限，还是 beta，relay 不在大陆。`tailscale funnel 3001`，同样不需要 Caddy；tailscaled 在本机终止 TLS 再转给 core，`http.trustedProxies` 缺省即可。它是否写 `X-Forwarded-For` 为 **UNVERIFIED**：不写时所有人在 core 看来都是 127.0.0.1，登录限流会互相影响，只适合短期试用。
4. **frp 中转**（稳定兜底）：最便宜的香港小 VPS 只跑 frps 和 Caddy，编译仍在闲置机器上。跨境中转时 frpc 设 `transport.tcpMux = false`，或 `transport.protocol = "quic"` / `"kcp"`：默认的 tcpMux 把所有用户的 WS、SSE、PDF 塞进一条 TCP，丢一个包全组一起卡（latency-verify.md N10）；也可以改用 WireGuard + nftables DNAT 做四层转发（**UNVERIFIED**）。真实 IP：用 tcp 类型代理（Caddy 在 VPS 上终止 TLS，反代到 frps 的本机端口），字节原样转发，Caddy 写的 `X-Forwarded-For` 原样到达 core；core 看到的 socket 对端是本机的 frpc，所以 `trustedProxies` 缺省值仍然对。中转放大陆（同样要备案）优于放香港。RTT 是两段相加，吞吐取两段的较小值。
5. **公网 IPv6 直连**（补充入口）：DuckDNS 或 deSEC（dedyn.io）的免费 DDNS 名 + DNS 验证签证书，可以直连；但只有 IPv4 的网络（部分会场、酒店 Wi-Fi）连不上，IPv6 路径慢时 Happy Eyeballs 也不会回退，不能作唯一入口。

---

## 11. 工作包（先做 WP0，再并行做 WP1–WP10）

### 11.0 节奏与共同约束

```
第 0–1 天   WP0（1 个 agent）：依赖全装好、契约落盘、骨架和桩、UI 原件、测试夹具、最小 e2e harness → 合并后冻结契约
第 1–4 天   WP1 … WP10 并行（10 个 agent）。每个 WP 只用 WP0 的契约和假实现，彼此不需要沟通
第 4–5 天   集成：main.ts 早就 import 了真实现，各 WP 填好桩以后自动接上；集成者用 fake 和 worker 两种 runner 跑全量测试、
            全部 @integration e2e 和 smoke e2e，处理 docs/contract-changes.md
```

所有 WP 共同遵守：

- §2.2 的并行纪律（含第 9 条：UI 数值以 DESIGN.md 为准）；
- 只在自己的号段里加迁移；
- **并行阶段的验收**只要求 `npm test`（含 happy-dom 组件测试和 fakes）与 `npm run test:worker` 通过（标了 `skipIf` 的 texlive 测试除外）。各 WP 照样写自己的 e2e spec，但打 `@integration` 标签：它们依赖别的 WP 的真实界面（例如 WP7 的多人用例要 WP3 的 CollabSession 和 WP1 的登录页），并行阶段跑不起来，第 4–5 天由集成者统一运行，失败的回到对应 WP 修；
- 交付时附 `docs/wp/<WPn>.md`；
- 移植自 Overleaf 的文件，文件头要注明来源路径、commit `e039ad2` 和 AGPL-3.0。

### WP0 · 基础与契约（先行，单独完成）

- **拥有**：
  - 根目录的 `package.json`、`package-lock.json`、`Cargo.toml`、`Cargo.lock`、`tsconfig.base.json`、`tsconfig.json`、`tsconfig.tools.json`、`vitest.config.ts`、`labtex.dev.json`、`worker.dev.json`、`scripts/dev.mjs`、`scripts/precompress.mjs`（WP0.5）、`e2e/tsconfig.json`；不建 `rust-toolchain.toml`（§0.5 第 11 条）；
  - `packages/shared/src/**`（`latex/` 除外）；
  - `packages/server/src/{main.ts, contracts.ts, log.ts, config/, db/, http/, access/, events/, storage/, testing/, netq/}`；
  - `packages/web/{index.html, vite.config.ts, src/main.tsx, src/sw.ts, src/app/**}`；
  - `crates/labtex-worker/{Cargo.toml, src/protocol.rs}`、`fixtures/protocol/**`、`fixtures/tex/**`（§9.7）；
  - `e2e/harness/**` 的最小初版（交付后移交 WP10）；
  - 所有其他模块目录里的**初始桩文件**，交付后移交给对应 WP。
- **依赖**：无。
- **交付**：
  1. 第一步：请用户批准在沙箱外执行 `npm i` 和 `cargo fetch`。装齐 §1 的全部依赖（含 `lucide-react`、`@floating-ui/react-dom`，版本按 §1.1 第 4 条当天从 registry 选定），提交两个 lockfile。写好 §9.1 的全部 npm scripts。`packages/shared/package.json` 的 `exports` 为 `{".": "./src/index.ts", "./worker-protocol": "./src/worker-protocol.ts", "./latex": "./src/latex/index.ts"}`，并声明 `"sideEffects": false`。
  2. shared：§4.6、§4.7、§5.2、§5.3、§5.6、§6.2、§6.6、§8.11（colors）、§10.5（含 `SETTINGS_META`）原样落地。`permissions.ts` 提供矩阵和 `can()`（含 guest 与归档规则）；`paths.ts` 提供 `normalizePath()`、`validatePath()`、`isReservedPath(path, mainDir)`、`classifyFile(name, bytes)`；`sections.ts`（`extractSections`、`numberSections`，带单测；集成时加了同一次扫描的 `findAppendix`，§8.5）；`constants.ts`；`schemas.ts` 为每个 Api 键提供一个 zod schema。
  3. db：`0000-init.sql`（与 §3.3 逐字相同）、迁移器（字典序、每个文件一个事务、sha 校验）、`Db` 实现（prepared statement 缓存 500 条，`tx` 支持嵌套；库文件不存在时先以 0600 创建，§3.1）、`repos/messages.ts`（`MessageRepo` 全部方法，包括计数维护、`channel_id` 冗余列、附件绑定、nonce 幂等）、`schema.test.ts`（§9.8）。
  4. http：Hono app、`route()`（zod 校验、`perm` 声明、`HttpError` → §4.1 的错误格式）、CSRF 与 Origin 中间件、`session.ts`（`Sessions` 实现、LRU 同步失效、cookie 读写）、`range.ts`、静态托管与 SPA 回退、`/healthz`、SSE 路由；core 启动时 `process.umask(0o077)`。
  5. `AccessService`（完整实现，带缓存和 `invalidate`，含 `topicAccess`）、`access/redact.ts`（`redactMessage`）、`EventHub`（SSE、重放缓冲、按接收者 `redact`、`resync`、反压、`connectedUserIds`）、`config/`（启动配置、环境变量覆盖、`SettingsStore`）、`storage/`（`BlobStore`）。
  6. testing：`startTestServer`（§9.2，包括 `crash()`、`restart()`、`createChannel`）、`fakes.ts`（`FakeDocService` 带版本号，以及 `FakePresence`、`FakeCompile`、`FakeHistory`、`FakeChannels`、`FakeProjects`、`FakeComments`、`FakeCollabAdmin`）、`factories.ts`（直接插入 users 和 sessions）、权限表驱动测试框架（含 guest 一列）。
  7. worker 骨架：`Cargo.toml`（§1.3 的全部依赖），`protocol.rs`（与 TS 一一对应），`main.rs` 桩（`serve` 能启动，`/v1/health` 返回合法的 `WorkerHealth`，其余返回 501），协议往返测试。
  8. web：
     - router（§8.1 的全部路由，先指向桩页面）；
     - `api.ts`、`sse.ts`（`onServerEvent`、重连、`resync`）、`query.ts`、`contracts.ts`、`registry.ts`（含 `'pdf-toolbar-left'` 槽位和 `registerMenubarItem`）、`notify.ts`（§8.12）；
     - `anchors.ts`（`makeAnchor` 和 `resolveAnchor` 要真正实现并测试）、`testids.ts`、`FakeCollabSession`、`stores/session.ts`；
     - **UI 原件**（`app/ui/`，按 DESIGN §4.0、§4.4、§4.5、§4.11、§4.15、§4.16 实现，每个都有 happy-dom 渲染测试）：Button、IconButton（即 DESIGN 的 ToolbarButton，xs / sm / md）、Input、Badge、RoleBadge、Switch、SegmentedControl、Tabs、Avatar（按 `colorIndex` 着色，`data-ucolor`）、AvatarStack、PresenceBadge、Menu、Popover、HoverCard、Tooltip、Dialog（sm / md / lg，窄屏变底部弹层）、Toast、Spinner、Skeleton。各 WP 不再自己写这些组件。
     - `styles/tokens.css`：DESIGN §3.11 逐字落盘（§8.11）。
  9. `main.ts`：按 §2.3 的顺序 import 各模块的真实入口，这些入口此时还是桩。
  10. 最小 e2e harness（§9.6）：`e2e/harness/server.mjs`（只支持 fake runner）和 `global-setup.ts`（用 `factories` 插入 alice、bob、carol、一个 guest 并写 storageState），加一条打开 `/login` 的冒烟 spec。
- **验收**：
  - `npm run typecheck` 零错误；`cargo build --workspace --offline` 和 `cargo clippy -- -D warnings` 通过。
  - `npm test` 全绿，包括：
    - 迁移能在 `:memory:` 上跑通，§9.8 的约束测试全部通过；
    - `AccessService` 的表驱动测试覆盖每个 `ProjectAction × 4 种角色 × {显式, 频道派生, 管理员}`（再加 guest 无派生、归档只读），以及每个 `ChannelAction × 6 种身份`；
    - SSE 断线后带 `Last-Event-ID` 重连能补发，补发和实时推送走同一个 `redact`；缓冲溢出时发 `resync`；
    - 缺 CSRF 头返回 403；zod 校验失败返回 422；`Range: bytes=0-99` 返回 206；
    - `anchors.ts`：删光原文后返回 `detached: true`；撤销删除后锚点能恢复（在执行撤销的副本、其他实时副本和重新加载的文档上都成立，靠 `reattachCollapsedQuote`，§8.4）；
    - `fixtures/protocol` 能通过 zod 解析；
    - `tokens.css` 与 DESIGN §3.11 的代码块逐字一致；§8.11 的 grep 检查通过；`userHex` 与 `tokens.css` 的 `--lt-user-N` 一致；
    - UI 原件的渲染测试。
  - `cargo test -p labtex-worker protocol` 通过。
  - `node packages/server/src/main.ts --config labtex.dev.json`（runner = fake）能启动，`/healthz` 返回 200；`vite build` 通过；最小 harness 的冒烟 spec 通过。

### WP0.5 · 访问速度与公网部署的基础（集成者，2026-10-14 追加，已交付）

REQUIREMENTS「访问速度」和「部署目标补充」里分给集成者的部分，在 WP1–WP10 开工前落进 WP0 的路径；交付说明 `docs/wp/WP0.5-server.md`、`docs/wp/WP0.5-web.md`，契约偏离逐条在 `docs/contract-changes.md`（标题 "WP0.5 · …"）。

- **拥有**：同 WP0。
- **交付**：
  1. 连接质量契约 `shared/netq.ts`（§5.5）、`GET /api/admin/net`（#102）、`NetStatsService` 与 `server/src/netq/`（§2.3）；
  2. `http.trustedProxies` 与 `clientIp(c)` / `clientIpOf(req, config)`（§4.1、§10.4）；`http.maxBodyBytes` 与全局流式 `bodyLimit`，顺带修掉 @hono/node-server 的 keep-alive 断连（§4.1、§4.5）；
  3. `scripts/precompress.mjs` 与 `static.ts` 的预压缩变体（§8.9）；SSE 25 s 心跳核对无误（§5.6）；
  4. web：`app/net.ts` 与 `sse.ts` 的网络变化重连、40 s 看门狗（§5.6）；`stores/net.ts`、`netping.ts`、`ui/ConnectionIndicator`（WP3 挂载，DESIGN §4.17）；`CollabSession` 本地优先契约与 `FakeCollabSession` 的扩展（§5.5）；Query 缓存持久化 `query.ts` + `kv.ts`（§8.3）；应用外壳 Service Worker `src/sw.ts` + `app/sw/`（§8.9）；中文字体首帧后按平台加载（§1.4、DESIGN §3.7）；
  5. `y-indexeddb` 9.0.12 装进 `packages/web`（§1.4）。
- **验收**（已通过）：`npx tsc -b` 0 错误；`vitest --project shared --project server` 33 个文件 780 个用例；`vitest --project web` 43 个文件 285 个用例；私有 outDir 的 vite 构建；本机 Chrome 浏览器冒烟 16 项（入口 CSS 没有 Noto、首装不提示、断网出外壳、`/api` 直达、发版后"新版本可用 · 刷新"、新旧缓存并存）；`main.ts --config labtex.dev.json` 启动，`/healthz` 200。
- **留给 WP0 owner 的三件事**（contract-changes 标题 "WP0.5-docs · …"）已由开工前的把关（`docs/wp/WP0.5-gate.md`）做完：`ADMIN_SECTIONS` 加了 `'net'`；会话快照（§8.3，`verified`）；`--lt-z-toast` 改为 3500，`Toast.css` 用 `var(--lt-z-toast)`。

### WP1 · 认证、用户、邀请、管理

- **拥有**：`server/src/auth/**`、`web/src/features/auth/**`、`e2e/auth/**`、迁移 `01xx`。
- **依赖**：`Sessions`、`SettingsStore`、`AccessService`、`EventHub`；`ProjectService.addMember`、`ChannelService.addMember`、`ChannelService.postSystem`、`ChannelService.generalTopicId`、`CollabAdmin.disconnectSession` / `disconnectUser`（开发时都用 fakes）。
- **交付**：
  - §4.4 第 1–23、101 号端点；scrypt；登录限流和邀请 lookup 限流（内存滑动窗口）；`bootstrapIfEmpty`；注册与接受邀请流程（§4.2：次数的并发安全、guest、`colorIndex` 默认值）；用户的 `online` / `lastSeenAt`（读 `EventHub.connectedUserIds`），`user.presence` 事件。
  - Login、Invite、Settings、Admin 四个页面（DESIGN §2.1、§2.9），以及 `InviteDialog` / `InviteLinkSection`（DESIGN §2.8：生成链接、只显示一次、有效链接列表只能撤销或重新生成）。运行参数表单由 `SETTINGS_META` 生成，分区和 DESIGN §2.9 一致（编译 / 配额 / 历史与事件 / 站点），worker 启动配置只读展示；管理导航有"审计"（#23）；编译面板嵌入 WP9 导出的 `AdminCompilePanel`。`/settings` 含登录设备表（#7、#8）、个人词典管理（#9–11）、颜色选择、编辑器偏好（`EditorPrefs` 全部字段）、通知开关。
  - （2026-10-14 追加）管理页"网络"分节 `/admin/net`（DESIGN §2.9"网络"）：读 `GET /api/admin/net?windowMs`（#102），每人一行：往返 p50 / p95、PDF 下载速率 p50、样本数、最后一个样本的时间；可按列排序；时间窗口 1 小时 / 24 小时 / 7 天；页头说明阈值（良好 < 100 ms、一般 < 250 ms，与工作区连接质量指示同一套，取 `NET_RTT_GOOD_MS` / `NET_RTT_FAIR_MS`）和"数据只在内存里，core 重启后清空"。`'net'` 已在 `ADMIN_SECTIONS` 里（§8.1），WP1 的 `AdminPage` 的 switch 要有这个分支。
  - （2026-10-14 追加）登录限流和邀请 lookup 限流的键用 `clientIp(c)`（按 `http.trustedProxies` 解析出的真实客户端 IP，§4.1）加账号（lookup 只按 IP）；`Sessions.create(userId, { userAgent, ip: clientIp(c) })`，登录设备表显示这个地址。
- **验收**：
  - scrypt 往返；参数串格式正确；比较用 `timingSafeEqual`；第 11 次登录返回 429；lookup 第 31 次/分钟返回 429。
  - 邀请：
    - 过期、撤销、用满分别返回 410，`lookup` 给出 `reason`；无效邀请的 lookup 不返回目标名以外的信息；
    - token 只在创建响应里出现一次，库里只有 sha256；
    - 接受邀请幂等，并且不降级；
    - 用项目邀请注册后是 guest，`ProjectService.addMember` 以正确的角色被调用，**没有**被加入项目所在的频道；用站点邀请注册后是 member；
    - §9.5 第 16 条（并发 register）。
  - 注册不带 `colorIndex` 时取使用人数最少的色号，平局取最小。
  - 非管理员访问 `/api/admin/*` 返回 403；`PATCH /api/admin/settings` 按 `SETTINGS_META` 的范围校验并发出 `settings.updated`。
  - 退出后旧 cookie 立即返回 401（LRU 同步失效），并调用了 `disconnectSession`；禁用用户、改密、重置密码后，他的全部会话立即失效。
  - e2e（`@integration`）：引导邀请 → 注册管理员 → 生成项目邀请 → 第二个人注册后落在 `/p/:id`。
  - （2026-10-14 追加）真实 IP：用 `startTestServer({ http: { trustedProxies } })` 在真实 socket 上测——不可信对端带伪造的 `X-Forwarded-For` 时，限流仍按对端地址计；经可信代理时按 XFF 里的真实客户端分别计（两个客户端各自 10 次不互相影响，同一客户端第 11 次 429）；会话表里的 IP 是真实客户端。
  - （2026-10-14 追加）"网络"分节：非管理员 403；没有样本时显示空状态；窗口切换带正确的 `windowMs`；按列排序正确（null 排在最后）；`uncoveredRoutes(…, '/api/admin')` 自检时把 #102 列进 covered（它由 WP0 注册）。

### WP2 · 频道、话题、消息、附件、搜索、直播侧栏

- **拥有**：`server/src/channels/**`、`web/src/features/channels/**`、`e2e/channels/**`、迁移 `02xx`。
- **依赖**：`MessageRepo`、`AccessService`、`EventHub`、`BlobStore`、`PresenceService`（`/api/live`）、`HistoryService.ensureSnapshot`（fake）、`CommentService.createFromMessage`（fake）；web 的 `anchors.ts`、`registerEditorMenuItem`、`registerEditorExtension`、UI 原件。
- **交付**：
  - §4.4 第 25–47、89–96、98 号端点；`ChannelService` 实现（`addMember`、`generalTopicId`、`ensureProjectTopic`、`renameProjectTopic`、`moveProjectTopic`、`postSystem`、`upsertSystem`、`publishMessageUpdated`，以及集成时进契约的 `publishMessageCreated`，§2.3，D3）；建频道时同一事务建"一般"话题；所有消息响应和事件走 `redactMessage`；`typing` 事件；`topic.upsert` 在每条话题消息之后发。
  - web（规格见 DESIGN §2.2、§2.3、§4.1–4.9）：HomePage（最近会话表）、ChannelSidebar（三种状态、"正在编辑"区、频道列表、内置三个文件夹 tab）、TopicList、频道"全部消息"时间线（话题分段头）与单话题时间线、MessageList（气泡、分组、贴底状态机）、Composer（Markdown、KaTeX、@提及、回复、附件、锚点条、正在输入）、Search、ProjectChatPanel（`column` / `popout`，紧凑行）、QuoteToChannelDialog 与"发到频道"浮层按钮、AnchorQuoteCard（导出给 WP8）、系统 chip 与生命周期卡片、置顶条、右栏（频道信息 / 论文信息）、页边"来自频道"标记、加入频道确认框、通知提示条与 Toast 的接入（§8.12）、emoji 静态表。
  - （2026-10-14 追加）**悬停预取**（§8.13）：指针在论文话题条目或 LIVE 条目上停留 150 ms，预取这篇论文的 REST 查询（`qk.project`、`qk.compile`）并 `import()` 编辑器和 PDF 的 chunk；**绝不**在悬停时建 WebSocket、调 `openFile` 或 `createCollabSession`。频道页空闲时（`requestIdleCallback`）预取编辑器 chunk，`navigator.connection.saveData` 时不预取。
  - （2026-10-14 追加）**Query 缓存持久化**：在 `features/channels/index.ts` 顶层调 `registerPersistedQueryKeys([...])`，登记 `qk.channels()`、`['topics']`、`['recentTopics']`，以及最近 5 个话题的消息（`qk.messages(topicId)`，随最近会话表变化重新登记）；消息只持久化最新的一页（离开话题时用 `setQueryData` 把 infinite 数据裁到一页，别的页面下次进来再拉）。`qk.live()` 不存（hello 之后反正重拉）。`me`、`users`、`publicSettings` 在 `stores/session.ts`（WP0），由 WP0 的会话快照负责（§8.3），WP2 不重复存。
  - （2026-10-14 追加）**聊天附件**（§8.8）：粘贴或拖入的截图大于 1 MB 或长边大于 2560 px 时，客户端缩到长边 2560、编成 WebP q0.85，WebP 编不出来时改 JPEG；"原图"开关；blob URL 乐观预览加上传进度；IndexedDB 发件箱，失败按指数退避重试，刷新后继续，重试一律用同一个 `clientNonce`。
  - （2026-10-14 追加）**KaTeX 按需加载**：消息含 `$` 时才 `import('katex')`（§8.8），频道页的入口和常驻 chunk 里没有 KaTeX。
- **验收**：
  - 公开频道必须先加入才能发言；guest 不能加入；私有频道对非成员返回 404；论文话题对有项目角色的非频道成员可读写（`topicAccess`）；`before`、`after`、`around` 分页的边界正确（around 的前后条数按 §4.1）。
  - "全部消息"分页只走 `messages_channel`；话题换频道后（`moveProjectTopic`、#90）消息跟着走。
  - 未读数不计系统消息、计提升来的 quote 消息；`read.updated` 只推给本人。
  - 搜索中文子串：≥ 3 个字走 trigram，2 个字走 LIKE；批注线程的消息不出现在结果里；`topicId` 过滤；snippet 按 §11 WP2 下面的规则生成。
  - 带 quote 的消息要求发送者有 `project.read`；写消息前调了 `history.ensureSnapshot`，`anchor.sha` 有值。
  - 读者没有 `project.read` 时，quote 消息被裁剪（§9.2 的固定用例）。
  - `to-comment` 把消息的 `topic_id`、`channel_id` 置 NULL、`thread_id` 设为新线程，并留下 `moved_to_comment` 系统消息。
  - `upsertSystem` 同一个 key 调两次只有一行，并且第二次发的是 `message.updated`。
  - XSS：`<img src=x onerror=alert(1)>` 原样转义；KaTeX 用 §8.8 的选项，`\href{javascript:alert(1)}{x}` 不产生链接。
  - `clientNonce` 重复提交返回同一条消息；附件超过 24 h 未绑定会被 GC；附件下载的 `Content-Disposition` 按 §4.1，含引号和中文的文件名不报错；上传含控制字符的文件名返回 422。
  - **搜索 snippet**：`snippet(messages_fts, 0, char(1), char(2), '…', 16)` 取片段，整体做 HTML 转义，再把 `char(1)`、`char(2)` 分别换成 `<mark>`、`</mark>`。
  - e2e（`@integration`）见 §9.6。
  - （2026-10-14 追加）预取（假计时器）：悬停满 150 ms 只发出 REST 请求和 chunk 的 `import()`，没有 WebSocket，没有 `openFile` / `createCollabSession` 调用；划过（< 150 ms）什么都不做；`saveData` 时不做空闲预取。
  - （2026-10-14 追加）持久化：登记的键出现在快照里，`qk.messages` 只有一页；刷新后 `restoreQueryCache()` 返回 `'restored'`，频道列表在第一个请求回来之前就画出来；第一条 `hello` 之后这些条目被重拉。
  - （2026-10-14 追加）附件：3 MB 的 PNG 截图被缩成长边 ≤ 2560 的 WebP（`toBlob` 返回的不是 WebP 时是 JPEG）；勾"原图"时原样上传；断网时发送 → 刷新 → 联网后自动发出，服务端只有一条（同一个 `clientNonce`）。
  - （2026-10-14 追加）不含 `$` 的消息列表渲染时没有加载 KaTeX（`import('katex')` 未被调用）；`$x^2$` 照常渲染（e2e 见 §9.6）。

### WP3 · 项目、文件、协同（Hocuspocus）

- **拥有**：`server/src/projects/**`、`server/src/collab/**`、`web/src/features/projects/**`、`e2e/projects/**`、迁移 `03xx`。
- **依赖**：`AccessService`、`EventHub`、`Sessions`、`BlobStore`、`ChannelService.ensureProjectTopic` / `moveProjectTopic` / `postSystem`（fake）、`HistoryService.snapshot`（fake）、`CompileService.purge`（fake）、`SettingsStore`。
- **交付**：
  - §4.4 第 48–63、86、97、99 号端点；`DocService`、`PresenceService`、`CollabAdmin`、`attachCollab` 的实现（§5，含 `beforeHandleAwareness` 的校验、`presence.project` 的裁剪（集成后是 `access/redact.ts` 的唯一规则，`PresenceService.forViewer` 也用它，§5.7）、`project.settings` 事件）；
  - `channelId` 必填；PATCH `channelId` 在同一事务里调 `channels.moveProjectTopic`，然后 `access.invalidate({projectId})`，对失去派生角色的用户 `collab.disconnectUser`；改名发 `project_renamed`、归档发 `project_archived`；归档项目 collab 只读；
  - 保留名按 `<mainDir>` 判断（§3.4），改 `mainFileId` 冲突时 409；`limits.maxProjectMb` 在新建和上传时检查；
  - zip 导入导出（fflate，在 `worker_threads` 里做）。**zip 炸弹防护**：解压前读中央目录，文件条目 ≤ `limits.maxImportFiles`，目录条目、以及导入要建的文件夹行也各 ≤ `limits.maxImportFiles`（中央目录声明的记录数 > 2 × `maxImportFiles` 时不解析就拒绝；集成时更正：分别计数，否则 macOS 压缩包的目录条目会吃掉一半额度），声明的解压后总大小 ≤ 10 × `maxUploadMb`，单个条目 ≤ `maxUploadMb`，压缩比 > 100 的条目直接拒绝；中央目录可以伪造，所以解压过程中再按实际字节数累计检查，超限立即中止；`external attrs` 高 16 位的文件类型为 `0xA000`（符号链接）的条目一律拒绝；
  - 模板 `blank`、`article`、`article-zh`（`\documentclass{article}` / `\usepackage{amsmath}` / `\usepackage{graphicx}` / `\usepackage[UTF8]{ctex}` / `\begin{document}` … ；compiler 设为 xelatex；其余模板用 `compile.defaultCompiler`）；GC 任务（§3.4）。
  - **全项目搜索**（#97）：服务端对每个文本文件 `DocService.getText` 做字面子串查找（可选区分大小写），每项目最多 2000 条命中。v1 不支持正则：用户给的正则在 core 的单事件循环上有 ReDoS 风险（R1）。
  - **从附件加入论文**（#99）：附件的 blob 已在库里，直接建一个指向同一 blob 的文件行（二进制）或按文本解码写进 Y 文档（文本）。
  - web（规格见 DESIGN §2.4、§2.8、§2.11、§2.12）：ProjectListPage（全部 / 已归档 / 回收站）、新建和导入对话框、ProjectPage 布局（§8.2：rail、面板、编辑器、PDF、讨论栏；顶栏和菜单栏；窄屏只读模式）、FileTreePanel（拖拽移动、上传、改名、删除、presence 头像）、ProjectSearchPanel、`createCollabSession`（包括 `waitForSynced`、LRU 8、file awareness 的 `tabId`、`beforeunload` 拦截、离线横幅）、论文设置对话框、共享对话框（成员管理 + 嵌入 WP1 导出的 `InviteLinkSection`）。
  - （2026-10-14 追加）**本地优先协同**（§5.5）：每个 file provider 配 `IndexeddbPersistence('lt:<userId>:file:<fileId>')`；IndexedDB 有内容时 `openFile` 本地加载完就 resolve，`FileHandle.serverSynced` / `whenServerSynced()` 按更新后的 `app/contracts.ts` 实现；`project.removed` 时删掉该项目的库。`ProjectPage` 挂载时预取它的查询，并立即 `openFile(上次打开的文件)`（localStorage `lt.lastFile.<projectId>`，§8.13）。
  - （2026-10-14 追加）**网络韧性**：NetPing / NetPong 走 presence 文档的 Hocuspocus stateless 消息——客户端用 WP0 的 `createNetPinger`（按 `NET_PING_*` 间隔发，喂 `app/stores/net.ts`），服务端 `onStateless` 立即回 NetPong 再 `deps.netStats.record()`（§5.4）；`onNetworkChange` → `probe()` → 只有 probe 失败才重连（超时 max(5 s, 3 × RTO)），socket 没开时 `online` / `connection-change` 直接立即连；`useNet.setTransportUp(status !== 'offline')`；`HocuspocusProviderWebsocket` 的 `maxDelay: 8000`。
  - （2026-10-14 追加）**服务端连接参数**：crossws `idleTimeout: 20`（顶层选项，§5.1）；Hocuspocus `flushDelay: 0`，代码注释写明不许改成正数；`perMessageDeflate`（`threshold: 1024`、level 3、`serverNoContextTakeover`）可选，量过首次同步的收益后决定，结论写进交付说明（WP3 量过：首次同步小 2.2–2.4 倍，已开，§5.1）。
  - （2026-10-14 追加）工作区顶栏挂 `ConnectionIndicator`（在场头像组左边，DESIGN §4.17）。
- **验收**：
  - §9.2 的两个示例测试；§9.5 第 1–5、18 条。
  - 所有连接断开、文档卸载后重连，内容不变，且 `doc_state.text` 与 Y.Text 一致。
  - `getProjectSnapshot` 读到的是内存里比 DB 新的内容。
  - `replaceText` 之后，未改动区域的 RelativePosition 仍能解析回原处。
  - 写 `recent` 数组**不会**触发 `onProjectChanged`，改正文会。
  - 加载一个有 100 条 `doc_updates` 的文档后，日志行数不增加。
  - 空闲 120 s 连接不断；客户端拔网后，服务端 40 s 内清理连接（crossws `idleTimeout: 20`；原为 60 s，2026-10-14 收紧）。
  - `presence.project` 每个项目每秒最多 1 次；`pdfViewerCount` 按用户去重；awareness 里伪造别的项目的 `fileId` → 汇总里是 null；超过 4 KiB 的状态被丢弃。
  - 路径校验拒绝 `..`、`.labtex*`、`<mainDir>/output.*`；`maxProjectsPerUser = 1` 时第二个项目返回 `limit_reached`；guest 建项目返回 403。
  - 导入 fixture zip 再导出，得到相同的文件树；42.zip 式的嵌套炸弹和压缩比 > 100 的条目被拒，内存峰值 < 2 × `maxUploadMb`；带符号链接条目的 zip 被拒；同一张图片上传两次，`blobs` 里只有一行，文件权限 0440。
  - （2026-10-14 追加）本地优先：单测用注入的本地持久化替身（happy-dom 没有 IndexedDB，仓库里也没有 fake-indexeddb）断言"有本地副本时 `openFile` 不等 `synced` 就 resolve、`serverSynced` 只从 false 变 true 一次、同步前的本地编辑在连上后发出"；e2e（`@integration`，真 Chrome）：打开过的文件断网后刷新，编辑器直接显示本地内容；断网编辑 → 关标签页 → 联网重开 → 修改到了服务端；主动登出后 `lt:<userId>:*` 库被删，401 不删。
  - （2026-10-14 追加）NetPing：服务端对 presence 文档上的 ping 回 pong 并记样本（`fakeServices().netStats.recorded`），对 file 文档和非 ping 的 stateless 不回；只读连接也收到 pong。客户端（假计时器）：`online` 时先 probe，pong 按时回来就不重连，超时才重连；不在 `visibilitychange` 上重连。
  - （2026-10-14 追加）crossws 配置里 `idleTimeout` 是顶层的 20（不在 `serverOptions` 里）；Hocuspocus 配置里 `flushDelay` 是 0。

### WP4 · 编译服务（core 侧）

- **拥有**：`server/src/compile/**`、`packages/shared/src/latex/**`、迁移 `04xx`（含 `0400-compile-episodes.sql`，§6.13）。`fixtures/tex/**` 归 WP0，只读。
- **依赖**：`DocService`（`FakeDocService`）、`PresenceService`（fake）、`ProjectService.get`、`ChannelService.upsertSystem`（fake）、`EventHub`、`SettingsStore`、`BlobStore`、worker 协议（§6.6）。
- **交付**：
  - §6.1–§6.5、§6.12–§6.16 的 core 部分；§4.4 第 24、70–77 号端点；
  - 调度器的 chain、抢占门槛、format 独立槽位（§6.4）；`compile.state` 与 `onSnapshotTaken`（§6.5）；worker 不在线时的处理；
  - `worker-client.ts`：健康探测、`worker.status` 事件、取消；
  - `fake-worker.ts`：完整实现 §6.15 的规格（含 memoize 指令和 `Output written on` 行），用 TS 生成 PDF、log 和 synctex.gz；
  - 日志解析器移植；ctex 类和"可以用 pdflatex"的 info；`pageCount`；SyncTeX 解析与查询移植；编译失败卡片（`episodes.ts`，持久化，`recoveredBy`）；产物路径校验（§6.12）。
  - （2026-10-14 追加）**SyncTeX 预热**（§6.14）：构建定稿时如果 `presence.pdfViewerCount(projectId) > 0` 且有 `output.synctex.gz`，立即在 `worker_threads` 里解析进 LRU，不等第一次查询。
  - （2026-10-14 追加）**日志按需**（§6.13）：产物端点支持 `log.json?view=summary`（每条 `raw` 为空）和 `log.json?entry=<i>`（单条完整 `LogEntry`）；客户端只在有错误或警告、或日志面板打开时才取（WP9）。
- **验收**：
  - §9.3 的 S1–S21 和 autotrigger 用例；§9.5 第 6–12、17 条（第 12 条在没有 worker 二进制或 tectonic 缓存时 skip）。
  - `cacheKey` 的金标准值：与文件顺序无关；`engineImpl`、`rcHash`、`compiler`、`mainPath`、`shellEscape`、`includeOnly`、`memoize` 任一项变化都会让键变化。
  - 缓存命中排除 `oom`、`killed`、`output_too_large`、`memoize_externs`。
  - 日志解析通过移植的 Overleaf 测试日志，以及 tectonic 和 fake 的日志。
  - fake 与 tectonic 产物上的 SyncTeX 往返测试通过。
  - 产物响应头为 `immutable`，支持 Range；只保留最近 10 个构建；启动时清理孤儿 `.tmp` 目录；core 重启后失败期卡片仍原位更新。
  - （2026-10-14 追加）预热：`FakePresence` 报 `pdfViewerCount > 0` 时构建定稿后 LRU 里已有这个 buildId，随后的查询不再解析（spy）；为 0 时不预热；预热失败不影响查询。
  - （2026-10-14 追加）`?view=summary` 的条数和计数与完整 `log.json` 一致、`raw` 全为空；`?entry=<i>` 返回第 i 条，越界 404；各变体的 ETag 不同；路径校验与 §6.12 第 3 条相同。

### WP5 · 编译 worker（Rust）

- **拥有**：`crates/labtex-worker/**`（`Cargo.toml` 和 `src/protocol.rs` 除外）、`deploy/latexmkrc`、`scripts/warm-tectonic.mjs`。
- **依赖**：worker 协议（§6.6）、`fixtures/protocol`、`fixtures/tex`（WP0）。联调用 WP4 的 `worker-client.ts`；在此之前用 reqwest 自测。
- **交付**：
  - 子命令 `serve`、`selftest`（§10.1 的 8 项）、`fake-tex`（含 `--memoize-extract`），以及修复轮加的 `tectonic-argv`（只打印 tectonic 的沙箱 argv，`scripts/warm-tectonic.mjs` 用，§6.8）；axum 路由与 Bearer 校验、槽位与 409/503；
  - 同步与 aux-good（§6.7，含不跟随符号链接的全部规则、EPS 预转换、memoize 作业后抽取）；派生主文件（§6.8）；三个引擎和命令行（§6.8，shell-escape 默认 off）；bwrap 参数（§6.9，含 `XDG_CACHE_HOME`）；限制器与 `pre_exec`（§6.10）；格式缓存（§6.11，dump 的硬链接副本只含源文件）；
  - 产物收集与改名（含 aux、bbl）、日志粗扫、优雅退出（SIGTERM 时拒绝新作业，运行中的作业给 30 s，然后 kill）；
  - `crates/labtex-worker/PRODUCTION-CHECKLIST.md`：在 TeX Live 机器上要逐条验证的清单，见下。
  - （2026-10-14 追加）没有新增的延迟项，照 §6 实现。`selftest` 第 1 项要识别 Ubuntu 的 AppArmor 限制：bwrap 建不了 user namespace 且 `/proc/sys/kernel/apparmor_restrict_unprivileged_userns` 为 1 时，明确说出原因并打印给 `/usr/bin/bwrap` 装 AppArmor profile 的完整命令（§10.0、§10.1），以非 0 退出。
- **验收**：
  - §9.4 全部；`selftest` 在本机输出 `sandbox=bwrap`，在 `systemd-run --user --scope -p Delegate=yes` 下输出 `limiter=cgroup`。
  - 与 WP4 的 `worker-client.ts` 联调：§9.5 第 6–12 条在 `runner: 'worker'` 下同样通过（第 6–11、17 条在 `compile/worker-joint.test.ts`，第 12 条在 `compile/real-worker.test.ts`）。
  - （2026-10-14 追加）`selftest` 的 userns 检查可注入 proc 路径和 bwrap 的结果做单测：限制开着时输出含 AppArmor 的修复命令、退出码非 0；限制关着但 bwrap 失败时给出通用提示。
- **生产验证清单**（需要 TeX Live 2026，本机做不了；结果写进 `PRODUCTION-CHECKLIST.md`）：
  1. latexmk 的 `-pdflatex=` / `-xelatex=` / `-lualatex=` 拼写正确；
  2. mylatexformat dump 命令在 3 个样例上成功，`-fmt=preamble` 配 `TEXFORMATS=/fmt:` 能找到格式；
  3. xelatex 格式：`fixtures/tex/zh-ctex` 加两个组里真实的中文论文（共 3 个），带格式与不带格式的 PDF **逐页文本层一致**（`pdftotext` 比对），fast 耗时下降 ≥ 30%。通过后把 `compile.formatXelatex` 的默认值改为 true（走 `docs/contract-changes.md`）；
  4. `\includeonly` 命令行注入可用；先加载格式、再执行 `\includeonly{a}\input{main}` 能否工作——能的话 includeOnly 也用格式；
  5. memoize：派生主文件在 `\documentclass` 类名右花括号之后（同一行）注入 memoize（§6.8 第 1 条）对常见宏包组合（tikz、pgfplots、hyperref、beamer）是否安全；作业后 `memoize-extract.pl output` 抽出的 extern 下一次编译能被识别；memoize 被 dump 进 `preamble.fmt` 后是否正常；用户自带 `\usepackage{memoize}` 时照常出 PDF、作业后仍抽取（2026-10-19 生产机验证，见 PRODUCTION-CHECKLIST 第 5 条）；
  6. EPS：shell-escape 关着时，预转换出的 `<stem>-eps-converted-to.pdf` 能被 `\includegraphics{stem}` 直接用上（`fixtures/tex/eps`）；
  7. biber 在 256 MiB 的 `/tmp` 下正常；
  8. 字体：链上 `09-texlive.conf` 并预热后，selftest 第 6 项在 7 s 内完成（已定：2026-10-19 实测后从 3 s 改为 7 s）；
  9. TS 版 SyncTeX 与 `synctex` CLI 的金标准误差 ≤ 1 bp（这一条需要与 WP4 协作完成）。

### WP6 · Git 历史

- **拥有**：`server/src/history/**`、`web/src/features/history/**`、`e2e/history/**`、迁移 `06xx`。
- **依赖**：`DocService`（fake）、`EventHub`、`ChannelService.postSystem`、`ProjectService.topicIdOf`（fake）。
- **交付**：
  - §7 全部（含 git 子进程的全新环境、sha 校验、`anchor` 触发、`ensureSnapshot`、`sections`、`(createdAt, sha)` 游标）；§4.4 第 78–84、100 号端点，以及第 88 号端点的桩（返回 404）；集成时加了第 103 号（按 sha 取一个快照，深链一次往返）；
  - web（规格见 DESIGN §2.7）：HistoryPage（提交列表，显示作者和合著者头像、标签、触发类型图标、改动的节；"当前"条目的 [生成快照并比较]）、DiffView（`@codemirror/merge`，统一 / 并排；二进制显示大小变化）、RestoreDialog（恢复整个项目，或勾选部分文件）、下载某个版本的 zip。
  - （2026-10-14 追加）没有新增的延迟项。
- **验收**：
  - author 和 `Co-authored-by` 能通过 `%(trailers)` 读回；没有变化的 idle 快照不产生提交；idle 和 interval 计时器（fake timers）正确；`ensureSnapshot` 在 dirty 时打 `anchor` 快照、不 dirty 时直接返回 head。
  - 删除文件会产生 `D`；二进制文件往返一致（`oldSize`、`newSize` 正确）；diff 解析覆盖重命名和二进制；`sections` 对改了 §3.2 的提交给出 `["3.2 …"]`。
  - 恢复往返：改 → 快照 → 再改 → 恢复 → 文本相等，并且存在 `pre-restore` 提交。
  - 含空格、中文、引号的路径能正确提交和恢复；并发的 `snapshot` 被串行化；同一毫秒的两个提交分页不重不漏。
  - **环境隔离**：测试进程把 `HOME` 和 `XDG_CONFIG_HOME` 指到一个临时目录，在里面放恶意配置（`core.hooksPath`、`core.fsmonitor`、`alias`），再设 `GIT_DIR`、`GIT_CONFIG_PARAMETERS`，断言 git 子进程不受影响；不改宿主真实的 `~/.gitconfig`。
  - 以 `-` 开头或不是 40 位十六进制的 sha 返回 404。

### WP7 · 编辑器

- **拥有**：`web/src/features/editor/**`、`scripts/gen-grammar.mjs`、`e2e/editor/**`。
- **依赖**：`CollabSession`、`FileHandle`（用 `FakeCollabSession`）、`EditorBus` 契约、注册表、`anchors.ts`、`shared/sections.ts`、UI 原件。
- **交付**：§8.5；§5.3 的三层 presence 显示（大纲按 fileId 匹配、`\input`/`\include` 行挂人）、跟随状态机（following / paused / ended，`followPaused`）、最近插入淡色底（三档）；`createEditorBus`；`OutlinePanel`；拼写检查的界面（DESIGN §2.4）；编辑、插入、格式菜单项（`registerMenubarItem`）；字数统计。**第一天**先验证 awareness 里写 CSS 变量的颜色在 y-codemirror.next 0.3.6 下能生效（§5.3），不行就启用 `userHex` 退路并写进交付说明。（结果：能生效，不需要退路；远端光标最后由 labtex 自己画，§5.3 第 1 层、§8.5。）
  - （2026-10-14 追加）**拼写词典只在 Web Worker 里取**（§8.5）：`dictionary-en` 的 `.dic` 有 552 KB，只能由拼写 Worker 加载，绝不进编辑器 chunk。
  - （2026-10-14 追加）**延迟 e2e**（`@integration`、`@latency`，§9.6）：3000 行文档、3 个远端打字者持续输入时，本地按键到下一帧 p95 < 32 ms，用 `PerformanceEventTiming` 测。
- **验收**：
  - lezer-latex 能无错误地解析移植过来的 Overleaf 示例语料子集（≥ 10 个文件）。
  - outline 正确识别 `\part`、`\chapter`、`\section`、`\subsection`、`\subsubsection`（包括带星号的）及其行号和编号；两人在不同文件、行号重叠时，头像只挂在各自文件的节上。
  - RecentEdit 的突发合并（停顿 2 s 切分）；只给别人的条目画装饰，透明度按三档；`showRecentEdits = false` 时不画。
  - 跟随模式的状态机：本地输入进入 paused（`followPaused = true`，`following` 不变），点提示条恢复；对方断线 3 s 或按 Esc 进入 ended；对方 300 ms 内有输入时按光标居中，否则按 viewport 同步。
  - 拼写检查的文本段跳过命令、数学、注释和 CJK。
  - 只读时无法输入，但可以选中。
  - e2e（`@integration`）见 §9.6。
  - （2026-10-14 追加）构建产物里编辑器 chunk 不含词典（`dist/.vite/manifest.json` 里编辑器入口的依赖图没有 `.dic` / `dictionary-en`，词典只出现在 Worker 的 chunk 里）。
  - （2026-10-14 追加）`@latency` spec 通过（p95 < 32 ms），数值打印进测试输出。

### WP8 · 批注

- **拥有**：`server/src/comments/**`、`web/src/features/comments/**`、`e2e/comments/**`、迁移 `08xx`。
- **依赖**：`MessageRepo`、`AccessService`、`EventHub`、`DocService.onDocStored`、`ChannelService.postSystem` / `upsertSystem` / `publishMessageUpdated` / `publishMessageCreated`（集成时进契约，提升生成的 quote 消息经它发事件）、`ProjectService.topicIdOf`、`HistoryService.ensureSnapshot`；web 的 `anchors.ts`、`registerEditorExtension`、`EditorBus`、WP2 导出的 `AnchorQuoteCard`。
- **交付**：§4.4 第 64–69 号端点；`CommentService.createFromMessage`；`detach.ts`（§8.7：双向判定、按原文唯一匹配重挂、quote 消息的 `anchor_state`）；`comments_digest` 汇总；提升生成 quote 消息并维护 `promotedThread`；批注里的 @；正文旁的批注栏（编辑器扩展，挂进 `scrollDOM`）和 rail 面板 `ReviewPanel`、高亮装饰、"添加批注"浮动按钮（规格见 DESIGN §2.5、§4.10）。
  - （2026-10-14 追加）没有新增的延迟项。
- **验收**：
  - 权限矩阵：commenter 能建批注，但不能解决别人的；editor 能审核。
  - 线程消息写进同一张 `messages` 表（`thread_id`）；建线程时写了 `snapshot_sha`。
  - `promote` 生成一条 `kind='quote'` 的普通消息并回填 `promoted_message_id`（§9.5 第 19 条）。
  - `createFromMessage` 会移动消息，并设置 `origin_message_id`。
  - 非法的 base64 锚点返回 422。
  - 用 Y.Doc 单测：删光原文后被判为游离、撤销后清掉、剪切粘贴后重挂（§9.5 第 15 条）；quotedText 少于 8 个字符或出现两次时不重挂。
  - 同一个人 5 分钟内建 3 个批注 → 论文话题里只有一条 `comments_digest`，`count = 3`、`rev = 3`。
  - 批注里 @ 了没有 `comment.read` 的人 → 他收不到 `mention`，响应的 `ignoredMentions` 里有他。
  - `thread.upsert` 只发给项目受众。

### WP9 · PDF 与编译 UI

- **拥有**：`web/src/features/pdf/**`、`e2e/compile/**`。
- **依赖**：编译相关的端点与事件契约（含 `compile.state`、`project.settings`）、`EditorBus`（实现 `requestCompile` 和 `showInPdf` 并注册）、注册表、`CollabSession.presence` 与 `waitForSynced`、UI 原件。
- **交付**：§8.6（PdfToolbar 和其中的 CompileButton、编译菜单、includeOnly 勾选对话框与提示条、日志面板的中文提示、SyncTeX 胶囊、快捷键）；`AdminCompilePanel`（队列、worker 健康状况、限制器类型、worker 启动配置）。规格见 DESIGN §2.4、§2.6、§4.12–4.14。
  - （2026-10-14 追加）**PDF 加载**（§8.6）：首屏走 Range（首屏渲染保持 `disableAutoFetch: true`），首屏之后在空闲时调 `pdfDocument.getData()` 后台补齐；全应用只创建一次 `new PDFWorker({ port: new Worker(new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url), { type: 'module' }) })`，每次 `getDocument({ …, worker })` 传进去，销毁旧文档不会销毁它（latency-verify.md G7）。
  - （2026-10-14 追加）**下载速率**：测 PDF 的下载吞吐，`useNet.getState().setDlKbps(kbps)` 写进 `app/stores/net.ts`（随 NetPing 上报，管理页"网络"显示 p50）。
  - （2026-10-14 追加）**日志按需**：只在 `errors + warnings > 0` 或日志面板打开时取日志；列表用 `log.json?view=summary`，展开一条时取 `?entry=<i>`（§6.13）。
- **验收**：
  - 单测：滚动位置保存与恢复的计算；日志条目到 `bus.openFile` 的调用；SyncTeX 高亮矩形的坐标换算；编译按钮状态机（包括 waiting-sync 的超时、chain 的两段）；状态文字只由 `compile.state` 和 `BuildView` 决定。
  - e2e（fake runner，`@integration`）：
    - 编译后 canvas 可见，文本层里有 `labtex-fake`；
    - 一次手动编译先显示 fast 的结果，再被 full 替换；
    - "已过期"徽标；
    - 第二次构建后滚动位置误差在 ±20 px 内；
    - 点日志错误跳到对应行；
    - PDF 双击反查；
    - 第二个用户直接收到同一个构建（`compile.build`），只发生了 1 次编译；
    - 设置 includeOnly 后另一个用户的提示条出现。
  - （2026-10-14 追加）单测：首屏渲染之后（不是之前）在空闲回调里调了 `getData()`；所有 `getDocument` 调用传的是同一个 worker；`setDlKbps` 收到合理的值。e2e（`@integration`）：连续三次构建、旧文档在新文档首帧后销毁，第三次仍能加载（没有 "PDFWorker.create - the worker is being destroyed"）；没有错误和警告的构建不请求 `log.json`。

### WP10 · 部署、CLI、E2E 框架

- **拥有**：`deploy/**`（`latexmkrc` 除外）、`server/src/cli/**`、`playwright.config.ts`、`e2e/harness/**`（从 WP0 接手）、`e2e/smoke.spec.ts`、`scripts/ci.sh`、迁移 `10xx`。
- **依赖**：WP0 的 `Db`、`Sessions`、`BlobStore`；其他模块只通过 HTTP 使用。
- **交付**：
  - §10 的全部文件：两个 unit（core `UMask=0077`；worker 用 `TemporaryFileSystem=` 遮住数据目录，只绑回 `blobs/`、`builds/`）、Caddyfile、两份配置样例、`texlive.profile`、两个 Dockerfile、`compose.yaml`、`RUNBOOK.md`（安装（含 fontconfig 链接和 seed 预热）、升级、TeX Live 换版、备份恢复演练、常见故障）；
  - CLI：`admin:create`、`user:create`、`backup`、`verify`、`doctor`（含权限检查），另加了 `restore`、`backup:prune` 和全局选项（§10.6）；
  - Playwright harness（三种 runner、`freshServer()`、CLI 种子）；跨模块的 smoke spec；`ci.sh`。
  - （2026-10-14 追加）**部署主线改为香港三网精品回程**（§10.0，REQUIREMENTS「部署目标定稿」）。`deploy/RUNBOOK.md` 按这个顺序写：
    1. **选线验收**：连续三晚 20–23 点，从电信、联通、移动家宽，校园网，手机流量做 mtr / NextTrace 去程和回程（回程 AS 是 CN2 GIA AS4809/59.43、联通 9929/CUG、移动 CMI AS58453/58807），itdog TCPing，PDF 首屏时间；不达标就换；
    2. Debian 12/13 从零装到能用：系统软件（bubblewrap 版本，§10.1）、防火墙只开 TCP 22/80/443 + UDP 443、sysctl（`net.core.default_qdisc=fq`、`net.ipv4.tcp_congestion_control=bbr`、`net.ipv4.tcp_slow_start_after_idle=0`、`net.ipv4.tcp_notsent_lowat=16384`）、域名 A 记录、TeX Live full、node 与 worker、两个 systemd unit、Caddy 自动 HTTPS（HTTP/2 + HTTP/3；`trusted_proxies` 与 core 的 `http.trustedProxies` 保持一致）、建管理员（`bootstrapIfEmpty` 打印的链接或 `labtex admin:create`）、发第一条邀请链接；Ubuntu 24.04 放行 bwrap 的做法；
    3. 主机规格建议（§10.0 的表）；
    4. 备份到异地（学校机器或对象存储）与恢复演练；
    5. **迁移章**：备份 → 在完成 ICP 备案的大陆多线 BGP 主机上恢复 → 切 DNS（§10.7）；
    6. **附录"闲置机器 + 隧道"**：Cloudflare 命名隧道、Tailscale Funnel、frp（tcpMux 关或 quic），以及为什么 trycloudflare 快速隧道不能用（不支持 SSE）（§10.8）；每种都有从大陆测延迟和 PDF 速度的步骤。
  - （2026-10-14 追加）`deploy/core.example.json` 带 `"http": { "trustedProxies": ["127.0.0.1", "::1"], "maxBodyBytes": 104857600 }`；RUNBOOK 写明 `/sw.js` 和 `index.html` 不得被 Caddy / CDN 长缓存、Service Worker 只在 HTTPS 下注册、`maxBodyBytes` 不超过入口上限（§10.1、§10.4）。
  - （2026-10-14 追加）**CI**（`scripts/ci.sh`）：`build:web` 已含预压缩；**体积预算**按 `.br` 大小检查——入口 JS ≤ 120 KB、入口 CSS ≤ 70 KB、编辑器 chunk ≤ 300 KB、PDF chunk（不含 pdf.worker）≤ 180 KB（2026-10-18 集成者决定，原为 150 KB：`PDFViewer` 加 pdf.js 核心压缩后约 150 KB，减不下来），每次打印实际值。口径（D1，`server/src/cli/bundle-budget.ts`）：一个 feature 行 = 它的入口模块的静态 import 闭包 + 它自己目录下的懒加载 chunk + 它懒加载的库 chunk，减去入口已有的 chunk，pdf.worker 不计；PDF 懒加载、只在有编辑器时才加载的 CodeMirror chunk（只含 `@codemirror/*` 及其依赖）记在编辑器那一行（编辑器那一行没有它时由它计入），不计入 PDF；PDF 一行计入的 chunk 里不许有 `@codemirror/*`。WP0.5 修完字体之后入口 JS 是 br 90 541 B、入口 CSS 是 br 5 203 B（§8.9）；某项在 WP7 / WP9 交付后仍达不到时，把实际值和原因记进交付说明和 contract-changes，**不要悄悄放宽**预算。**延迟回归**：`latency.spec.ts`，两个浏览器 A → B 按键可见 p95 < 50 ms（localhost，§9.6）。
- **验收**：
  - 本机 `labtex doctor` 全部通过（worker engine = tectonic）。
  - `labtex backup` 产出的库执行 `PRAGMA integrity_check` 返回 `ok`；`labtex verify` 在造好的数据上通过。
  - Playwright 第一天就能驱动本机 Chrome 150 headless 打开 `/login`。
  - 集成之后，`smoke.spec.ts` 在 `fake` 和 `worker` 两种 runner 下都全绿。
  - 配置样例能通过 core 和 worker 的配置校验。
  - Dockerfile 列为 **UNVERIFIED**，并在 RUNBOOK 里写明需要在有 docker 的机器上执行的验证步骤。
  - （2026-10-14 追加）RUNBOOK 覆盖上面 6 部分，验收步骤可照做；`core.example.json`（含 `http`）和 `worker.example.json` 能通过两边的配置校验；Caddyfile 用 `caddy validate` 校验通过（本机有 caddy 时；没有就列为 **UNVERIFIED**）。
  - （2026-10-14 追加）`npm run ci` 打印四项体积的实际值并在超预算时失败；`latency.spec.ts` 在 fake runner 下通过（p95 < 50 ms），数值打印进 CI 日志。

---

## 12. 风险与开放问题

### 12.1 风险

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | core 是单个事件循环：同步 SQLite 写入（每个 Yjs update 一次 `doc_updates` 插入）、大日志解析、zip 打包都可能阻塞它 | 所有人的编辑延迟抖动 | 日志 > 1 MiB、synctex > 2 MiB、zip 一律放进 `worker_threads`；TeX 作业和文件同步都在 Rust worker 里，不占事件循环；`doc_updates` 峰值约 50 人 × 5 次/s = 250 条/s，WAL 下是微秒级单条插入（**UNVERIFIED**，WP3 压测：1000 条/s 持续 60 s，`performance.eventLoopUtilization()` 的 p99 延迟 < 50 ms） |
| R2 | `node:sqlite` 在 Node 24 里还是 Release Candidate（robust 提案引用的文档说 24.15 起为 RC） | API 可能变化 | 只在 `db/db.ts` 一个文件里调用它；万一要换成 `better-sqlite3`，只改这一个文件 |
| R3 | 我们绕过 Hocuspocus 的 `Server` 类，自己用 crossws 接线 | 空闲超时、心跳行为可能和官方不一致 | 照抄 `Server.ts` 的接线，包括 pong → `touch()`；WP3 的验收覆盖"空闲 120 s 不断线"和"拔网后 40 s 内清理"（crossws `idleTimeout: 20`，§5.1）；备选方案：内部端口起官方 `Server`，转发 socket（§5.1） |
| R4 | **本机没有 TeX Live**：latexmk 命令行、mylatexformat、`TEXFORMATS` 末尾冒号、`\includeonly` 注入、memoize 注入与作业后抽取、EPS 预转换、fontconfig 预热全部 **UNVERIFIED** | 生产编译出问题 | `plan()` 是纯函数，做黄金测试；格式缓存出错会静默回退，full 默认不用格式；WP5 的生产验证清单（§11 WP5）；上线前在装了 TeX Live 的机器上跑一遍 `#[ignore]` 测试 |
| R5 | bwrap 需要非特权 user namespace：Ubuntu 23.10+ 默认用 AppArmor 限制，Docker 默认 seccomp 也会拦（**UNVERIFIED**） | worker 起不来 | 推荐 systemd 裸机部署（与本机验证路径一致）；`selftest` 在 `ExecStartPre` 里明确报错并给出修复建议，**绝不**静默退回无沙箱 |
| R6 | tectonic 与生产差别大：LaTeX 内核较旧（`LaTeX2e <2021-11-15>`），只有 XeTeX，首次预热要联网约 6 分钟 | 本机的真实编译测试代表不了生产 | 本机测试只断言结构（有 PDF、日志能解析、SyncTeX 能往返），不比较字节；需要逐字节比较的测试只用 fake |
| R7 | 两种语言之间的协议漂移 | worker 和 core 对不上 | `protocol` 版本号；`fixtures/protocol` 由 WP0 冻结，两边都做契约测试；Rust 侧 `deny_unknown_fields`；smoke e2e 用 `worker` runner 跑 |
| R8 | 共享目录的权限配错（blobs 0440、builds 2770；core UMask 0077、worker UMask 0007） | worker 读不到输入、core 定稿失败，或者反过来 worker 能读到 `labtex.db` | `selftest` 实际读一个探针 blob、在 builds 里写一个文件，并确认读不到 `labtex.db` 和 `git/`；`labtex doctor` 也检查；worker unit 另用 `TemporaryFileSystem=` 遮住数据目录、只绑回 `blobs/`（只读）和 `builds/`，上线时 RUNBOOK 2.14 用 `nsenter` 查；RUNBOOK 写明目录权限 |
| R9 | 格式缓存可能"静默错误"：有副作用的导言区（加载时写文件、minitoc、`\AtBeginDocument` 里做文件 IO）不报错，但输出不对 | 预览和最终结果不一致 | 默认只在 fast 阶段用格式，background 和手动 full 都用正常导言区；项目级开关；xelatex 默认关；`compiles.format_state` 记录每次的状态，便于排查 |
| R10 | SSE 在 HTTP/1.1 下每个来源只有 6 条连接 | 开发时开超过 5 个标签页会卡 | 生产经 Caddy 走 HTTP/2；开发文档写明；需要时第二阶段再做 BroadcastChannel 选主 |
| R11 | Yjs `gc: true` 加上整篇恢复，可能让批注大量变成游离 | 批注错位 | `replaceText` 逐行 diff，每段改动单独删+插，未改动的行保留原 item（光标、批注锚点、最近插入标记不动）；游离批注保留 `quotedText` 和 `lineHint`，editor 可以重新锚定 |
| R12 | 沙箱里 npm 和 cargo 的 registry 可能连不上（REQUIREMENTS 已注明） | WP0 装不了依赖 | WP0 第一步就请用户批准在沙箱外执行 `npm i` 和 `cargo fetch`；装好后提交 lockfile，其他 WP 不再装依赖 |
| R13 | 安全：内核漏洞导致沙箱逃逸；沙箱里建的符号链接被 worker 跟随；pdf.js 漏洞；上传 SVG/HTML 导致 XSS；zip 炸弹 | 服务器或账号被攻破 | worker 用单独的 Unix 用户，靠文件权限加 unit 的 `TemporaryFileSystem=`（数据目录里只绑回 `blobs/`、`builds/`）读不到 `labtex.db`；`--disable-userns`、`--cap-drop ALL`、断网；shell-escape 默认 **off**，`restricted` 是项目选项，`full` 要 owner 和管理员两道开关；worker 在沙箱外的文件操作一律不跟随符号链接（§6.7）；用户上传的内容统一加 `Content-Disposition: attachment` 和 `CSP: sandbox`；pdf.js 及时升级（6.x 已去掉基于 eval 的字形编译，没有 `isEvalSupported` 开关）；markdown 设 `html: false`，KaTeX `trust: false`；zip 导入按中央目录和实际字节双重限额 |
| R14 | Playwright 1.64 与 Chrome 150 的 CDP 兼容性；TypeScript 7.0 的选项兼容性（都是 **UNVERIFIED**） | e2e 或 typecheck 跑不起来 | WP10 和 WP0 第一天确认；退路分别是本机 Firefox 和 `typescript@6.0.3` |
| R15 | biber 是 PAR 打包的程序，每次都要往 `/tmp` 解包（可能 > 100 MB，**UNVERIFIED**） | 用 biblatex 的项目编译失败或变慢 | `tmpMb` 管理员可调；列入 WP5 的生产验证清单 |
| R16 | `recent` 数组让文档体积变大 | 首次同步变慢 | 最多 500 条，加载时修剪过期条目；必要时改成独立的 `recent:<fileId>` 文档 |
| R17 | 单机扩展上限 | 超过约 50 人同时编辑，或者编译排队过长 | worker 是独立进程，协议带版本号；要上第二台编译机时，给协议加 blob 拉取和产物上传（参考 robust §6.3）即可，core 的调度器不用改 |
| R18 | 跨境线路（2026-10-14 追加）：香港精品回程晚高峰仍可能劣化；商家可能悄悄换回程；精品带宽窄 | 编辑和聊天卡顿、PDF 慢 | 选线前三晚实测、按月购买（§10.0）；管理页"网络"分节长期看每人的 p50 / p95（#102）；应用侧的本地优先、断线快速重连、预取、预压缩、字体不阻塞首屏都与线路无关（§5.5、§8.9、§8.13）；能备案时迁大陆（§10.7） |
| R19 | 本地副本（2026-10-14 追加）：y-indexeddb 和 Query 快照把论文内容留在浏览器里；公共电脑上忘了登出；浏览器存储被清或配额不足 | 内容残留；离线修改丢失 | 库名按用户分开；主动登出删 `lt:<userId>:*`，项目被删或权限收回时删该项目的库（§5.5）；401 不删（可能有未同步修改）；离线横幅和 `beforeunload` 提示未同步的修改；存储失败时退化为纯在线 |
| R20 | Service Worker（2026-10-14 追加）：缓存的外壳引用已删除的旧 chunk；Caddy / CDN 误把 `/sw.js` 长缓存，用户收不到新版 | 页面白屏或卡在旧版 | 新版整套预缓存、保留上一版缓存、导航只比较不写回（§8.9）；`vite:preloadError` 重新加载一次；`/sw.js`、`index.html` 由 core 发 `no-cache`，RUNBOOK 写明代理不得覆盖（§10.1）；SW 从不拦 `/api`、`/collab` |

### 12.2 开放问题（需要用户拍板；括号里是本文的默认做法）

| # | 问题 | 默认 |
|---|---|---|
| Q1 | 频道成员对频道里的论文默认是 editor 吗？ | 是（`channel_role = 'editor'`），只有 owner 可以改；对应"从频道打开文章开始编辑"。影响面由 Q13 的 guest 和"公开频道显式加入"收住 |
| Q2 | 要不要第二台编译机？ | v1 不要；协议预留了扩展点（R17） |
| Q3 | 要不要邮件或桌面通知？ | v1 做浏览器内通知（§8.12：被 @ 时的 Notification、应用内 Toast、标题未读数），不做邮件（机器上没有 SMTP） |
| Q4 | `git push` 推回来的内容如何合并进正在编辑的 Yjs 文档？ | 已定（第二阶段）：三方合并（base = 推送基于的版本，live = 实时文档，theirs = 推送的版本），按行合并，冲突就整个拒绝并让推送的人先 pull；写入用 `replaceTextIf`，不覆盖并发的输入（§7.6） |
| Q5 | 修订模式（track changes） | 按 REQUIREMENTS，第一版不做 |
| Q6 | 组里中文论文（ctex + xelatex）占多大比例？ | 中文模板已改成 `article` + `\usepackage{ctex}`，可以预编译导言区；`formatXelatex` 默认关，WP5 清单第 3 条按"逐页文本一致、fast 提速 ≥ 30%"验证通过后改为默认开。`ctexart` 等文档类仍不能预编译，日志里提示改写法 |
| Q7 | 移动端做到什么程度？ | 频道页做响应式；论文在手机上只读，只有 PDF 和讨论两个 tab（DESIGN §2.10）。批注列表、大纲、带他人光标的只读源码视图放到 v2——它们要在手机上加载 CM6 和 Hocuspocus |
| Q8 | 要不要"编辑会话"卡片（buzz 调研 §5.3）？ | v1 不做，只做编译失败卡片 |
| Q9 | 输入框 Enter 发送还是 Ctrl+Enter 发送？ | 默认 Enter 发送，每个人可以在偏好里改（`EditorPrefs.sendOnEnter`） |
| Q10 | 允不允许 `full` shell-escape（minted 和部分 gnuplot 用法需要）？ | 默认不允许；管理员打开 `allowFullShellEscape` 之后，项目 owner 才能按项目打开 |
| Q11 | 一个实例服务多个课题组吗？ | 不，一个实例就是一个组，没有 tenant 概念 |
| Q12 | 要不要 Web Push（Service Worker + VAPID，标签页关掉也能收到通知）？ | v1 不做。它要求服务器能访问浏览器厂商的推送服务（FCM、Mozilla autopush 等），组里服务器的出网情况 **UNVERIFIED** |
| Q13 | 经项目或频道邀请注册的组外人员是不是 guest（不能自己加入公开频道、没有频道派生角色、不能建频道和项目）？ | 是（§4.3）。备选是"只有站点邀请能注册"，那样外部审稿人必须先找管理员要站点邀请 |
| Q14 | 历史里"查看这个版本的 PDF"要不要做？ | v1 不做（要编译旧快照，会占编译资源，而且旧快照不在热目录里）；可以下载这个版本的 zip 自己编 |

---

## 附录 A · 许可证登记（要移植**代码**的来源）

| 来源 | 许可 | 移植内容 | 落点 |
|---|---|---|---|
| Overleaf（`overleaf/overleaf` @ `e039ad2`，2026-09-17） | **AGPL-3.0** | `lezer-latex/{latex.grammar,tokens.mjs}`、`lezer-bibtex/*`、`utils/tree-operations/outline.ts` 及其依赖、`languages/latex/{close-bracket-config,completions/*}`、`ide/log-parser/{latex,bib}-log-parser.ts` 及测试日志、`review-panel/utils/position-items.ts` 的算法、拼写检查取文本段的思路 | `web/src/features/{editor,comments}/**`、`shared/src/latex/**` |
| synctex（`synctex_parser.c`，SyncTeX 发行版） | — | 不移植代码：`server/src/compile/synctex/parse.ts` 按 synctex(5) 的格式和它的单位换算独立实现（原计划移植的 synctex-js 离线拿不到，WP4） | — |
| Hocuspocus（`ueberdosis/hocuspocus` @ `bd288a4`） | MIT | `Server.ts` 里的 crossws 接线（十几行） | `server/src/collab/hocuspocus.ts` |
| Telegram Web A（`Ajaxy/telegram-tt` @ `090e38f`） | GPL-3.0 | 只有在移植 `groupMessages.ts` 的分组判断时才涉及；移植的文件保留 GPL-3.0 声明。GPLv3 §13 允许与 AGPLv3 代码组合 | `web/src/features/channels/grouping.ts`（可选） |
| mylatexformat | LPPL-1.3 | 不移植，只在运行时作为 TeX 宏包使用 | — |
| Twitch、Zulip、Buzz、t.me、Overleaf 的 CSS | — | **只借数值**（色值、尺寸、时长），不复制代码、logo、品牌名和专有字体 | `tokens.css` |

**结论**：前端 bundle 和服务端都移植了 AGPL-3.0 代码，所以仓库整体按 **AGPL-3.0-or-later** 授权。REQUIREMENTS 已确认组内自用可以接受；以后如果对组外提供服务，需要公开源码。字体只用 OFL-1.1 的 Inter、JetBrains Mono、Noto Sans SC（自托管），不用 Monaco 等专有字体。

## 附录 B · UNVERIFIED 汇总

1. TeX Live 相关的全部命令行和环境变量（§6.8、§6.9 的 texlive 部分、§6.11 的 dump 命令）：latexmk `-xelatex=` / `-lualatex=` 的拼写、`TEXFORMATS` 末尾冒号、`pdftex -ini "&pdflatex" mylatexformat.ltx` 的形式、`\includeonly` 命令行注入、memoize-extract 是否在 restricted 白名单里、biber 在 256 MiB `/tmp` 下是否正常。（已验证：`shell_escape` 环境变量生效（WP5）；本机 scheme-basic 上 pdflatex 的 fast / full 命令行、EPS 预转换、bibtex，以及经浏览器的错误行和 SyncTeX 双向跳转（2026-10-18 集成，e2e `texlive` runner）。）
2. TS 版 SyncTeX 与官方 CLI 的一致性（§6.14）。
3. Docker 镜像构建、`texlive/texlive:latest` 是否为 scheme-full、bwrap 在容器里能否运行（§10.2）；TeX Live full 的磁盘占用（约 8 GB，是估算）。
4. bwrap 的最低版本 0.11（§1.6）；Ubuntu AppArmor 对非特权 userns 的限制（R5）。
5. TypeScript 7.0 的选项兼容性；Playwright 1.64 与 Chrome 150（R14）。
6. Vite 代理是否会缓冲 SSE（§8.9）。
7. `node:sqlite` 在 Node 24 中的稳定级别（R2）；`doc_updates` 写入的性能目标（R1）。
8. ~~y-codemirror.next 0.3.6 的默认光标标签行为，以及是否已有 `cm-ySelectionLayer`~~：WP7 已核对（没有 `cm-ySelectionLayer`），远端光标改由 labtex 自己画（§0.5 第 7 条、§5.3）。
9. ~~`@fontsource/noto-sans-sc` 是否按 `unicode-range` 分片（§1.4）~~：WP0 已核实（每个字重约 100 片）。（用户色的对比度已在 DESIGN §3.4 逐个算过，不再是 UNVERIFIED。）
10. 用户 cgroup 之外的 `systemd-run` 模式下，被 SIGKILL 的作业是不是 OOM 导致的，无法区分（§6.10）。
11. ~~y-codemirror.next 0.3.6 是否把 awareness 的 `color`、`colorLight` 原样写进 inline style；`beforeHandleAwareness` 里删除状态条目是否生效~~：WP7、WP3 已核实，两者都成立（§5.3、§5.4）。
12. ~~memoize：在 `\documentclass` 类名右花括号之后注入是否安全、`extract=no` 加外部抽取能否被识别、被 dump 进格式后是否正常（§6.8、§6.11）；EPS 预转换的产物能否被 epstopdf 包直接用上（§6.7）~~：2026-10-19 生产机已核实，注入方式按实测改了（§6.8 第 1 条，PRODUCTION-CHECKLIST 第 5、6 条）。
13. 先加载格式再执行 `\includeonly{…}\input{…}` 能否工作（§6.8）；xelatex 格式对中文论文的提速幅度（WP5 清单第 3 条）。
14. 链上 `09-texlive.conf` 并预热 seed 后，xelatex / lualatex 按名找字体的耗时阈值 3 s（§10.1 selftest 第 6 项）。
15. ~~`lucide-react`、`@floating-ui/react-dom` 的版本号~~：WP0 已定为 1.57.0、2.1.9（§1.4）。
16. Hono 是否把路径参数里的 `%2F` 解码成 `/`（§6.12；校验不依赖它）。
17. Web Push 所需的出网条件（§12.2 Q12）。
18. Debian 12 / 13 源里 bubblewrap 的版本是否满足 ≥ 0.11（§10.1；预计 Debian 13 够、Debian 12 不够）。
19. Tailscale Funnel 是否给源站写 `X-Forwarded-For`；WireGuard + nftables DNAT 四层转发的做法（§10.8）。
20. ~~WebSocket `perMessageDeflate` 对首次同步大文档的实际收益~~：WP3 量过，首次同步小 2.2–2.4 倍，已开（§5.1）。经 Caddy 的 101 带不带 `permessage-deflate` 要上线时查（RUNBOOK 2.10）。
21. Safari 的 `canvas.toBlob('image/webp')` 是否回落成 PNG（§8.8，所以要有 JPEG 回退）。
22. 晚高峰"丢包 > 0.5% 或抖动 > 50 ms 就换线路"的阈值、精品回程的毫秒数（§10.0；latency-verify.md 第三节，商家数字）。

## 附录 C · 来源

- 本仓库：`docs/REQUIREMENTS.md`。三份架构提案、产品调研（Overleaf、Telegram、Twitch、Buzz/Zulip）、访问速度调研与核验（N1–N15、C1–C18、G1–G18）、各工作包交付说明和契约变更日志是开发过程记录，没有公开，结论已并入本文。
- 本机实测（2026-10-14，脚本在 scratchpad）：
  - `final/000-init.sql` 与 `final/test-schema.mjs`：初版 schema 与 32 项约束测试；`fix2/extract.mjs`、`fix2/test-schema.mjs`：从本文抽出修订后的 SQL 并跑 52 项约束测试；
  - `cgdeleg.sh`：cgroup v2 委派；
  - `finalcheck/`：§6.9 的 bwrap 参数配 tectonic；
  - bwrap 的 `--disable-userns`、`--size` 顺序、`oom_score_adj` 单项测试。
- Overleaf 源码（只读浅克隆，`e039ad2`）：
  - `services/clsi/app/js/{LatexRunner,CompileManager,ResourceStateManager}.js`、`services/clsi/config/settings.defaults.cjs`；
  - `services/web/frontend/js/ide/log-parser/latex-log-parser.ts`（`LOG_WRAP_LIMIT = 79`）；
  - `services/web/frontend/js/features/pdf-preview/util/compiler.ts`（2500 / 5000 ms）；
  - 以及 Overleaf 界面调研引用的各文件。
- Hocuspocus 源码 @ `bd288a4`（4.7.1）：`packages/server/src/{Server,Hocuspocus,MessageReceiver,types,DirectConnection}.ts`、`packages/provider/src/HocuspocusProvider.ts`。
- y-codemirror.next 源码（main 分支）：`src/y-remote-selections.js`。
- 版本号：`registry.npmjs.org/<pkg>/latest`（三份提案与本文在 2026-10-14 读取；本文复核了 `react-resizable-panels`、`@tanstack/react-query`、`wouter`、`@fontsource/noto-sans-sc`）；`crates.io/api/v1/crates?ids[]=…` 和 `/crates/<name>/versions`（tokio、axum、serde、serde_json、libc、sha2、flate2、regex、tracing、tracing-subscriber、anyhow、thiserror、tempfile、reqwest）。
- mylatexformat：[CTAN 包页](https://ctan.org/pkg/mylatexformat)、[README](https://tug.ctan.org/macros/latex/contrib/mylatexformat/README)。
- LaTeX-Workshop：[synctexjs.ts](https://raw.githubusercontent.com/James-Yu/LaTeX-Workshop/master/src/locate/synctex/synctexjs.ts)（MIT 头）。原计划移植它；实现时离线拿不到源码，SyncTeX 解析器按格式独立实现（§6.14）。

## 附录 D · DESIGN 元素 → 契约

DESIGN.md 里每个需要服务端数据的界面元素，在这里对上数据来源和负责的 WP。找不到的元素不实现（§2.2 第 9 条）。纯前端状态（折叠、尺寸、草稿、主题）不列。

| DESIGN 章节 | 元素 | 数据来源（字段 / 端点 / 事件） | WP |
|---|---|---|---|
| §2.1 | 登录页组名 | `GET /api/public/info`（#101）← `settings.site.groupName` | WP1 |
| §2.1 | 邀请落地页：邀请人、目标、频道、成员数、角色、过期、剩余次数、"你已经是成员" / "角色低于邀请"、[打开论文] | `GET /api/invites/lookup/:token`（#16）→ `InviteLookup`（`myCurrentRole` 对比 `role`；`targetId`） | WP1 |
| §2.1 | 注册时选颜色（预选组里用的人最少的色号） | 预选 `InviteLookup.suggestedColorIndex`（服务端用注册的同一条 `pickColorIndex` 规则算）；`POST /api/auth/register {colorIndex}`，不传时服务端按同一规则分配 | WP1 |
| §2.2 | 左栏组名 | `PublicSettings.site.groupName` | WP2 |
| §2.2 | "正在编辑"区（LIVE 条目、人数、mini 头像、节编号） | `GET /api/live`（#47）+ `presence.project`（`users[].section.number`、`lastInputAt`、`userCount`） | WP2（数据 WP3） |
| §2.2 | 频道条目（时间、最近 3 个话题、未读、@、"1 篇在写"） | `Channel.lastMessageAt`、`recentTopics`、`unread`、`mentions`、`liveProjectIds` | WP2 |
| §2.2 | 文件夹 tab：全部 / 未读 / @我 | `Channel.unread`、`Channel.mentions` | WP2 |
| §2.2 | 底部当前用户的在线点 | `UserSummary.online`、`user.presence` | WP1 / WP2 |
| §2.2 | 话题面板：一般、论文、讨论、已解决、已关闭分组 | `Topic.kind`、`resolved`、`closed`；`GET /api/channels/:id/topics`（#34） | WP2 |
| §2.2 | 话题条目第二行"✎ 张三 §3.2" / "正在输入" | `presence.project`、`typing` 事件 | WP2 |
| §2.2 | 首页最近会话表 | `GET /api/topics/recent`（#94）：`participantIds`、`participated`、`compileStatus` | WP2 |
| §2.2 | 通知权限提示条、通知 Toast、标题未读数 | `mention` 事件、`Channel.notify`；`app/notify.ts`（§8.12） | WP0 / WP2 |
| §2.3 | "全部消息"时间线 + 话题分段头 | `GET /api/channels/:id/messages`（#89） | WP2 |
| §2.3 | 频道头副标题：成员数、参与人数、在编辑人数、上次编译 | `Channel.memberCount`、`Topic.participantCount`、`presence.project.userCount`、`Topic.compileStatus` | WP2 |
| §2.3 | 置顶条 | `Topic.pinnedMessageId`、`PUT /api/topics/:id/pin`（#91） | WP2 |
| §2.3 | 话题菜单：重命名、置顶、关闭、标记已解决、移动到其他频道 | `PATCH /api/topics/:id`（#36）、`POST /api/topics/:id/move`（#90）；`topic_state`、`topic_moved` 系统事件 | WP2 |
| §2.3 | 输入框上方"发到 › 话题"；没选话题落到"一般" | `Channel.generalTopicId` | WP2 |
| §2.3 | 拖文件"加入论文 · figures/" | `POST /api/projects/:id/upload`（#59） | WP2 → WP3 端点 |
| §2.3 | 右栏：邀请信息行 [生成邀请链接] | `POST /api/invites`（#13） | WP2 |
| §2.3 | 右栏 tab：论文 / 成员 / 文件 | #95、#30、#96 | WP2 |
| §2.3 | 右栏论文上下文：论文卡、最近 3 个快照 | `GET /api/projects/:id`（#51）、`GET …/history?limit=3`（#78）；无 `project.read` 时只显示标题 | WP2 |
| §2.3 | 加入频道按钮与确认框 | `POST /api/channels/:id/join`（#28）；N 篇论文和角色来自 #95 的 `channelRole` | WP2 |
| §2.4 | 顶栏在场头像组、在场列表、跟随 | presence awareness（§5.3） | WP3 / WP7 |
| §2.4 | 远程光标、名签、选区、最近插入淡色底 | file awareness（`colorIndex`、`tabId`）、`Y.Array('recent')`、`editor.recentEditWindowMin`、`EditorPrefs.showRecentEdits` | WP7 |
| §2.4 | 文件树在场徽标、编译错误数 | presence `fileId`；`BuildView` → log.json 的 `fileId` | WP3 / WP9 |
| §2.4 | 大纲在场徽标（按文件匹配） | presence `fileId` + `section.line` | WP7 |
| §2.4 | 跟随提示条（跟随中 / 已暂停 / 对方已移到 / 已离开） | presence `following`、`followPaused`、对方 `section`、对方状态消失 | WP7 |
| §2.4 | 页边"来自频道"标记 | `GET /api/projects/:id/quotes?fileId`（#98）+ `message.created/updated` | WP2 |
| §2.4 | 全项目搜索（rail） | `GET /api/projects/:id/search`（#97） | WP3 |
| §2.4 | 拼写检查、加入个人词典 | nspell（前端）；`PUT /api/me/dictionary/:word`（#10） | WP7 |
| §2.4 | 离线横幅"N 处修改未同步" | `CollabSession.status()`、`unsyncedCount()` | WP3 |
| §2.4 | SyncTeX 胶囊是否显示 | `BuildView.artifacts` 含 `output.synctex.gz` | WP9 |
| §2.4 | 讨论栏、独立窗口 | `ProjectChatPanel`；`/p/:id/chat`；论文话题 `topicAccess` | WP2 |
| §2.4 | 菜单栏（文件 编辑 插入 视图 格式） | `registerMenubarItem` | WP3 拼装，各 WP 注册 |
| §2.5 | 批注卡、回复、解决 | #64–#68；`thread.upsert` | WP8 |
| §2.5 | 游离分组、自动恢复、[查看快照] | `CommentThread.detachedAt`、`snapshotSha`（§8.7） | WP8 |
| §2.5 | "发到频道讨论"（提升）与"↗ 已发到"链接 | `POST /api/threads/:id/promote`（#69）、`CommentThread.promotedMessageId` | WP8 |
| §2.5 | 消息"转为批注"后原位置的 chip | `moved_to_comment` 系统事件 | WP2 |
| §2.6 | 编译按钮状态：排队、编译中、预览 / 完整、谁触发的 | `compile.job`（`requestedBy`、`then`）、`compile.build` | WP9 |
| §2.6 | "有改动未编译"、"2.5s 后自动编译"、"已过期" | `compile.state`（`dirty`、`autoAt`） | WP9（数据 WP4） |
| §2.6 | tooltip：引擎、阶段、耗时、触发人、页数 | `BuildView.compiler`、`stage`、`durationMs`、`requestedBy`、`pageCount` | WP9 |
| §2.6 | 编译菜单：项目级自动编译 / 我不触发 / 快速预览范围 / 单遍预览 / 强制 / 停止 / 清缓存 | `PATCH project {autoCompile, includeOnly}`、`EditorPrefs.autoCompileTrigger`、#70、#71、#77 | WP9 |
| §2.6 | includeOnly 提示条"张三设置" | `ProjectSettings.includeOnly`、`includeOnlyBy`、`project.settings` 事件 | WP9 |
| §2.6 | 超时文案"编译超过 N 秒" | `BuildView.timeoutMs` | WP9 |
| §2.6 | 下载输出文件 | `BuildView.artifacts`（含 aux、bbl） | WP9 |
| §2.6 | 编译失败卡 / 恢复 chip（含"李四修复"） | `compile_failed`（`recoveredBy`） | WP4 |
| §4.8.2 | 编译失败卡的 [查看日志]：打开工作区并展开日志面板 | `links.project(id, { logs: 1 })` → `/p/:id?logs=1`（§8.1） | WP2（读参数 WP9） |
| §2.6 | worker 不在线 | `worker.status` 事件、`GET …/compile` 的 `worker` | WP9 |
| §2.7 | 快照条目：作者、合著者、改动量、改动的节、标签 | `CommitView`（含 `sections`） | WP6 |
| §2.7 | 深链 `/p/:id/history/<sha>` 直接打开那个快照 | `GET …/history/commits/:sha`（#103）→ `CommitView.parentSha`；第一个快照与空树比较 | WP6 |
| §2.7 | 二进制大小变化 | `FileDiff.oldSize`、`newSize` | WP6 |
| §2.7 | 下载这个版本的 zip | `BINARY.historyZip`（#100） | WP6 |
| §2.7 | "有未快照的改动"条目及其 [比较] | `GET …/history` 的 `dirtySince`（#78，页面打开时和每次 `history.commit` 后重拉）；`POST …/history/snapshot`（#82） | WP6 |
| §2.7 | 恢复、打标签后的系统行 | `history_restored`、`version_labeled` | WP6 |
| §2.8 | 共享对话框：添加组内成员（只 owner）、生成链接、有效链接列表（只能撤销） | #55、#13、#14、#15；`P:members.manage`、`P:invite.create` | WP3（调 WP1 端点） |
| §2.8 | "4 / 10 位协作者" | `ProjectDetail.members`（`source = 'explicit'` 的个数）、`PublicSettings.limits.maxCollaboratorsPerProject` | WP3 |
| §2.8 | 频道成员默认权限（无 / 查看 / 评论 / 编辑） | `ProjectSettings.channelRole`；`P:project.admin` | WP3 |
| §2.9 | 管理页各设置项 | `SETTINGS_META`（§10.5）、`GET/PATCH /api/admin/settings` | WP1 |
| §2.9 | worker 启动配置（只读） | `BootInfo.worker`（`WorkerHealth`） | WP1 |
| §2.9 | 成员表（最后在线）、设为管理员 / 改为成员 / 升为成员 / 停用 / 恢复启用、重置密码（临时密码） | `GET /api/admin/users`（`lastSeenAt`）、`PATCH /api/admin/users/:id`（#21：`siteRole`、`disabled`）、#22 | WP1 |
| §2.9 | 审计 | `GET /api/admin/audit`（#23） | WP1 |
| §2.9 | 编译队列 | `GET /api/admin/compile`（#24） | WP9（路由 WP4） |
| §2.9 | 个人设置：登录设备、个人词典、颜色、编辑器偏好、通知 | #7、#8、#9–11、`PATCH /api/me`；各频道通知级别走 `PATCH /api/channels/:id/notify`（#33） | WP1 |
| §2.10 | 手机上的论文只读页（PDF、讨论） | 同桌面的 PdfPane、ProjectChatPanel | WP3 |
| §2.11 | 论文列表（全部 / 已归档 / 回收站，剩 N 天） | `GET /api/projects?archived&deleted`（#48）、`deletedAt` | WP3 |
| §2.11 | 新建论文（频道、模板）、导入 zip | #49、#50；`ProjectTemplate` | WP3 |
| §2.12 | 论文设置对话框的全部字段 | `ProjectSettings`、`PATCH /api/projects/:id`（#52）及各字段权限 | WP3 |
| §4.3 | LIVE 条目的"⚠ 编译失败"第三行、悬停卡的编译状态和页数、最后一条消息 | `GET /api/projects/:id/compile`（#72，条目可见时拉）+ `compile.build` 事件；论文话题的 `Topic.lastMessage` | WP2 |
| §4.4 | 头像在线点 | `UserSummary.online` | WP0 组件 |
| §4.6 | 气泡里的附件"加入论文" | `POST /api/projects/:id/files/from-attachment`（#99） | WP2 → WP3 端点 |
| §4.6 | 从批注提升来的消息："来自批注：<摘录>"行、"批注线程 · N 条回复"胶囊 | `Message.promotedThreadId`、`promotedThread`（`preview`、`replyCount`、`participantIds`、`resolved`） | WP2（数据 WP8 维护） |
| §4.7 | 锚点卡四种状态 | `Message.anchorState`、`anchor.redacted`、`anchor.sha` | WP2（判定 WP8） |
| §4.8 | 系统 chip 与生命周期卡片 | `SystemEvent` 各类型（§4.7） | 见类型注释 |
| §4.15 | ⌘K 快速切换 | 频道 #25、话题 #94（`q`）、论文 #48、人 #12、文件 = 当前项目 `ProjectDetail.files` | WP2 |
| §2.4、§4.17 | 工作区顶栏的连接质量指示（信号格、"延迟 42 ms · 良好"、离线） | `app/stores/net.ts`（`useNet`：`rttMs`、`quality`）← NetPing / NetPong（`shared/netq.ts`，§5.5）；阈值 `NET_RTT_GOOD_MS` / `NET_RTT_FAIR_MS` | WP3 挂载（组件 WP0） |
| §2.9 | 管理页"网络"：每人往返 p50 / p95、PDF 下载速率 p50、样本数、最后一次 | `GET /api/admin/net?windowMs`（#102）→ `NetStatsResponse`；名字来自 `stores/session.ts` 的 users | WP1（端点 WP0） |
| §4.16 | "新版本可用 · 刷新"常驻提示 | Service Worker 的 `{ type: 'update-available' }` 消息（`app/sw/client.ts`，§8.9） | WP0 |
| §2.4 | 离线横幅里的"正在同步…"（本地副本已显示、服务端还没合并） | `FileHandle.serverSynced` / `whenServerSynced()`（§5.5） | WP3 |
