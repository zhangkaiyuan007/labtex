# labtex — 需求（单一事实来源）

课题组内部自建的"频道 + LaTeX 协同编辑"平台，替代 Overleaf 和微信群。部署在组里自己的服务器上，用户是组内成员（互相信任，但仍要防误操作和 `\write18` 之类的事故）。

## 用户原话里的硬需求

1. **没有会员、没有编译限制**：编译超时、项目数、协作者数都由管理员自己配。
2. **多人同时改同一个项目**，并且**能看到别人在改哪里**。
3. **能邀请别人**。
4. **频道**：一个课题组下有很多频道，大家在频道里自由讨论，也能从频道打开文章开始编辑。比微信高效。
5. **编译优化**：很多人同时修改、同时编译同一个文档时怎么不浪费；LaTeX 本身怎么提速。必须是 LaTeX（主流），不以 Typst 为主。
6. **编辑器尽量照抄 Overleaf**：outline（文档大纲）和批注（comments）必须有。去掉无用功能，比如 Visual 编辑器。
7. **形式和审美借鉴成熟载体**：这个产品本质是多个成熟产品的组合。频道设计借鉴 Twitch、Telegram 这类成熟频道载体；其他模块同理（编辑器借鉴 Overleaf）。开源的读源码；闭源产品只参考公开可见的界面和交互。

## 已经和用户对齐的技术方案（不要重新论证，只细化）

- 协同：Yjs（CRDT）+ CodeMirror 6 + `y-codemirror.next`；服务端 Hocuspocus。
- 看到别人在哪：awareness 存 `{user:{name,color}, file, cursor(RelativePosition), section}`；三层显示：编辑器内光标/选区/名字、文件树头像、outline 节标题旁头像；"跟随某人"模式；别人最近 N 分钟插入的文字淡色底。
- 批注：锚点用 `Y.RelativePosition`（from/to），原文删光后变"游离"；批注走 API 不走 Yjs（commenter 角色在 Yjs 上只读）；第一版不做修订模式（track changes）。
- 频道：频道 → 话题两层（Zulip / Telegram 论坛群），每篇论文自动对应一个话题；选中正文"发到频道"带锚点、点开跳到该行；批注线程和频道消息共用消息表，可互相提升；频道侧栏显示"谁正在改哪篇的哪一节"。
- 权限：owner / editor / commenter / viewer；邀请 = 带角色和过期时间的 token 链接。
- 历史：每个项目一个 git 仓库，空闲/定期提交快照，作者记为这段时间改过的人；以后支持 `git clone` / `git push`。
- 编译（系统层）：
  - 按内容编译不按人：缓存键 `hash(所有输入文件 + 引擎 + 主文件)`，同内容只编一次，结果推给所有在线的人。
  - 每项目最多 1 个在跑 + 1 个排队，排队位只留最新版本。
  - 自动编译：空闲 2.5s 触发，持续编辑最多 5s 一次；至少有一个人开着 PDF 面板才自动编。
  - 编译机常驻项目目录（tmpfs），只写入变化的文件，保留 aux/bbl/toc。
  - 沙箱用 bubblewrap/nsjail，不每次 docker run；cgroup 限资源、断网、默认关 shell-escape。
  - 跨项目公平调度，手动编译优先于自动编译。
  - 两档：先单遍 pdflatex 出预览，空闲后后台完整 latexmk 替换；编译中保留旧 PDF 和滚动位置。
- 编译（LaTeX 层）：mylatexformat 预编译导言区（导言区哈希变才重 dump，失败静默回退；XeTeX 字体行放 `\endofdump` 之后）；TikZ 用 memoize 缓存；`\includeonly` 快速档；TeX Live full 预装、字体缓存预热；能 pdflatex 就别 lualatex。
- 编辑器照搬 Overleaf：lezer-latex/lezer-bibtex 语法（AGPL-3.0，组内自用可接受）、日志解析、错误标行号、SyncTeX 双向跳转、拼写检查。删：Visual 编辑器、symbol palette 等升级入口、模板库、项目内聊天（由频道替代）。

## 部署与校外使用（2026-10-14 用户补充）

用户原话：经常在校外用，很多时候组员不在学校（参会、远程学生）。所以：

1. **公网部署是默认形态**，不是可选项。部署模块（WP10）的 Caddyfile、RUNBOOK 以公网 + 自动 HTTPS 为主路径，并覆盖国内常见落地方式：学校服务器开公网 + 学校 edu.cn 二级域名（沿用学校备案）；国内云服务器 + 已备案域名；校内服务器 + 云服务器 frp 中转（编译仍在校内机器，注意中转带宽）；香港/境外云（免备案）。只开 80/443，worker 只听 127.0.0.1。
2. **弱网和断网要扛得住**（会场 Wi-Fi、境外访问国内服务器）：在线时 Yjs 自动合并；另外加 `y-indexeddb` 本地持久化，断网期间关掉/刷新标签页也不丢未同步的修改，重连后自动合并；离线横幅显示"N 处修改未同步"；PDF 按 Range 分块加载。`y-indexeddb` 需要在 WP0 完成后、WP3 开工前装上（要联网批准）。
3. **公网暴露下的账号安全**：只能邀请注册、登录限流、登录设备列表可踢下线（已有）；会话 cookie `Secure; HttpOnly; SameSite=Lax`。

## 部署目标（2026-10-14 用户拍板）

**先按香港云服务器写部署**；学校服务器（edu.cn 二级域名）方案用户去问信息中心，之后再补。对 WP10 的具体要求：

- RUNBOOK 以"一台全新的香港云主机 → 能用"为主线，一条龙：系统选择、域名 A 记录、防火墙（只开 22/80/443）、装 TeX Live full（香港访问 CTAN 镜像无障碍）、装 node/编译 worker、systemd、Caddy 自动 HTTPS、建管理员、发第一条邀请链接、备份到异地（例如学校机器或对象存储）。
- 系统优先推荐 Debian 12/13：Ubuntu 23.10+ 的 AppArmor 默认限制非特权 user namespace，bwrap 会起不来；若只能用 Ubuntu 24.04，RUNBOOK 写清楚放行 bwrap 的做法，并由 `labtex-worker selftest` 检出。
- 给出主机规格建议（按 10–30 人）：CPU 核数决定并发编译数，内存、磁盘（TeX Live full 约 8 GB + 数据 + 构建目录），带宽与线路（组员大多在大陆，选大陆优化线路）。
- 不需要 ICP 备案；用户在大陆时访问延迟取决于线路，RUNBOOK 写一个验收步骤（从大陆测延迟和 PDF 下载速度）。

## 部署目标补充：闲置机器 + 隧道（2026-10-14 用户在考虑）

用户想用手头的闲置机器当服务器（省云主机），问能否借 github.io。结论：github.io 只能托管静态文件，不能跑后端也不能把域名指向自己的机器，不采用。WP10 的 RUNBOOK 要同时覆盖两种形态，香港云主机仍是主线，另加"闲置机器（在 NAT 后面、没有公网 IPv4）"一章：

- 首选 Cloudflare Tunnel（命名隧道，免费；需要一个托管在 Cloudflare 的域名，例如 eu.org 免费域名或便宜的付费域名）。**不能用** trycloudflare.com 快速隧道：地址每次重启都变、不支持 SSE（我们的事件通道是 SSE）、并发上限 200、官方只建议测试用。
- 快速试用：Tailscale Funnel（免费送 `机器名.tailnet名.ts.net` 的 HTTPS 地址，只能用 443/8443/10000 端口，带宽有不可调上限）。
- 稳定兜底：最便宜的香港小 VPS 只做 frp 中转，编译仍在闲置机器上。
- 机器有公网 IPv6 时：DuckDNS / deSEC(dedyn.io) 免费 DDNS 名 + DNS 验证签证书，可直连；但只有 IPv4 的网络（部分会场/酒店 Wi-Fi）连不上，不能作为唯一入口。
- 每种方式都要写"从大陆测延迟和 PDF 下载速度"的验收步骤。

**对应用代码的要求（所有 WP 都要遵守）：**
- SSE 每 ≤ 25 s 发一条注释心跳；WebSocket（Hocuspocus）ping 间隔 ≤ 25 s。Cloudflare 免费版对空闲连接约 100 s 超时。
- 反向代理/隧道后面拿真实客户端 IP：配置项 `trustProxy`（信任 `CF-Connecting-IP` / `X-Forwarded-For` 仅当请求来自配置的代理地址），登录限流按真实 IP + 账号。
- 单个请求体上限可配置，默认不超过 100 MB（Cloudflare 免费版的上传上限）；大项目 zip 导入超过时给出明确提示。

## 访问速度（2026-10-14 用户：速度直接决定编辑和聊天体验，要追求极致）

调研结论已并入 ARCHITECTURE §10.0（选线）和 §5、§8（应用层），部署步骤见 `deploy/RUNBOOK.md` 第 1 章。（调研原始材料没有随仓库公开。）

**选线结论（待用户拍板，部署文档两条都写）：**
1. 最快：大陆多线 BGP 云（选明确含教育网的全动态 BGP），需单位/学校主体 ICP 备案（3–22 个工作日）。可加一台香港精品线小机器做海外入口（反代到大陆源站）。
2. 免备案首选：香港**三网精品回程**（电信 CN2 GIA AS4809/59.43、联通 9929/CUG、移动 CMI AS58453/58807）。**普通香港 BGP/廉价港机不可用**（晚高峰丢包 3–30%，可能绕美）。当前"先按香港写"仅在买精品回程时成立；按月买，三晚 20–23 点三网 + 校园网 + 手机实测回程 AS、丢包后再续。
3. Cloudflare Tunnel 免费版、Tailscale Funnel 在大陆最慢，不作为正式入口；闲置机器 + frp 只做省钱兜底。
4. 迁移成本低：数据就是 SQLite + blobs + git 仓库，先香港后迁大陆只需备份恢复。

**应用层（各 WP 必须做）：**
- 高：y-indexeddb 本地先渲染（WP3）；网络切换快速重连——应用层 ping 超时 max(5 s, 3×RTO) 再重连，监听 online / connection change / pageshow，visible 时先 ping 不盲目重连（WP3 + SSE 由集成者改）；悬停论文时只预取 REST 和代码 chunk，不建 WS（WP2/WP3）；连接质量指示 + 管理端 p50/p95 RTT 面板（WP1/WP3/WP9/WP10）；中文字体不再阻塞首屏（入口 CSS 386 KB 里 356 KB 是 Noto 的 @font-face）：系统中文字体优先、Noto 非阻塞、只留两档字重、关掉字体 base64 内联（集成者改 DESIGN §3.7/§3.11 + tokens.css）。
- 中：持久化 Query 缓存到 IndexedDB（WP2 + 集成者）；手写应用外壳 Service Worker（集成者 + WP10）；crossws `idleTimeout: 20`、`flushDelay: 0`（WP3）；聊天截图客户端压缩 + IndexedDB 发件箱重试（WP2）；BBR + fq、`tcp_slow_start_after_idle=0`、放行 UDP 443（WP10）；PDF 首屏仍用 Range，首屏后空闲时 `getData()` 后台补齐；pdf.js 用显式 `new PDFWorker({port})` 共享 worker（WP9）。
- 低/第二阶段：静态资源预压缩 br/zstd（WP10）；KaTeX 按需、拼写词典进 Worker、CI 体积预算（WP2/WP7/WP10）；SyncTeX 预热（WP4）；e2e 延迟回归（本地按键 p95 < 32 ms，A→B p95 < 50 ms）（WP7/WP10）；Overleaf 式 PDF 内容级缓存放第二阶段，先看数据。

## 部署目标定稿（2026-10-14 用户拍板）

**先上香港三网精品回程**（电信 CN2 GIA AS4809/59.43、联通 9929/CUG、移动 CMI AS58453/58807）。按月购买，RUNBOOK 的第一步就是"三晚 20–23 点三网 + 校园网 + 手机 mtr/NextTrace 实测回程 AS 和丢包"，不达标就换。之后若学校/单位能做 ICP 备案，再迁大陆含教育网的多线 BGP 云（RUNBOOK 写迁移章节：备份 → 新机恢复 → 切 DNS）。前面"闲置机器 + 隧道"一章降为附录。
