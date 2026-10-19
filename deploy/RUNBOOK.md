# labtex 部署手册（RUNBOOK）

一台全新的香港三网精品回程云主机 → 课题组能用。依据：ARCHITECTURE.md §10（部署）、REQUIREMENTS「部署与校外使用」「部署目标定稿」「访问速度」。

| 章 | 内容 | 什么时候做 |
|---|---|---|
| [1](#1-选线验收先测三个晚上再决定续费) | 选线验收：三晚 20–23 点，三网家宽 + 校园网 + 手机流量，测去程、回程、丢包；itdog TCPing；PDF 首屏 | 买机器后、续费前 |
| [2](#2-debian-1213-从零安装) | Debian 12 / 13 从零装到能用：防火墙、BBR、TeX Live、node、worker、systemd、Caddy、管理员、第一条邀请 | 选线通过后 |
| [3](#3-主机规格1030-人) | 主机规格建议 | 下单前 |
| [4](#4-备份异地备份与恢复演练) | 每日备份、异地备份、恢复演练 | 上线当天 |
| [5](#5-迁移到大陆多线-bgpicp-备案之后) | 迁移章：备份 → 在完成 ICP 备案的大陆多线 BGP 主机上恢复 → 切 DNS | 能备案以后 |
| [附录 A](#附录-a闲置机器--隧道) | 闲置机器 + 隧道：Cloudflare 命名隧道、Tailscale Funnel、frp；为什么不能用 trycloudflare | 省钱兜底、临时试用 |
| [附录 B](#附录-b日常运维升级tex-live-换版常见故障) | 日常运维：升级、TeX Live 换版、换 worker 密钥、常见故障 | 上线以后 |
| [附录 C](#附录-cdocker-部署unverified) | Docker 部署（**UNVERIFIED**）及在有 docker 的机器上要做的验证 | 不推荐，备选 |
| [附录 D](#附录-d其他落地方式与选线排序) | 其他落地方式（学校服务器 + edu.cn 等）与选线排序 | 选型时 |

**约定**

- 命令默认以 root 执行；`$` 开头的命令在你自己的电脑上执行。域名写作 `tex.lab.example`，换成你的。
- 代码放在 `/opt/labtex`，数据在 `/var/lib/labtex`，配置在 `/etc/labtex`，备份在 `/var/backups/labtex`。
- 拓扑：浏览器 →（443，HTTP/2 或 HTTP/3）Caddy → `127.0.0.1:3001` core（API、协同 WebSocket、SSE、调度）→ `127.0.0.1:3101` worker（编译，bwrap 沙箱）。只有 22/80/443 对外，3001 和 3101 只听本机。
- `deploy/` 里的文件：

| 文件 | 装到哪里 | 章节 |
|---|---|---|
| `nftables.conf` | `/etc/nftables.conf` | 2.2 |
| `sysctl-labtex.conf` | `/etc/sysctl.d/90-labtex.conf` | 2.3 |
| `texlive.profile` | `install-tl --profile` | 2.7 |
| `core.example.json`、`worker.example.json` | `/etc/labtex/core.json`、`/etc/labtex/worker.json` | 2.9 |
| `labtex-core.service`、`labtex-worker.service` | `/etc/systemd/system/` | 2.9 |
| `Caddyfile` | `/etc/caddy/Caddyfile` | 2.10 |
| `labtex`（运维命令的包装脚本） | `/usr/local/bin/labtex`（符号链接） | 2.11 |
| `apparmor-bwrap` | `/etc/apparmor.d/bwrap`（只有 Ubuntu 需要） | 2.16 |
| `labtex-backup.service`、`labtex-backup.timer`、`labtex-backup.sh` | `/etc/systemd/system/`（脚本留在原处） | 4.1 |
| `Dockerfile.core`、`Dockerfile.worker`、`compose.yaml`、`docker/` | 附录 C | 附录 C |
| `latexmkrc` | `/etc/labtex/latexmkrc`（归编译 worker，WP5） | 2.6 |

---

## 1. 选线验收（先测三个晚上，再决定续费）

组员大多在大陆，访问香港的体验几乎全由**线路**决定：晚高峰的丢包和抖动比几十毫秒的 RTT 更伤编辑和聊天（一个丢包要等约 2·SRTT + 200 ms 才重传）。所以第一步不是装软件，而是验线路。

### 1.1 买什么

- **要三网精品回程**：电信 CN2 GIA（AS4809，回程路由里能看到 `59.43.x.x`）、联通 9929（AS9929）或 CUG（AS10099）、移动 CMI（AS58453 / AS58807）。优先大厂官方的精品产品（阿里云香港"BGP(多线)_精品"、腾讯云 Dedicated BGP），其次是回程明确走上述网络的商家。
- **不要普通香港 BGP / 廉价港机**：晚高峰丢包 3–30%、可能绕美（数字是降级证据，定性成立）。
- **按月买**，下单前问清退款政策。精品带宽一般窄，带宽见第 3 章。

### 1.2 测试矩阵

连续**三个晚上的 20:00–23:00**（晚高峰），每晚在下面每种网络上各测一轮：

| 网络 | 怎么测 |
|---|---|
| 电信家宽 | 家里的电脑（有线或 Wi-Fi） |
| 联通家宽 | 同上（找用联通的组员） |
| 移动家宽 | 同上 |
| 校园网 | 实验室电脑 |
| 手机流量（4G/5G） | 手机开热点，笔记本连热点测；三家都有组员的话各测一次 |

每轮做 1.3（去程）、1.4（回程）、1.5（TCPing）；装好之后再做 1.6（PDF 首屏）。结果填进 1.7 的表。

### 1.3 去程：从组员那边到主机

工具（任选）：

- Linux / macOS：`mtr`（`apt install mtr-tiny` / `brew install mtr`），或 NextTrace（GitHub 发行页 `nxtrace/NTrace-core`；Linux 也可以 `curl -sL nxtrace.org/nt | bash`）。
- Windows：WinMTR，或 NextTrace 的 Windows 版。

```bash
$ sudo mtr -rwbz -c 200 <主机IP>     # -r 报告 -w 宽格式 -b 显示 IP 和域名 -z 显示 AS 号 -c 200 个包
$ nexttrace <主机IP>                  # 每一跳带 AS 号和地理位置
```

记下：最后一跳的**丢包率**、**平均延迟**、**标准差（抖动，mtr 的 StDev 列）**；中间哪一段开始丢包（只在中间某跳丢、后面不丢的通常是那台路由器限速 ICMP，不算）。

### 1.4 回程：从主机到组员那边（更重要：PDF、页面、别人的编辑都走这个方向）

先在每种网络上查出本机的公网出口 IP（`$ curl -4 ip.sb`，手机流量下同样在连热点的笔记本上查），然后在**主机上**追踪到这个 IP：

```bash
apt install -y mtr-tiny                     # 或者装 NextTrace：curl -sL nxtrace.org/nt | bash
mtr -rwbz -c 200 <组员的公网IP>
nexttrace <组员的公网IP>
# NextTrace 有内置的三网回程快速测试（--fast-trace，参数以 `nexttrace --help` 为准）
```

**判定回程线路**（看路由里的 AS 号和地址段）：

| 运营商 | 合格 | 不合格 |
|---|---|---|
| 电信 | 回程经过 `59.43.x.x`（AS4809，CN2），**不经过** `202.97.x.x`（163 骨干）——经验判别：只有 59.43 是 GIA，先 202.97 后 59.43 是 GT | 只有 202.97 / AS4134 |
| 联通 | 经过 AS9929 或 AS10099（CUG） | 只有 AS4837（169 骨干）跨境 |
| 移动 | 经过 AS58453 或 AS58807（CMI） | 经过其他国际运营商绕行 |

去程和回程都要验：很多商家只做了回程优化。

### 1.5 itdog TCPing：一次看全国各省

浏览器打开 itdog 的 TCPing（`https://www.itdog.cn/tcping/`），目标填 `<主机IP>:443`，看各省、各运营商的延迟和丢包分布；也可以用它的"持续 TCPing"跑满一小时。

443 端口上要有程序在听：还没装 Caddy 时临时起一个（测完 Ctrl-C；防火墙按 2.2 配好前，云厂商的安全组至少要放行 TCP 443）：

```bash
python3 -m http.server --bind 0.0.0.0 443
```

### 1.6 PDF 首屏和工作区首开（装好之后，第 2 章完成后回到这里）

每种网络上各做一次，开浏览器的无痕窗口（没有缓存，最差情况）：

1. **首次打开工作区**：开发者工具 → Performance（性能）面板，勾选 Screenshots，开始录制，然后打开一篇约 10 页的论文 `/p/<id>`；停止录制，在截图条里找"编辑器正文出现"那一帧，记下从导航开始到这一帧的时间。
2. **PDF 首屏**：同一次录制里，Network 面板筛 `output.pdf`，从**第一个 Range 请求（状态 206）发出**到截图条里**第一页画出来**的时间。
3. **纯带宽**（不用登录）：取一个大的静态文件（这里是 pdf.js 的 worker；找不到时换任何一个较大的 `/assets/` 文件），看下载速率：

```bash
$ url=https://tex.lab.example
$ v=$(curl -s $url/sw.js | grep -o '/assets/PdfViewer-[A-Za-z0-9_-]*\.js' | head -1)      # Service Worker 的预缓存列表里有 PDF 查看器
$ f=assets/$(curl -s "$url$v" | grep -o 'pdf\.worker[A-Za-z0-9_.-]*\.js' | head -1)        # 查看器引用的 pdf.js worker（约 1.1 MB）
$ curl -s -o /dev/null -H 'Accept-Encoding: identity' -w 'connect %{time_connect}s  first byte %{time_starttransfer}s  total %{time_total}s  %{speed_download} B/s\n' "$url/$f"
```

（core 不对外提供 `/.vite/manifest.json`（2.15），所以文件名从公开的 `/sw.js` 和查看器 chunk 里找。`f` 是 `assets/` 说明没找到，换任何一个较大的 `/assets/` 文件。）

上线后，管理设置 → **网络**（`/admin/net`）长期记录每个人的往返 p50 / p95 和 PDF 下载速率（只在内存里，core 重启后从零开始），比一次性测量更可靠。

### 1.7 记录表与判定

| 日期 | 时段 | 网络 | 去程 丢包 / 平均 / 抖动 | 回程路径（AS） | 回程 丢包 / 平均 / 抖动 | itdog 概况 | PDF 首屏 | 工作区首开 |
|---|---|---|---|---|---|---|---|---|
| 第 1 晚 | 21:30 | 电信家宽 | …% / … ms / … ms | 例：59.43 → AS4809 | …% / … ms / … ms | 例：华东 / 华南 / 华北各自的区间 | … s | … s |

**不达标就退订换一家**：

- 回程不是 1.4 表里的精品网；
- 任一网络晚高峰**丢包 > 0.5%** 或**抖动 > 50 ms**（经验阈值，没有来源；它比 RTT 多 30 ms 更值得换线路）；
- PDF 首屏明显比同一网络下访问其他服务慢（多半是带宽，见第 3 章）。

---

## 2. Debian 12/13 从零安装

系统用 **Debian 12 或 13**。Ubuntu 23.10 以后默认禁止非特权 user namespace，bwrap 起不来；只能用 Ubuntu 24.04 时见 2.16。

### 2.1 系统、SSH 与代码

```bash
apt update && apt full-upgrade -y
apt install -y git curl ca-certificates gnupg xz-utils perl rsync tmux
# 只用 SSH 公钥登录（先确认你的公钥已在 ~/.ssh/authorized_keys 里，并保持当前会话不断开）。
# 文件名要排在 50-cloud-init.conf 前面：sshd 对每个设置只认第一次读到的值，sshd_config.d/ 按文件名顺序读，
# 而云镜像常在 50-cloud-init.conf 里写 PasswordAuthentication yes
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' > /etc/ssh/sshd_config.d/00-labtex.conf
# 看实际生效的值：permitrootlogin prohibit-password、passwordauthentication no、kbdinteractiveauthentication no
# （键名大小写随 OpenSSH 版本）。有一个不对，就到 /etc/ssh/sshd_config 和 sshd_config.d/ 里找先出现的那一行
sshd -T | grep -Ei '^(passwordauthentication|kbdinteractiveauthentication|permitrootlogin) '
systemctl reload ssh
# 取得代码和本手册用到的全部部署文件
git clone <labtex 仓库地址> /opt/labtex && cd /opt/labtex
```

后面的命令都在 `/opt/labtex` 里执行。

### 2.2 防火墙：只开 TCP 22/80/443 和 UDP 443

UDP 443 给 HTTP/3（QUIC）：在丢包的跨境链路上没有 TCP 的队头阻塞。worker 的 3101 和 core 的 3001 只听 127.0.0.1，不开。

```bash
apt install -y nftables
# 如果 sshd 不在 22 端口，先改 deploy/nftables.conf 里的 22；云厂商的网页控制台保持开着，直到确认能重新登录
nft -c -f deploy/nftables.conf                       # 只检查语法
install -m 0755 deploy/nftables.conf /etc/nftables.conf
systemctl enable --now nftables && nft list ruleset
# 另开一个终端确认还能 SSH 登录
```

**云厂商的安全组**同样只放这四条：TCP 22、80、443，UDP 443。

### 2.3 传输层调优：BBR + fq

BBR + fq 改善服务器 → 用户方向（PDF、页面），在有丢包的跨境链路上收益最大；`tcp_slow_start_after_idle = 0` 让空闲一阵后的 PDF 下载不从小拥塞窗口重来；`tcp_notsent_lowat` 限制每条连接在内核里排队的未发送数据，同一条 HTTP/2 连接上的 SSE、WebSocket 小包不会被堵在大响应后面。

```bash
install -m 0644 deploy/sysctl-labtex.conf /etc/sysctl.d/90-labtex.conf
echo tcp_bbr > /etc/modules-load.d/bbr.conf && modprobe tcp_bbr
sysctl --system
sysctl net.core.default_qdisc net.ipv4.tcp_congestion_control net.ipv4.tcp_slow_start_after_idle net.ipv4.tcp_notsent_lowat
# 期望：fq、bbr、0、16384
tc qdisc show dev "$(ip route get 1.1.1.1 | grep -o 'dev [^ ]*' | cut -d' ' -f2)"   # 根 qdisc 应是 fq（或 mq 下挂 fq）；不是就重启一次
```

`deploy/sysctl-labtex.conf` 的内容就是这四行：

```
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_notsent_lowat = 16384
```

### 2.4 域名

在域名服务商那里加 **A 记录** `tex.lab.example → <主机 IPv4>`（主机有 IPv6 再加 AAAA），TTL 600。香港主机不需要 ICP 备案。

```bash
$ dig +short tex.lab.example A      # 返回主机 IP 后再做 2.10（Caddy 申请证书要能从公网访问 80/443）
```

### 2.5 系统软件

```bash
apt install -y bubblewrap fonts-noto-cjk ghostscript fontconfig libpdf-api2-perl   # PDF::API2：memoize-extract.pl 抽取 TikZ 缓存要用
bwrap --version
```

**bubblewrap 要 ≥ 0.11**（worker 要用 `--disable-userns`、`--overlay-src` / `--tmp-overlay`、`--size`）。Debian 13 源里的版本预计够用，Debian 12 的不够（**UNVERIFIED**，以 `apt policy bubblewrap` 为准）。不够就从源码装到 `/usr/local`（systemd 服务的 PATH 里 `/usr/local/bin` 排在 `/usr/bin` 前面，worker 按 PATH 找 `bwrap`）：

```bash
apt install -y meson ninja-build gcc pkg-config libcap-dev
cd /usr/local/src && curl -LO https://github.com/containers/bubblewrap/releases/download/v0.11.0/bubblewrap-0.11.0.tar.xz
tar xf bubblewrap-0.11.0.tar.xz && cd bubblewrap-0.11.0
meson setup _build --prefix=/usr/local && ninja -C _build && ninja -C _build install
hash -r && bwrap --version && cd /opt/labtex
```

**Caddy**（官方 apt 源；要 ≥ 2.6）：

```bash
apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
apt update && apt install -y caddy && caddy version
```

**Node 24**（≥ 24.16；Debian 源里的太旧。NodeSource 的包装在 `/usr/bin/node`，和两个 unit 里写的路径一致）：

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x -o /tmp/nodesource_setup.sh && bash /tmp/nodesource_setup.sh
apt install -y nodejs && node --version
```

用官方二进制包装在别处时，用 `systemctl edit labtex-core` 覆盖 `ExecStart`，并给 `/usr/local/bin/labtex` 设 `LABTEX_NODE`（见 `deploy/labtex`）。

**Rust**（只为编译 worker；≥ 1.96。也可以在别的机器上编好，把 `target/release/labtex-worker` 拷过来，CPU 架构相同、那台的 glibc 不比这台新即可）。Rust 在 Linux 上用系统的 `cc` 链接，rustup 不带链接器，所以先装 gcc（上面从源码装过 bubblewrap 的已经有了）：

```bash
apt install -y gcc libc6-dev        # 没有它，2.8 的 cargo build 报 "linker `cc` not found"
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
. "$HOME/.cargo/env" && rustc --version
```

### 2.6 用户、目录与密钥

磁盘布局与权限见 ARCH §3.1：除了 `blobs/` 和 `builds/`，数据目录里的一切对 labtex 组（worker 在组里）都不可读。

```bash
# 家目录就是数据目录，由下面的 install -d 建；不用 --create-home：它会拷进 /etc/skel 的 0644 文件，doctor 会判"组可读"
useradd --system --home-dir /var/lib/labtex --no-create-home --shell /usr/sbin/nologin labtex
useradd --system --no-create-home --shell /usr/sbin/nologin --groups labtex labtex-worker   # worker 单独一个用户；附加组 labtex 用于读 blobs、写 builds
install -d -o labtex -g labtex -m 0750 /var/lib/labtex
install -d -o labtex -g labtex -m 2750 /var/lib/labtex/blobs               # worker 只读
install -d -o labtex -g labtex -m 2770 /var/lib/labtex/builds              # worker 写 .tmp，core 定稿
install -d -o labtex -g labtex -m 0700 /var/lib/labtex/git /var/lib/labtex/git-home /var/lib/labtex/tmp
install -d -o labtex-worker -g labtex-worker -m 0700 /var/cache/labtex-worker /var/lib/labtex-work
echo 'tmpfs /var/lib/labtex-work tmpfs size=8g,mode=0700,uid=labtex-worker,gid=labtex-worker 0 0' >> /etc/fstab
systemctl daemon-reload && mount /var/lib/labtex-work
install -d -o labtex -g labtex -m 0700 /var/backups/labtex                 # 第 4 章；和 /var/lib 同一个文件系统，blob 才能硬链接
install -d -m 0755 /etc/labtex
head -c 32 /dev/urandom | basenc --base64url > /etc/labtex/worker.secret
chown root:labtex /etc/labtex/worker.secret && chmod 0640 /etc/labtex/worker.secret
install -m 0644 deploy/latexmkrc /etc/labtex/latexmkrc
```

### 2.7 TeX Live full、字体与缓存预热

香港访问 CTAN 镜像无障碍。scheme-full 不装文档和源码，在第一台生产机上实测占 4.8 GB；下载和安装要一阵子，放在 tmux 里跑：

```bash
tmux new -s texlive
cd /usr/local/src && curl -LO https://mirror.ctan.org/systems/texlive/tlnet/install-tl-unx.tar.gz
tar xf install-tl-unx.tar.gz && cd install-tl-20*
perl ./install-tl --profile=/opt/labtex/deploy/texlive.profile --repository https://mirror.ctan.org/systems/texlive/tlnet
cd /opt/labtex
/usr/local/texlive/2026/bin/x86_64-linux/pdftex --version | head -1
/usr/local/texlive/2026/bin/x86_64-linux/latexmk -v | head -2
```

`deploy/texlive.profile`：`scheme-full`、装到 `/usr/local/texlive/2026`、不装文档和源码、不改 PATH（worker 用配置里的绝对路径）。到时候发布的已经是下一年的 TeX Live 时，按附录 B.2 把 profile 复制出来改（不要原地改 `deploy/` 里的文件：它们在 git 里，B.1 的 `git pull` 会失败），`worker.json` 里的 2026 一起改掉。

让 XeTeX / LuaTeX 能按名字找到 TeX Live 自带的字体（TeX Gyre、Latin Modern OTF 等），建好系统级 fontconfig 缓存：

```bash
ln -s /usr/local/texlive/2026/texmf-var/fonts/conf/texlive-fontconfig.conf /etc/fonts/conf.d/09-texlive.conf
fc-cache -fsv
```

**预热 TEXMFVAR 种子**（luaotfload 的字体名字库和 fontconfig 的用户缓存）：沙箱里以 overlay 只读挂载、写入丢弃（ARCH §6.9）。不预热的话每次 `fontspec` 编译都要重建字体库，慢几秒到几十秒。**失败就停下来查，不要跳过**：

```bash
# 两级目录都要写出来：install -d 只把属主给最后一级，漏写的中间目录会是 root 的，luaotfload-tool 就找不到可写的缓存目录
install -d -o labtex-worker -g labtex-worker /var/cache/labtex-worker/texmf-var-seed /var/cache/labtex-worker/texmf-var-seed/cache
runuser -u labtex-worker -- env PATH=/usr/local/texlive/2026/bin/x86_64-linux:$PATH \
  TEXMFVAR=/var/cache/labtex-worker/texmf-var-seed XDG_CACHE_HOME=/var/cache/labtex-worker/texmf-var-seed/cache \
  sh -c 'luaotfload-tool -u && fc-cache -v'
```

（以 root 执行。`runuser` 属于 util-linux，最小安装的 Debian 也有；本手册不假定装了 sudo。）

### 2.8 labtex 本体：前端构建与 worker 编译

```bash
cd /opt/labtex
npm ci                        # 构建前端要 Vite，它是 devDependency，所以先装全部依赖
npm run build:web             # vite build + 预压缩（.br / .zst / .gz，core 直接发预压缩的变体）
npm prune --omit=dev          # 运行时只留生产依赖
npm run build:worker          # cargo build --release -p labtex-worker
install -D -m 0755 target/release/labtex-worker /opt/labtex/bin/labtex-worker
```

### 2.9 配置与两个 systemd 服务

```bash
install -m 0640 -g labtex deploy/core.example.json /etc/labtex/core.json
install -m 0640 -g labtex deploy/worker.example.json /etc/labtex/worker.json
sed -i 's|https://tex.lab.example|https://<你的域名>|' /etc/labtex/core.json
```

两份配置各项的含义见 ARCH §10.4，两边都会校验（core 用 zod，worker 用 serde 的 `deny_unknown_fields`），写错了拒绝启动并指出字段。几个要点：

- `core.json`：`publicUrl` 是浏览器里的地址（Origin 检查只认它）；`cookieSecure: true`（HTTPS）；`http.trustedProxies` 缺省 `["127.0.0.1", "::1"]` 正好对应同机的 Caddy（2.10）；`http.maxBodyBytes` 缺省 100 MiB，不要超过 Caddy 的 `request_body max_size`（Caddyfile 里是 256MB）和前面任何 CDN / 隧道的上限。
- `worker.json`：`engine: "texlive"`，路径对应 2.6、2.7；`slots: 0` = 按核数和内存自动算（第 3 章）。

```bash
install -m 0644 deploy/labtex-core.service deploy/labtex-worker.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now labtex-worker
journalctl -u labtex-worker -n 50 --no-pager      # selftest 的 8 项检查都要通过，失败时它会打印修复办法
systemctl enable --now labtex-core
curl -s http://127.0.0.1:3001/healthz             # {"ok":true,"worker":"up",…}
```

- `labtex-core.service`：`UMask=0077`（库、`git/`、`tmp/` 对 labtex 组不可读）；SIGTERM 时停止接新编译 → 刷新协同文档 → 给有改动的项目做关机快照（20 s）→ 退出，`TimeoutStopSec=40`。
- `labtex-worker.service`：以 labtex-worker 身份运行、附加组 labtex；`Delegate=yes`（自己管 cgroup，限制器是 `cgroup`）；启动前先跑 `selftest`，**不会**静默退回到无沙箱模式。在 worker 的挂载命名空间里，`/var/lib/labtex` 是一个空的只读 tmpfs（`TemporaryFileSystem=`），只把 `blobs/`（只读）和 `builds/` 绑回来：worker 即使逃出沙箱也看不到 `labtex.db`（包括之后才建出来的 `-wal` / `-shm`）、`git/`、`tmp/`。所以 selftest 第 8 项对 `labtex.db` 和 `git/` 报 "does not exist yet" 是对的，这些文件的权限由 `labtex doctor` 从 core 一侧检查（2.11），遮挡本身在上线验收时用 `nsenter` 查（2.14）。数据目录里以后新加的东西 worker 一律看不到；要让 worker 用数据目录里别的子目录时，unit 要一起改。不要给它加 `RestrictNamespaces=yes` 或 `PrivateUsers=yes`（bwrap 要建 user namespace）。

### 2.10 Caddy：自动 HTTPS、HTTP/2 与 HTTP/3

```bash
sed 's/tex.lab.example/<你的域名>/' deploy/Caddyfile > /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl reload caddy && journalctl -u caddy -n 30 --no-pager    # 看到证书申请成功
$ curl -sI https://tex.lab.example/healthz | head -1                # HTTP/2 200
$ curl -sI https://tex.lab.example/ | grep -i -E '^alt-svc|^cache-control'   # alt-svc: h3=":443"；index.html 是 no-cache
```

`deploy/Caddyfile` 做了这些事：

- `protocols h1 h2 h3`：HTTP/2 绕开 HTTP/1.1 下每个来源 6 条连接的限制（每个标签页一条 SSE），HTTP/3 需要 2.2 放行 UDP 443。
- `reverse_proxy 127.0.0.1:3001` 加 `flush_interval -1`：SSE（`/api/events`）写出就下发，不缓冲。
- `request_body max_size 256MB`：必须 ≥ core 的 `http.maxBodyBytes`，超限由 core 回带 `maxBytes` 的 413（zip 导入据此提示）。
- `encode @compressible zstd gzip`：只压动态响应；静态文件 core 已发预压缩变体（带 `Content-Encoding`），Caddy 不会再压。`@compressible` 把 SSE（`/api/events`）和协同的 WebSocket（`/collab`）排除在外：事件帧很小，要写出就下发，经过压缩器就得指望每一帧都把编码器冲刷出去；WebSocket 的升级不能经过 `encode`，它的压缩是 core 和浏览器协商的 permessage-deflate。上线时在浏览器开发者工具的 Network 里看 `/collab` 的 101 响应，`Sec-WebSocket-Extensions` 应为 `permessage-deflate; server_no_context_takeover`（带不带 `client_max_window_bits` 都行），之后正常编辑。
- **真实客户端 IP 两边要一致**：Caddy 缺省不信任客户端带来的 `X-Forwarded-For`，自己写成"直连它的地址"；core 的 `http.trustedProxies` 缺省只信任环回（Caddy 就在本机），所以 core 的 `clientIp()` 拿到的是用户的真实地址（登录限流、登录设备列表）。**Caddy 前面再有 CDN 或另一层代理时**（例如第 5.5 节的香港入口、Cloudflare 橙云），两边**都**要加上那一层的网段：Caddyfile 全局块里的 `trusted_proxies static <网段…>` 和 `core.json` 的 `http.trustedProxies`。只配一边的后果：要么所有人在限流器眼里是同一个地址，要么任何人都能伪造 `X-Forwarded-For`。

### 2.11 `labtex` 命令与 doctor

```bash
ln -sf /opt/labtex/deploy/labtex /usr/local/bin/labtex
labtex doctor
```

`labtex` 总以 labtex 用户身份运行（root 调用时自动 `runuser`），否则 SQLite 会在库旁边留下 root 的 `-wal` / `-shm`，core 就打不开库了。`doctor` 检查 node / git 版本、配置、数据目录权限（`labtex.db`（含 -wal、-shm）、`git/`、`tmp/` 对组不可读，`blobs/` 2750、`builds/` 2770）、磁盘、数据库、最新一份备份有多旧（4.1）、worker 的 `/v1/health`、`worker.json` 与 core 是否指向同一组目录和密钥、`workRoot` 是不是 tmpfs、前端构建是否预压缩；有 FAIL 就以非 0 退出。没有 FAIL 再往下（这时有两条 WARN 是正常的："还没有管理员"做完 2.12 消失，"还没有备份"做完 4.1 消失）。

其他命令：`labtex --help`；`labtex verify [--full]`；`labtex backup <dir>`；`labtex restore <dir>`；`labtex backup:prune <root>`；`labtex admin:create`；`labtex user:create`。

### 2.12 建管理员

二选一：

1. **引导邀请链接**：用户表为空时，core 第一次启动会打印一个管理员邀请链接（24 小时内有效、只能用一次）：

   ```bash
   journalctl -u labtex-core --no-pager | grep -A1 '还没有任何用户'
   ```

   在浏览器里打开它，填用户名、显示名和密码，注册成管理员。过期了重启一次 core 会再打印一个（只要还没有用户）。
2. **命令行**：

   ```bash
   labtex admin:create --username kai --display-name 'Kai'      # 打印一次性的临时密码，首次登录必须改
   # 或者自己设密码（从标准输入读第一行）：
   read -rs PW && printf '%s\n' "$PW" | labtex admin:create --username kai --display-name 'Kai' --password-stdin; unset PW
   ```

### 2.13 发第一条邀请链接

管理员登录后：**管理 → 邀请**（`/admin/invites`；“管理”在组名下的菜单里）→ 生成邀请，角色选"成员"，设有效期（最长由"邀请最长有效期"决定，缺省 720 小时）和次数。链接**只在生成时显示一次**，复制后发到组里的群；丢了只能撤销旧链接、重新生成。

- 只是请人来看或改某一篇论文时，用论文的"共享"对话框发论文邀请：通过它注册的是 guest，只能看到被邀请的论文和它的话题。
- 只能邀请注册：没有开放注册入口。

### 2.14 上线验收

- [ ] `labtex doctor` 全部 OK；`labtex verify` 全部 OK。
- [ ] 编译 worker 的生产验证：按 `crates/labtex-worker/PRODUCTION-CHECKLIST.md` 逐条做、把结果填进去（开发机没有 TeX Live，latexmk 参数、格式缓存、memoize、EPS、字体这些只能在这台机器上验证；第 10 条是 systemd 系统实例下的 `ExecStartPre=selftest` + `Delegate=yes`）。
- [ ] worker 看不到库和仓库：`labtex-worker.service` 用 `TemporaryFileSystem=` 把数据目录换成空的只读 tmpfs，只绑回 `blobs/`（只读）和 `builds/`（2.9）。这一点开发机只在 systemd 用户实例里验证过，在这台机器的系统实例下要再查一次。要在 core 建好 `labtex.db` 之后做（2.9 启动 core 时就建了）。selftest 第 8 项替代不了这一步：库被遮住和库还没建，它报的都是 "does not exist yet"。

  ```bash
  test -s /var/lib/labtex/labtex.db && test -d /var/lib/labtex/git && echo present   # 在宿主上，库和 git/ 都在
  pid="$(systemctl show -P MainPID labtex-worker)"                  # 0 表示 worker 没在运行
  nsenter -t "$pid" -m ls -A /var/lib/labtex                        # 期望只有 blobs 和 builds
  nsenter -t "$pid" -m cat /var/lib/labtex/labtex.db > /dev/null    # 期望失败：No such file or directory
  nsenter -t "$pid" -m touch /var/lib/labtex/blobs/.probe           # 期望失败：Read-only file system
  ```
- [ ] 两个人各开一个浏览器：建频道、建论文、同时输入、自动编译出 PDF、在频道里看到"正在编辑"的论文。
- [ ] 回到 1.6：每种网络上量一次 PDF 首屏和工作区首开，填进 1.7 的表。
- [ ] 第 4 章：每日备份已开、手动跑过一次；异地那边（4.2）拿到了这一份，学校机器上的快照也有了；一周内做一次恢复演练（4.3）。

### 2.15 注意事项：缓存头、Service Worker、上传上限、source map

- **不要改缓存头**：`/sw.js` 和 `index.html` 由 core 发 `no-cache`，`/assets/*` 发 `immutable`。Caddy 上不要加覆盖 `Cache-Control` 的 `header` 指令；前面有 CDN 时同样不得给 `/sw.js`、`index.html` 加长缓存，否则用户收不到新版。
- **Service Worker 只在 HTTPS 下注册**（localhost 例外）。纯 HTTP 的内网地址上没有离线外壳和"新版本可用"提示。
- **上传上限**：`core.json` 的 `http.maxBodyBytes` ≤ Caddy 的 `request_body max_size` ≤ 前面 CDN / 隧道的上限（Cloudflare 免费版 100 MB）。它和管理页的"单个文件上传上限"（`limits.maxUploadMb`）是两回事：后者管业务，前者是所有请求的硬上限。
- **source map**：`packages/web/dist` 里有 `*.map` 和 `.vite/manifest.json`（构建时 Service Worker 插件和体积预算要读），但 core 不对外提供它们：任何 `*.map` 路径和 `/.vite/*` 都回 404，不会落到 SPA 页面。不需要删文件（manifest 要留着，构建和预算要用）；1.6 节的测量改从公开的 `/sw.js` 找 pdf.worker 的文件名。

### 2.16 只能用 Ubuntu 24.04 时：放行 bwrap

Ubuntu 23.10 起默认 `kernel.apparmor_restrict_unprivileged_userns = 1`，bwrap 创建不了 user namespace，`labtex-worker selftest` 第 1 项会失败并打印下面两条命令：

```bash
install -m 0644 deploy/apparmor-bwrap /etc/apparmor.d/bwrap
apparmor_parser -r /etc/apparmor.d/bwrap
systemctl restart labtex-worker && journalctl -u labtex-worker -n 30 --no-pager
```

这个 profile 只对 `/usr/bin/bwrap` 放开 `userns`。bwrap 从源码装在 `/usr/local/bin` 时，把文件里的路径一起改掉。不要用关掉整个 sysctl 的办法。

---

## 3. 主机规格（10–30 人）

| 项 | 建议 | 说明 |
|---|---|---|
| CPU | 4 核起，8 核从容 | 编译并发由核数决定：worker 自动槽位 `slots = max(1, min(⌊nproc/2⌋, ⌊(内存MB − 2048) / compile.memoryMb⌋, 12))`，4 核 8 GB → 2 个，8 核 16 GB → 4 个 |
| 内存 | 8 GB 起，16 GB 推荐 | 每个编译作业默认上限 2 GB（`compile.memoryMb`）；core 的 unit 上限 8 GB；tmpfs 热目录 8 GB 是上限，不是常驻占用 |
| 磁盘 | SSD 60 GB 起 | TeX Live full 约 4.8 GB（不含文档和源码，生产机实测）+ 数据（SQLite、blob、git 仓库）+ 产物（每个项目保留 10 个构建）+ 格式缓存（2 GB 上限）+ 本机备份。本机备份 ≈ 11 ×（`labtex.db` + 当天有改动的论文的 git 包）+ 全部 blob 一份：保留 7 份日备、4 份周备，每份都有一份完整的库；blob 和当天没改动的论文的包是硬链接，不重复占空间 |
| 带宽 | 5 Mbps 起，10–30 Mbps 更好 | 决定 PDF 首屏和首次加载；按流量计费时把峰值带宽设高。入口资源 br 后约 100 KB，编辑器和 PDF 的 chunk 另算 |
| 线路 | 三网精品回程 | 第 1 章；海外成员：欧美到香港和到大陆的 RTT 相近，日韩新等亚洲成员到香港明显更快 |
| 系统 | Debian 12 / 13 | Ubuntu 只在必须时用 24.04，并按 2.16 放行 bwrap |

- 精品线带宽通常窄：同样的钱，宁可要 10 Mbps 的精品回程，也不要 100 Mbps 的普通 BGP。
- 磁盘快满时 `labtex doctor` 先警告（< 5 GiB 或 < 10%）再失败（< 1 GiB）。
- 磁盘真满了的时候 `/healthz` 变红：dataDir 所在文件系统剩余不到 64 MiB，或最近 60 s 里数据库写失败过（SQLITE_FULL / IOERR），返回 503 和 `{"ok":false,…,"storage":"low_disk"}`（或 `"write_failed"`）；外部监控只看状态码就够了。这段时间里存不进去的编辑留在 core 内存里，每 15 s 重试一次，腾出空间后自动落盘，所以先腾空间，再考虑重启 core。

---

## 4. 备份、异地备份与恢复演练

`labtex backup <dir>` 在 core 运行中也能做，产出：

- `labtex.db`：`VACUUM INTO` 的一致副本（`manifest.json` 里有 sha256 和 `integrity_check` 结果）；
- `blobs/`：硬链接（内容寻址、不可变），对上一份备份是增量；
- `git/<项目id>.bundle`：每个项目仓库的 `git bundle --all`（数据库先复制、仓库后打包，所以库里记的提交一定在包里）；和上一份备份比 ref 没变的仓库（大多数论文的大多数日子）直接硬链接上一份的包，不再存一份；
- `manifest.json`：最后写；没有它的目录是没做完的备份。

不备份 `builds/` 和 worker 的缓存：`labtex restore` 同时删掉库里指向 `builds/` 的编译记录，论文第一次打开时（PDF 那一栏开着）自动重新编译，关了自动编译的论文点一下"编译"。`/etc/labtex` 另外备份（4.4）。

### 4.1 每日备份（systemd timer）

```bash
install -m 0644 deploy/labtex-backup.service deploy/labtex-backup.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now labtex-backup.timer
systemctl start labtex-backup.service && journalctl -u labtex-backup -n 30 --no-pager   # 先手动跑一次
ls /var/backups/labtex && systemctl list-timers labtex-backup.timer
```

- 每天北京时间 03:30（不管主机时区）跑 `deploy/labtex-backup.sh`：`labtex backup /var/backups/labtex/<日期>` → `labtex backup:prune` 保留 7 份日备、4 份周备（每个 ISO 周最新的一份）→ 设了推送目的地时同步到异地（4.2 B、C；推荐的 4.2 A 是学校的机器自己来拉）。
- 设置写在 `/etc/labtex/backup.env`（可选，见脚本开头的说明）：`LABTEX_BACKUP_ROOT`、`LABTEX_BACKUP_KEEP_DAILY`、`LABTEX_BACKUP_KEEP_WEEKLY`、`LABTEX_BACKUP_OFFSITE`、`LABTEX_BACKUP_SSH`、`LABTEX_BACKUP_RESTIC_REPOSITORY`。
- 备份目录要和 `/var/lib/labtex` 在同一个文件系统，blob 才是硬链接；不在同一个时会退回到"从上一份备份硬链接"，再不行才复制。
- 单元给备份任务的可写路径只有一项 `/var`，同时包住数据目录和备份目录，**不要拆成两项**：`ProtectSystem=strict` 下 `ReadWritePaths=` 的每一项都是单独的挂载点，跨挂载点建不了硬链接（EXDEV，同一个文件系统也一样），每晚就会把全部 blob 复制一遍。`labtex backup` 发现备份和数据在同一个文件系统、blob 却没链上时，会在日志里打印一条 note。
- **备份目录换到 `/var` 以外（`LABTEX_BACKUP_ROOT`）时还要多做两步**：建好这个目录；再用 drop-in 把它加进单元的 `ReadWritePaths=`。单元是 `ProtectSystem=strict`，备份任务只能写 `ReadWritePaths=` 列出的路径（默认只有 `/var`）。漏了这两步，每晚的备份都会失败，脚本在日志里打印原因后退出 1。drop-in 里的 `ReadWritePaths=` 是追加，原来的 `/var` 还在。这样的目录是另一个挂载点：第一份备份复制全部 blob，之后每份从上一份硬链接。`labtex doctor` 也要知道它（`--backup-root`，见下一条）：

```bash
install -d -o labtex -g labtex -m 0700 /srv/labtex-backups          # 举例；和 /var/lib/labtex 同一个文件系统
install -d -m 0755 /etc/systemd/system/labtex-backup.service.d
printf '[Service]\nReadWritePaths=/srv/labtex-backups\n' > /etc/systemd/system/labtex-backup.service.d/backup-root.conf   # 等于在 systemctl edit 里写这两行
[ -e /etc/labtex/backup.env ] || install -m 0600 -o root -g root /dev/null /etc/labtex/backup.env
echo 'LABTEX_BACKUP_ROOT=/srv/labtex-backups' >> /etc/labtex/backup.env
systemctl daemon-reload && systemctl start labtex-backup.service && journalctl -u labtex-backup -n 30 --no-pager
labtex doctor --backup-root /srv/labtex-backups
```

- **备份停了要有人知道**。主机换了指纹、学校机器的盘满了、密钥被撤销，每晚的任务都只是在日志里失败一次。`labtex doctor` 看最新一份完整备份是什么时候做的：超过 36 小时 WARN，超过 72 小时 FAIL。每周跑一次 `labtex doctor`，或者给备份加一个失败通知（`OnFailure=`；curl 那一行按你用的通知服务改，群机器人的 webhook、邮件网关都行，**UNVERIFIED**）：

```bash
cat > /etc/systemd/system/labtex-backup-failed.service <<'UNIT'
[Unit]
Description=Report a failed labtex backup

[Service]
Type=oneshot
ExecStart=/usr/bin/curl -fsS -m 20 --data-urlencode "text=labtex backup failed on %H: journalctl -u labtex-backup" <通知地址>
UNIT
install -d -m 0755 /etc/systemd/system/labtex-backup.service.d
printf '[Unit]\nOnFailure=labtex-backup-failed.service\n' > /etc/systemd/system/labtex-backup.service.d/on-failure.conf
systemctl daemon-reload && systemctl start labtex-backup-failed.service    # 试一次：通知应该到
```

  异地那份由学校的机器自己检查：4.2 的 `labtex-snapshot` 在两天没有新备份时退出非 0。

### 4.2 异地备份

本机备份防不了机器整台丢失，**每天要有一份到另一台机器上**。异地那份还要防这台主机被攻破：core 以 labtex 用户运行，labtex 用户读得到的密钥，core 里的一个漏洞也就用得上。所以这台主机上不该有能删改异地备份的凭据，异地那边还要自己留几天的快照。三种做法，A 最好：

**A. 学校的机器每天来拉（推荐）**。主机上没有任何能登录学校机器的东西；学校机器的那把密钥在主机上被限制成"只能读 `/var/backups/labtex`"（`rrsync -ro`）。即使主机被攻破、本机备份被删光，下一次拉取把镜像也清空了，学校那边前 30 天的快照还在（快照属于学校机器的 root，镜像里的文件改不到它们）。`rsync -aH` 保留日备之间的硬链接，异地和本机一样每个 blob 只存一份。

（**UNVERIFIED**：开发机上没有 rsync，`rrsync` 的限制和下面两个学校机器上的脚本都没有实际跑过；上线时按本节最后的验收逐条确认。）

在学校的机器上（以 root）：准备目录、拉取用的密钥和两个脚本。`hk` 是这台主机在学校那边的名字，以后迁移的新主机用另一个名字（5.4），两台机器的备份永远不进同一个目录。

```bash
apt install -y rsync
install -d -m 0700 /srv/labtex-backup /srv/labtex-backup/hk /srv/labtex-backup/snapshots
ssh-keygen -t ed25519 -N '' -C labtex-pull -f /root/.ssh/labtex_pull
cat /root/.ssh/labtex_pull.pub
cat > /usr/local/sbin/labtex-pull <<'SH'
#!/bin/sh
# labtex-pull <名字> <主机IP>：把那台 labtex 主机的 /var/backups/labtex 镜像到 /srv/labtex-backup/<名字>/
set -eu
rsync -aH --delete --partial -e 'ssh -i /root/.ssh/labtex_pull -o BatchMode=yes' "root@$2:./" "/srv/labtex-backup/$1/"
SH
cat > /usr/local/sbin/labtex-snapshot <<'SH'
#!/bin/sh
# labtex-snapshot <名字>：/srv/labtex-backup/<名字>/ 的当日快照，属于 root；没变的文件硬链接上一份快照；保留 30 份。
# 两天内没有新的完整备份（manifest.json）就报错退出。
set -eu
mirror=/srv/labtex-backup/$1
snaps=/srv/labtex-backup/snapshots
today=$snaps/$1-$(date +%F)
if [ ! -e "$today" ]; then
  prev=$(ls -d "$snaps/$1"-????-??-?? 2>/dev/null | tail -n 1 || true)
  rm -rf "$today.tmp"
  rsync -aH --no-owner --no-group ${prev:+--link-dest="$prev"} "$mirror/" "$today.tmp/"
  mv "$today.tmp" "$today"
  ls -d "$snaps/$1"-????-??-?? | head -n -30 | xargs -r rm -rf
fi
if [ -z "$(find "$mirror" -mindepth 2 -maxdepth 2 -name manifest.json -mmin -2880)" ]; then
  echo "labtex-snapshot: no complete backup newer than two days in $mirror" >&2
  exit 1
fi
SH
chmod 0755 /usr/local/sbin/labtex-pull /usr/local/sbin/labtex-snapshot
```

在 labtex 主机上（以 root）：把这把公钥加进 root 的 `authorized_keys`，前面带上限制。`command=` 让这把钥匙只能跑只读的 rsync，范围是备份目录；`restrict` 关掉终端、端口转发等其余一切：

```bash
command -v rrsync        # Debian 12/13 的 rsync 包里有 /usr/bin/rrsync（Python 脚本，要 python3）；没有就到 /usr/share/doc/rsync/ 里找
echo 'restrict,command="rrsync -ro /var/backups/labtex" ssh-ed25519 AAAA…（学校机器上打印的那一行） labtex-pull' >> /root/.ssh/authorized_keys
```

回到学校的机器（它要能连到主机的 22 端口，2.2 已经放行）：先连一次，核对主机指纹（和主机上 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 的输出对一下）后回答 yes；脚本带 `BatchMode=yes`，自己不会问。再手动跑一次，然后交给 cron。`<主机IP>` 写 IP、不写域名：迁移切 DNS 以后，域名会指到新机。北京时间 05:30，主机 03:30 的备份早就做完了（学校机器的时区不是北京时间就换算一下）：

```bash
ssh -i /root/.ssh/labtex_pull root@<主机IP> true      # 记下主机指纹；随后 rrsync 拒绝执行 true，正说明限制生效了
/usr/local/sbin/labtex-pull hk <主机IP> && /usr/local/sbin/labtex-snapshot hk && ls /srv/labtex-backup/hk /srv/labtex-backup/snapshots
echo '30 5 * * * root /usr/local/sbin/labtex-pull hk <主机IP> && /usr/local/sbin/labtex-snapshot hk' > /etc/cron.d/labtex-backup
```

cron 把出错的输出发给学校机器的 root（那台机器能发邮件时）；没有邮件就隔几天看一眼 `ls /srv/labtex-backup/snapshots`。主机上的 `LABTEX_BACKUP_OFFSITE` 保持不设。学校机器要的空间 ≈ 镜像（和主机的备份目录一样大）+ 30 天里每天的 `labtex.db` 和改过的论文的包；blob 和没变的文件在快照之间是硬链接。

**B. 主机推送到学校的机器**（学校的机器不能主动连主机时，例如它的出口被限制）。这时主机上就有一把能写学校机器的密钥，而 core 读得到它（同一个用户），所以学校那边要把它限制住：只能用 rsync 写 `/srv/labtex-backup/hk` 这一个目录（`rrsync -wo`，不能读、不能出这个目录），快照照样由学校机器的 root 做（A 里的 `labtex-snapshot`），这个账号碰不到快照。被攻破的主机最多能把镜像改坏，改不了快照。

在学校的机器上（以 root）：按 A 建好目录和 `labtex-snapshot`（`labtex-pull` 和拉取用的密钥不需要），再建一个专用账号，`hk` 目录交给它；上一级目录只给它穿过的权限，`snapshots/` 仍是 root 的 0700：

```bash
useradd --create-home --shell /bin/sh labtex-backup
chmod 0711 /srv/labtex-backup
install -d -o labtex-backup -g labtex-backup -m 0700 /srv/labtex-backup/hk ~labtex-backup/.ssh
```

在 labtex 主机上（以 root）：密钥放在 `/etc/labtex`，不放 labtex 的家目录：家目录就是数据目录，core 能写，在那里放一个 `~/.ssh/config`（例如带 `ProxyCommand`）就能让备份任务替它执行命令。core 的单元把 `/etc` 挂成只读，这里它改不了；备份脚本调 ssh 时也总带 `-F none`，不读任何 ssh 配置文件：

```bash
ssh-keygen -t ed25519 -N '' -C labtex-offsite -f /etc/labtex/offsite_ed25519 && chown labtex:labtex /etc/labtex/offsite_ed25519
ssh-keyscan -t ed25519 backup.school.example > /etc/labtex/offsite_known_hosts
ssh-keygen -lf /etc/labtex/offsite_known_hosts      # 和学校机器上 ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub 的输出对一下
cat /etc/labtex/offsite_ed25519.pub
```

学校的机器上：把公钥加进 `~labtex-backup/.ssh/authorized_keys`，带上限制，并让 cron 做快照：

```bash
echo 'restrict,command="rrsync -wo /srv/labtex-backup/hk" ssh-ed25519 AAAA…（主机上打印的那一行） labtex-offsite' >> ~labtex-backup/.ssh/authorized_keys
chown labtex-backup:labtex-backup ~labtex-backup/.ssh/authorized_keys && chmod 0600 ~labtex-backup/.ssh/authorized_keys
echo '30 5 * * * root /usr/local/sbin/labtex-snapshot hk' > /etc/cron.d/labtex-backup
```

回到 labtex 主机：`/etc/labtex/backup.env` 由 systemd 以 root 身份读入（`EnvironmentFile=`），再作为环境变量交给以 labtex 身份运行的备份脚本，所以它**只需要 root 可读，一律 `0600 root:root`**（C 的对象存储密钥也写在这里，worker 的用户在 labtex 组里，组可读就等于沙箱一旦被突破就能拿到）。已经有这个文件时只追加（4.1 可能写过 `LABTEX_BACKUP_ROOT`）：

```bash
[ -e /etc/labtex/backup.env ] || install -m 0600 -o root -g root /dev/null /etc/labtex/backup.env
cat >> /etc/labtex/backup.env <<'EOF'
LABTEX_BACKUP_OFFSITE=labtex-backup@backup.school.example:.
LABTEX_BACKUP_SSH=ssh -F none -i /etc/labtex/offsite_ed25519 -o UserKnownHostsFile=/etc/labtex/offsite_known_hosts -o BatchMode=yes
EOF
runuser -u labtex -- ssh -F none -i /etc/labtex/offsite_ed25519 -o UserKnownHostsFile=/etc/labtex/offsite_known_hosts \
  labtex-backup@backup.school.example 'ls /'     # 期望被拒（rrsync 只接受 rsync）：限制生效了
systemctl start labtex-backup.service && journalctl -u labtex-backup -n 30 --no-pager
```

目的地写成 `:.`：在 `rrsync` 下路径相对于限定的目录，`.` 就是 `/srv/labtex-backup/hk`。

**C. 对象存储（restic，加密、去重）**（**UNVERIFIED**：本机没有 restic 和对象存储）：

```bash
apt install -y restic
# 备份脚本以 labtex 身份读密码文件：属主 labtex，0600
install -m 0600 -o labtex -g labtex /dev/null /etc/labtex/restic.password && head -c 32 /dev/urandom | base64 > /etc/labtex/restic.password
[ -e /etc/labtex/backup.env ] || install -m 0600 -o root -g root /dev/null /etc/labtex/backup.env
cat >> /etc/labtex/backup.env <<'EOF'
LABTEX_BACKUP_RESTIC_REPOSITORY=s3:https://<endpoint>/<bucket>/labtex
RESTIC_PASSWORD_FILE=/etc/labtex/restic.password
AWS_ACCESS_KEY_ID=<key>
AWS_SECRET_ACCESS_KEY=<secret>
EOF
chown root:root /etc/labtex/backup.env && chmod 0600 /etc/labtex/backup.env    # 含对象存储密钥：只有 root 可读
# 一次性的 init 以 root 执行（labtex 读不到 backup.env，它也不需要读）
(set -a; . /etc/labtex/backup.env; restic -r "$LABTEX_BACKUP_RESTIC_REPOSITORY" init)
```

restic 按内容去重，硬链接的 blob 不会重复上传；脚本每次备份后执行 `restic backup` 和 `restic forget --group-by host,tags --keep-daily 7 --keep-weekly 4 --prune`（每份快照的路径都不同，按 restic 缺省的 host,paths 分组，每份都自成一组、永远删不掉）。**restic 的密码丢了，备份就打不开**：把 `restic.password` 另外存一份在离线的地方。备份任务运行时，对象存储的密钥就在 labtex 用户的进程环境里；存储那边能开版本保留（或对象锁定）就开上，误删、被删都还能找回。

**验收**（A、B 都做）：学校机器上 `ls /srv/labtex-backup/hk` 有当天的日期目录、里面有 `manifest.json`；`ls /srv/labtex-backup/snapshots` 有 `hk-<日期>`；`/usr/local/sbin/labtex-snapshot hk; echo $?` 是 0。用那把受限的钥匙执行别的命令（A：在学校机器上 `ssh -i /root/.ssh/labtex_pull root@<主机IP> 'ls /'`；B：上面 `ls /` 那一行）要被拒。

### 4.3 恢复演练（上线一周内做一次，之后每学期一次）

在**另一台机器**上（学校的机器或一台临时的云主机）做，不碰线上。演练机**不申请证书、不改 DNS、不改 hosts**：域名的 A 记录指着线上那台，Let's Encrypt 的验证会落到线上，演练机申请不到证书；线上发 HSTS（Caddyfile），用过线上的浏览器也不让你点过自签证书的警告。所以演练机的 core 照常只听 `127.0.0.1:3001`，浏览器经 SSH 隧道用 `http://localhost:3001` 访问，`publicUrl` 也写这个（Origin 检查只认 `publicUrl`）：

1. 按第 2 章装到 2.9 的"`install` 两个 unit"为止（TeX Live、node、worker、目录、配置），**不启动 core**，2.10 不做。2.9 里改 `publicUrl` 的那行 `sed` 换成下面这行（http 下会话 cookie 不能带 Secure，`labtex doctor` 对 localhost 的 http 不报警）：

   ```bash
   sed -i -e 's|"publicUrl": *"[^"]*"|"publicUrl": "http://localhost:3001"|' -e 's|"cookieSecure": *true|"cookieSecure": false|' /etc/labtex/core.json
   ```
2. 把一份备份拷过来（4.2 A 的目录；要更早的就从 `snapshots/hk-<日期>/<日期>/` 拷）：`rsync -aH root@backup.school.example:/srv/labtex-backup/hk/<日期>/ /var/backups/labtex/<日期>/ && chown -R labtex:labtex /var/backups/labtex`。
3. 恢复（目标数据目录必须是空的；`blobs/`、`git/` 等空目录可以已经存在）：

   ```bash
   labtex restore /var/backups/labtex/<日期>
   ```

   它校验 `labtex.db` 和每个 bundle 的 sha256 → 放回 `labtex.db`（0600）→ 把 blob 硬链接或复制回 `blobs/`（目录 2750、文件 0440）→ 每个 `git/<id>.bundle` 执行 `git clone --mirror` 回 `git/<id>.git` → 最后跑一遍 `labtex verify --full`。备份里没有 `builds/`，所以它同时删掉库里的编译记录（输出里有条数）：论文第一次打开时（PDF 那一栏开着）自动重新编译，关了自动编译的论文点一下"编译"。
4. `systemctl start labtex-worker labtex-core`。在你自己的电脑上开隧道，再用浏览器的**无痕窗口**打开 `http://localhost:3001`（关掉无痕窗口，演练留下的 cookie、Service Worker 和 IndexedDB 就都清掉了，不会和别的 localhost 页面混在一起）。本机的 3001 被占用时，两边一起换，例如 `-L 13001:127.0.0.1:3001` 配 `"publicUrl": "http://localhost:13001"`，改完重启 core：

   ```bash
   $ ssh -N -L 3001:127.0.0.1:3001 root@<演练机>
   ```

   登录、打开一篇论文（等它编译出 PDF）、看历史和 diff、看频道消息和附件。
5. 记下从拿到备份到能用花了多久；有任何一步不顺，回来改这一章。
6. 演练机不再用时：`systemctl disable --now labtex-core labtex-worker`，删掉 `/var/lib/labtex` 和 `/var/backups/labtex`（里面是全组的数据）。

### 4.4 备份之外的东西

- `/etc/labtex`（`core.json`、`worker.json`、`backup.env`）：改过以后 `tar czf /root/etc-labtex-$(date +%F).tgz /etc/labtex` 存一份到异地。`worker.secret` 丢了也没关系，重新生成即可（附录 B.3）。
- Caddy 的证书：不用备份。新机器上的 Caddy 在域名**已经解析到它**之后自动申请（迁移时的顺序见 5.2、5.4）；恢复演练的机器不申请（4.3）。
- 组员浏览器里**还没同步的修改**（离线时写进 IndexedDB 的）不在服务器上，备份不到：迁移、恢复之前请大家确认离线横幅没有出现。

---

## 5. 迁移到大陆多线 BGP（ICP 备案之后）

学校或单位能做 ICP 备案以后，迁到大陆**明确含教育网**的全动态多线 BGP 云（华为云官方已列出教育网；阿里云、腾讯云要售前书面确认，或者从校园网跑 mtr 实测），机房放在成员集中的大区。数据只有 SQLite、blob 和 git 仓库，迁移就是一次备份恢复。

### 5.1 备案在先

- ICP 备案 3–22 个工作日（初审 1–2 天 + 管局 1–20 天，管局阶段无法加快）；网站开通后 30 日内做公安联网备案。聊天属于"交互式服务"，有的地方要求到网警现场审查。
- 用 edu.cn 子域名时，要学校以单位主体在这家云厂商做**接入备案**，不能直接沿用学校原有的备案。
- 未备案的域名解析到大陆云主机会被阻断（HTTPS 也打不开）。备案期间香港那台照常用。

### 5.2 新机准备

- 按第 1 章的方法先测线路（从三网家宽、校园网、手机流量测新机）。
- 按第 2 章装好：系统、防火墙、sysctl（与香港相同）、TeX Live、node、worker、Caddy（2.5 的软件）、两个 unit、`labtex` 命令。**先不启动 core**（worker 可以启动，跑一次 `selftest`）。
- `/etc/labtex/core.json` 的 `publicUrl` 改成备案域名。
- **Caddy 的站点先不启用**（2.10 只做一半）。域名还解析到香港时就让新机的 Caddy 接这个域名，它申请证书会一直失败，失败后的重试间隔越拉越长，切完 DNS 也可能要等很久才再试；用户那边看到的是证书错误，而且因为 HSTS 点不过去。先把站点配置写到别处、只检查语法，5.4 切完 DNS 再装上（换了新域名、新域名一开始就指着新机的，可以照 2.10 直接做）：

  ```bash
  sed 's/tex.lab.example/<备案域名>/' deploy/Caddyfile > /etc/caddy/Caddyfile.labtex
  caddy validate --config /etc/caddy/Caddyfile.labtex --adapter caddyfile
  ```
- 提前一天把旧域名 A 记录的 TTL 调到 300 秒。

### 5.3 切换窗口（预计 10–30 分钟，提前在频道里通知）

请大家先确认"已全部同步"（离线横幅不出现），然后：

```bash
# 旧机（香港）
systemctl stop labtex-core labtex-worker
systemctl disable --now labtex-backup.timer        # 否则它每晚照做旧数据的备份，推送模式（4.2 B）下还会把异地那份镜像成旧的
labtex backup /var/backups/labtex/final
rsync -aH /var/backups/labtex/final/ root@<新机>:/var/backups/labtex/final/

# 新机（大陆）
chown -R labtex:labtex /var/backups/labtex/final
labtex restore /var/backups/labtex/final          # 放回库、blob（权限 2750 / 0440）、仓库（git clone --mirror），再 verify --full
systemctl start labtex-worker labtex-core
labtex doctor
```

`builds/` 不迁：`restore` 同时删掉库里的编译记录，论文第一次打开时（PDF 那一栏开着）自动重新编译，关了自动编译的论文点一下"编译"。`restore` 的输出里 `verify --full` 全部 OK 才继续。

### 5.4 切 DNS 与收尾

- 把 A 记录改到新机。TTL 已经是 300 秒，几分钟内生效。确认解析已经变了（在新机上查，再从组员的网络查一次），再装上 5.2 准备好的站点配置，看着证书申请下来：

  ```bash
  getent ahostsv4 <域名> | head -1          # 返回新机的 IP
  install -m 0644 /etc/caddy/Caddyfile.labtex /etc/caddy/Caddyfile && systemctl restart caddy
  journalctl -u caddy -f                    # 等到 "certificate obtained successfully"
  $ curl -sI https://<域名>/healthz | head -1   # HTTP/2 200
  ```

  申请失败时按 2.2、2.4 查（80/443 放行了没有、解析生效了没有），改好以后 `systemctl restart caddy`：restart 会马上重新申请，不用等 Caddy 自己的退避重试。
- **域名不变**时用户无感：会话 cookie 和 IndexedDB 按来源（域名）存。**换了域名**要重新登录，旧域名下 IndexedDB 里没同步的修改迁不过去——所以 5.3 之前一定要确认全部同步。
- 旧机保留一周、不启动 core、备份定时器已停（5.3）（只读兜底：有问题时用 `/var/backups/labtex/final` 可以随时回滚），确认无误后退订。
- 重新做第 4 章：每日备份、异地备份、恢复演练。**异地备份给新机一个新名字和新目录**（4.2 里的 `hk` 换成例如 `bgp`），不要和旧机共用一个目录：两台机器都对同一个目录做 `rsync --delete`，后同步的那台会删掉另一台的备份。拉取模式：把学校机器那把公钥按 4.2 A 加到新机，cron 里换成 `labtex-pull bgp <新机IP> && labtex-snapshot bgp`；推送模式：新机按 4.2 B 生成自己的密钥，学校那边新建 `/srv/labtex-backup/bgp` 和它的那一行 `authorized_keys`。旧机退订时，在学校机器上删掉旧机的 cron 那一行或 `authorized_keys` 那一行；`/srv/labtex-backup/hk` 和 `hk-*` 快照等新机攒够一周的备份再删。

### 5.5 可选：香港精品线小机器做海外入口

日韩新等亚洲成员受益（欧美成员直连大陆和经香港 RTT 相近）。香港入口只跑 Caddy，反代到大陆源站：

```
tex.example.edu.cn {
	reverse_proxy https://<大陆源站 IP>:443 {
		header_up Host tex.example.edu.cn
		flush_interval -1
		transport http {
			tls_server_name tex.example.edu.cn
		}
	}
}
```

- `header_up Host` 和 TLS SNI 都要用**已备案域名**，否则源站的 80/443 会被云厂商当成未备案拦截。
- Origin 检查只认 `publicUrl` 的来源，所以海外入口也用**同一个域名**，用 GeoDNS 按地区解析到香港入口，不另起域名。
- 香港入口的 IP 要**同时**加进大陆源站 Caddy 的 `trusted_proxies static <香港 IP>` 和 core 的 `http.trustedProxies`（2.10），否则海外成员在限流器眼里都是同一个地址。
- 香港入口自己的 Caddy 不需要 `trusted_proxies`（直连它的就是用户）。
- **源站的证书**（**UNVERIFIED**：下面两种做法都还没有实际做过）。Let's Encrypt 的验证节点都在大陆以外，按 GeoDNS 解析到的是香港入口，所以源站的 Caddy 用缺省的 HTTP-01 / TLS-ALPN-01 **申请不到、也续不了**证书（香港入口的 Caddy 在 443 上终结 TLS，也只回答它自己的验证）。下面两种做法选一种，上线前按最后一条验收：
  1. **DNS-01（推荐，与解析结果无关）**：源站换成带 DNS 服务商模块的 Caddy（`caddy add-package github.com/caddy-dns/<服务商>`，或用 xcaddy 自己编译），站点块里写 `tls { dns <服务商> <API 凭据> }`。edu.cn 子域名的 DNS 由学校网络中心管理、通常没有 API；这时请网络中心把 `_acme-challenge.tex.example.edu.cn` CNAME 到一个有 API 的区，再按 Caddy 文档配置 DNS 验证的覆盖域名（子指令名以所用 Caddy 版本的 `tls` 文档为准）。
  2. **HTTP-01 转发**：香港入口把 80 端口上的 `/.well-known/acme-challenge/*` 反代到源站的 80 端口（`Host` 保持为备案域名），源站只用 HTTP-01（`tls { issuer acme { disable_tlsalpn_challenge } }`）。香港入口自己的验证仍由它自己回答：Caddy 只拦截自己认识的令牌，不认识的才交给站点路由。香港入口的 Caddyfile 加上：

     ```
     http://tex.example.edu.cn {
     	handle /.well-known/acme-challenge/* {
     		reverse_proxy http://<大陆源站 IP>:80 {
     			header_up Host tex.example.edu.cn
     		}
     	}
     	handle {
     		redir https://{host}{uri} 308
     	}
     }
     ```
  - 验收：源站的 `journalctl -u caddy` 里能看到证书申请成功；在香港入口上执行 `curl -sS --resolve tex.example.edu.cn:443:<大陆源站 IP> https://tex.example.edu.cn/healthz`，不报证书错误；证书到期前 30 天左右再看一次续期日志（Caddy 会自动续期）。

---

## 附录 A：闲置机器 + 隧道

手头的闲置机器在 NAT 后面、没有公网 IPv4 时的几种入口。这些入口在大陆访问最慢，**只作省钱兜底或临时试用，不作正式入口**；每一种都要按第 1 章从大陆测延迟（A.6）。github.io 只能托管静态文件，不能跑后端，也不能把域名指到自己的机器，不采用。

闲置机器本身按第 2 章装（防火墙不用对外开 80/443，Caddy 视方案而定）。

### A.1 Cloudflare 命名隧道（Cloudflare Tunnel，免费；首选）

需要一个托管在 Cloudflare 的域名（eu.org 免费域名或便宜的付费域名）。

```bash
# 安装 cloudflared（Cloudflare 官方 apt 源或发行页的 .deb），然后：
cloudflared tunnel login                         # 浏览器里授权这个域名
cloudflared tunnel create labtex                  # 记下隧道 UUID，凭据写在 ~/.cloudflared/<UUID>.json
cloudflared tunnel route dns labtex tex.example.org
install -d -m 0755 /etc/cloudflared && cp ~/.cloudflared/<UUID>.json /etc/cloudflared/
cat > /etc/cloudflared/config.yml <<'EOF'
tunnel: <UUID>
credentials-file: /etc/cloudflared/<UUID>.json
ingress:
  - hostname: tex.example.org
    service: http://127.0.0.1:3001
  - service: http_status:404
EOF
cloudflared service install && systemctl enable --now cloudflared
```

- Caddy 可以省掉（Cloudflare 终止 TLS）。`core.json`：`publicUrl: "https://tex.example.org"`、`cookieSecure: true`；cloudflared 在本机，`http.trustedProxies` 用缺省值即可（客户端地址在 `X-Forwarded-For` 里）。
- 上传上限 100 MB：`http.maxBodyBytes` 的缺省值就是 100 MiB，不要调大。
- 空闲连接约 100 s 超时：SSE 25 s 心跳、WebSocket 20 s ping 已满足。
- 慢：大陆访问时上下行各要跨境一次；Cloudflare 的大陆节点（China Network）要 Enterprise 套餐加 ICP。

### A.2 为什么不能用 trycloudflare.com 快速隧道

`cloudflared tunnel --url http://127.0.0.1:3001` 给的 `*.trycloudflare.com` 地址**不能用**：

- **不支持 SSE**：我们的事件通道就是 SSE（`/api/events`），收不到任何事件——新消息、编译状态、在线状态全部失灵；
- 地址每次重启都变（`publicUrl` 和 Origin 检查跟着失效）；
- 并发上限 200；官方只建议测试用。

### A.3 Tailscale Funnel（快速试用）

免费送 `机器名.tailnet名.ts.net` 的 HTTPS 地址，只能用 443 / 8443 / 10000 端口，带宽有不可调的上限，还是 beta，relay 不在大陆。

```bash
tailscale funnel --bg 3001          # 参数以 `tailscale funnel --help` 为准
```

- 不需要 Caddy；tailscaled 在本机终止 TLS 再转给 core，`http.trustedProxies` 缺省即可。`publicUrl` 填 `https://<机器名>.<tailnet名>.ts.net`。
- 它是否写 `X-Forwarded-For` 为 **UNVERIFIED**：不写时所有人在 core 看来都是 127.0.0.1，登录限流会互相影响，只适合短期试用。

### A.4 frp 中转（稳定兜底）

最便宜的香港小 VPS 只跑 frps 和 Caddy，编译仍在闲置机器上。RTT 是两段相加，吞吐取两段的较小值；中转放大陆（同样要备案）优于放香港。

**关键：跨境中转时关掉 tcpMux，或改用 QUIC / KCP**。frp 默认 `transport.tcpMux = true`，把所有用户的 WebSocket、SSE、PDF 塞进 frpc↔frps 之间的一条 TCP，跨境段丢一个包全组一起卡。两端的 `tcpMux` 要一致。

VPS 上的 `frps.toml`（防火墙另外放行 TCP 7000；用 QUIC 时再放行 UDP 7000）：

```toml
bindPort = 7000
# quicBindPort = 7000
proxyBindAddr = "127.0.0.1"        # 转出来的端口只给本机的 Caddy 用
auth.token = "<随机长串>"
transport.tcpMux = false
```

闲置机器上的 `frpc.toml`：

```toml
serverAddr = "<VPS IP>"
serverPort = 7000
auth.token = "<同上>"
transport.tcpMux = false
# transport.protocol = "quic"      # 或者 "kcp"：丢包链路上更稳

[[proxies]]
name = "labtex"
type = "tcp"
localIP = "127.0.0.1"
localPort = 3001
remotePort = 3001
```

VPS 上的 Caddy 用 `deploy/Caddyfile`（`reverse_proxy 127.0.0.1:3001` 正好指向 frps 转出来的端口），域名的 A 记录指向 VPS。

- **真实 IP**：用 tcp 类型代理，字节原样转发，VPS 上 Caddy 写的 `X-Forwarded-For` 原样到达 core；core 看到的 socket 对端是本机的 frpc，所以 `http.trustedProxies` 缺省值仍然对。
- 也可以改用 WireGuard + nftables DNAT 做四层转发（**UNVERIFIED**）。

### A.5 公网 IPv6 直连（补充入口）

机器有公网 IPv6 时：DuckDNS 或 deSEC（dedyn.io）的免费 DDNS 名 + 证书（Caddy 自动申请；DNS 验证要用带对应 DNS 插件的 Caddy 构建），可以直连。但只有 IPv4 的网络（部分会场、酒店 Wi-Fi）连不上，IPv6 路径慢时 Happy Eyeballs 也不会回退，**不能作唯一入口**。

### A.6 每种入口都要做的验收

和第 1 章一样：三网家宽 + 校园网 + 手机流量，晚高峰，测

- `mtr` / NextTrace 到入口地址（隧道方案测到 Cloudflare / Tailscale / VPS 的入口 IP；frp 方案另外在 VPS 上测到闲置机器的那一段）；
- 1.6 的 PDF 首屏、工作区首开和纯带宽（`curl` 下载 pdf.worker）；
- 管理设置 → 网络 里的 p50 / p95。

---

## 附录 B：日常运维（升级、TeX Live 换版、常见故障）

### B.1 升级

```bash
cd /opt/labtex
labtex backup /var/backups/labtex/pre-upgrade-$(date +%F-%H%M)    # 升级前先备份：迁移在 core 启动时自动执行
git pull
npm ci && npm run build:web && npm prune --omit=dev
npm run build:worker && install -D -m 0755 target/release/labtex-worker /opt/labtex/bin/labtex-worker
install -m 0644 deploy/labtex-core.service deploy/labtex-worker.service /etc/systemd/system/ && systemctl daemon-reload
systemctl restart labtex-worker labtex-core
labtex doctor
```

- 中断 2–5 s，客户端的协同和 SSE 自动重连；开着的页面收到"新版本可用 · 刷新"提示；没刷新的页面按需加载到已删除的旧 chunk 时会自动重新加载一次。
- `labtex` 的写命令遇到"有未执行的迁移"会拒绝执行，先启动 core 让它迁移。
- 看一眼 `deploy/` 里的其他文件（Caddyfile、nftables、sysctl）有没有变：`git diff <旧版本> -- deploy/`。

**升级以后出了问题、要退回旧版本**：不能只 `git checkout` 旧版本再重启。新版本启动时已经把数据库迁移成了新结构，旧代码不认识它：core 拒绝启动（日志里 `startup failed`，写明是哪几个迁移不在本地，`systemctl status labtex-core` 一直在重启），`labtex` 的写命令会拒绝执行，`labtex doctor` 报 FAIL。真到了必须先让旧版本跑起来的紧急情况，可以在 core 的环境里加 `LABTEX_ALLOW_NEWER_SCHEMA=1`（`systemctl edit labtex-core` 写 `[Service]` / `Environment=LABTEX_ALLOW_NEWER_SCHEMA=1`）让它只警告不拒绝，但旧代码会往它不认识的结构里写，事后照样要按下面的步骤回退，回退完把这行删掉。要用升级前的那份备份恢复：

```bash
systemctl stop labtex-core labtex-worker
labtex backup /var/backups/labtex/failed-upgrade-$(date +%F-%H%M)     # 失败后的状态也留一份，查原因用
mv /var/lib/labtex /var/lib/labtex.failed
install -d -o labtex -g labtex -m 0750 /var/lib/labtex                  # 子目录和权限由 restore 建
cd /opt/labtex && git checkout <旧版本的 tag 或提交>
npm ci && npm run build:web && npm prune --omit=dev
npm run build:worker && install -D -m 0755 target/release/labtex-worker /opt/labtex/bin/labtex-worker
install -m 0644 deploy/labtex-core.service deploy/labtex-worker.service /etc/systemd/system/ && systemctl daemon-reload
labtex restore /var/backups/labtex/pre-upgrade-<日期时间>
systemctl start labtex-worker labtex-core && labtex doctor
```

升级前那次备份之后写进去的东西（消息、编辑）会丢，所以升级挑没人用的时候做、备份紧挨着升级。确认没问题以后再删 `/var/lib/labtex.failed`；下次升级前先 `git checkout main`。

### B.2 TeX Live 换版

每年固定一个版本，装到新路径，不原地升级：

```bash
tmux new -s texlive
cd /usr/local/src && rm -rf install-tl-20* && curl -LO https://mirror.ctan.org/systems/texlive/tlnet/install-tl-unx.tar.gz
tar xf install-tl-unx.tar.gz && cd install-tl-20*      # 新一年的安装程序：旧的不肯装新一年的仓库
sed 's/2026/2027/g' /opt/labtex/deploy/texlive.profile > /root/texlive-2027.profile   # 复制出来改：deploy/ 在 git 里，原地改了 B.1 的 git pull 会失败
perl ./install-tl --profile=/root/texlive-2027.profile --repository https://mirror.ctan.org/systems/texlive/tlnet
cd /opt/labtex
ln -sf /usr/local/texlive/2027/texmf-var/fonts/conf/texlive-fontconfig.conf /etc/fonts/conf.d/09-texlive.conf && fc-cache -fsv
# 重新预热种子（2.7，换成 2027 的 bin 目录）
# /etc/labtex/worker.json：texlive.root、texlive.bin、texlive.engineImpl（"texlive-2027"）
systemctl restart labtex-worker && journalctl -u labtex-worker -n 50 --no-pager
```

`engineImpl` 写在编译缓存键和格式键里，旧缓存自然失效，不会混用。确认一段时间没问题后再删旧版本。

### B.3 换 worker 密钥

```bash
head -c 32 /dev/urandom | basenc --base64url > /etc/labtex/worker.secret
systemctl restart labtex-worker labtex-core
```

### B.4 管理员忘了密码

管理员可以在 管理设置 → 成员 里给别人重置密码（得到一个临时密码，首次登录强制修改）。唯一的管理员自己忘了时：`labtex admin:create --username kai2` 建一个新管理员，登录后给原账号重置密码。

### B.5 常见故障

| 现象 | 原因 | 处理 |
|---|---|---|
| `labtex-worker` 起不来，selftest 第 1 项失败 | bwrap 建不了 user namespace：Ubuntu 的 AppArmor 限制、或 bwrap 太旧 | Ubuntu 按 2.16；Debian 12 按 2.5 装新版 bwrap |
| selftest 第 2 项失败（缺 `--disable-userns` / `--size` / `--tmp-overlay`） | bubblewrap < 0.11 | 2.5 |
| selftest 第 6 项超时（xelatex / lualatex 字体） | TEXMFVAR 种子或 fontconfig 缓存没预热好 | 重做 2.7 的链接、`fc-cache` 和预热 |
| `/healthz` 是 `"worker":"down"`，doctor 报 401 | core 和 worker 读的不是同一个密钥 | 两边的 `secretFile` 都指向 `/etc/labtex/worker.secret`；`labtex doctor` |
| 消息、编译状态不实时，刷新才有 | SSE 被缓冲：Caddyfile 少了 `flush_interval -1`，或前面的 CDN / 隧道缓冲了 `text/event-stream`（trycloudflare 就是这样） | 2.10、附录 A.2 |
| 登录后马上又回到登录页 | `cookieSecure: true` 却用 http 访问，或 `publicUrl` 与地址栏的域名不一致 | 用 HTTPS 的 `publicUrl` 访问；`labtex doctor` 会指出 |
| 写操作一律 403 | Origin 检查：从 `publicUrl` 以外的域名访问 | 只用 `publicUrl` 的域名；海外入口见 5.5 |
| 上传、zip 导入报"超过 N MB" | `http.maxBodyBytes`（core）或 `request_body max_size`（Caddy）或 CDN 上限 | 2.15 |
| 登录限流把全组一起锁住；个人设置 → 登录设备 里全是同一个 IP | 代理链上的信任网段没配对：core 把代理的地址当成了用户 | 2.10 最后一条：Caddy 的 `trusted_proxies` 与 core 的 `http.trustedProxies` 一起配 |
| `labtex` 报 "belongs to uid …" | 用别的用户直接跑了 `node …/cli/main.ts` | 用 `/usr/local/bin/labtex`（自动切换到 labtex 用户） |
| core 报打不开数据库 / `SQLITE_READONLY` | 有人以 root 跑过 sqlite3 或 CLI，留下了 root 的 `-wal` / `-shm` | 停 core，`chown labtex:labtex /var/lib/labtex/labtex.db*`，再启动 |
| doctor 报 private files 失败 | 有文件对 labtex 组可读（例如手动拷进来的） | 按提示 `chmod go= …`；`blobs/`、`builds/` 例外 |
| 编译很慢、管理页编译服务一行是黄色 `rlimit` | 没有 cgroup 委派（容器里，或 unit 被改掉了 `Delegate=yes`） | 用 `deploy/labtex-worker.service` 原样的 unit |
| `/var/lib/labtex-work` 满了 | tmpfs 8 GB 上限；热项目太多或单项目太大 | 管理页看 worker 状态；调 `worker.json` 的 `maxWarmProjects` / `maxProjectWorkMb` 或 fstab 的 `size` |
| HTTP/3 没用上（`alt-svc` 有，但浏览器一直是 h2） | UDP 443 被防火墙或安全组挡了；GFW 按 SNI 封 QUIC 时也会这样 | 2.2；浏览器会自己回退 HTTP/2，不影响使用 |
| 证书申请失败 | 80/443 没放行、A 记录没生效 | 2.2、2.4；`journalctl -u caddy` |
| 迁移切 DNS 以后浏览器报证书错误，点不过去 | 新机的 Caddy 在域名还指着旧机时就接了这个域名，申请失败以后在退避等待 | 5.4：确认解析已经指向新机，`systemctl restart caddy`，看日志里证书申请成功 |
| `labtex doctor` 的 backups 一行 WARN / FAIL | 每晚的备份没做成（盘满、备份目录不可写、路径改了没告诉 doctor） | `journalctl -u labtex-backup`；4.1（备份目录不是默认的时候 `labtex doctor --backup-root <目录>`） |
| core 起不来，日志 `startup failed` 里有 "migrated by a newer labtex"；`labtex` 的写命令报同一句，doctor 的 database 一行 FAIL | 升级以后又检出了旧版本：库已经是新结构 | 回到新版本，或者按 B.1 的回退步骤用升级前的备份恢复（`LABTEX_ALLOW_NEWER_SCHEMA=1` 只用于紧急情况，见 B.1） |
| 发版后有人一直是旧版 | CDN 或代理给 `/sw.js`、`index.html` 加了长缓存 | 2.15 第一条 |

日志：`journalctl -u labtex-core -f`、`journalctl -u labtex-worker -f`、`journalctl -u caddy -f`（core 和 worker 都是 JSON 行，`| jq` 好读）。

---

## 附录 C：Docker 部署（UNVERIFIED）

**UNVERIFIED**：开发机上没有 docker，也没有 TeX Live；下面的文件只按文档写成，没有构建和运行过。推荐 systemd 部署：容器里通常拿不到 cgroup 委派，编译的内存和进程数限制退化成 rlimit（管理页显示黄色告警）。

| 文件 | 内容 |
|---|---|
| `deploy/Dockerfile.core` | `node:24-bookworm-slim`：先装全部依赖、构建并预压缩前端、`npm prune --omit=dev`；运行层装 git，`USER node`，`CMD ["node","packages/server/src/main.ts"]`；数据目录按 ARCH §3.1 的权限预建 |
| `deploy/Dockerfile.worker` | 第一阶段 `rust:1.96-bookworm` 编译 worker；第二阶段 `texlive/texlive:latest`，装 `bubblewrap fonts-noto-cjk ghostscript`，链接 TeX Live 的 fontconfig、`fc-cache`，在 `/opt/texmf-var-seed` 预热种子，按镜像里的 TeX Live 生成 `/etc/labtex/worker.json`（`engineImpl` 带包数据库的哈希） |
| `deploy/compose.yaml` | `core`、`worker` 两个服务共享 `data` 卷（worker 只挂 `blobs/` 只读和 `builds/`）；worker 用 `network_mode: "service:core"`，两边用回环地址通信；`security_opt: seccomp=unconfined, apparmor=unconfined`；`/var/lib/labtex-work` 是 8 GB tmpfs；core 只发布到宿主机的 `127.0.0.1:3001` |
| `deploy/docker/core.json` | 容器里的 core 配置：监听 `0.0.0.0:3001`，`http.trustedProxies` 加上 compose 网络的网关 `172.30.57.1` |
| `deploy/docker/worker.json.in` | worker 配置的模板（`Dockerfile.worker` 填入 TeX Live 的路径和 `engineImpl`） |
| `deploy/Dockerfile.*.dockerignore` | 构建上下文的排除列表（BuildKit 按 Dockerfile 名找它） |

步骤：第 1 章、2.1–2.4（防火墙、sysctl、域名）、2.10（宿主机上的 Caddy）照做，然后按 `deploy/compose.yaml` 开头的注释准备密钥和备份目录、改 `deploy/docker/core.json` 的 `publicUrl`，`docker compose -f deploy/compose.yaml up -d --build`。宿主机不要装 `deploy/nftables.conf`（它会清掉 Docker 自己的规则），改用云厂商的安全组 + Docker 默认规则。

**在有 docker 的机器上要做的验证**（全部通过后，把 ARCH §10.2 和本附录的 UNVERIFIED 去掉）：

1. `docker compose -f deploy/compose.yaml config` 没有报错（compose 版本支持 `volume.subpath`，否则改成整卷挂载，并在本附录注明 worker 能看到整个数据卷）。
2. `docker compose -f deploy/compose.yaml build` 两个镜像都能构建；`Dockerfile.worker` 的输出里打印了 `worker.json: root …, bin …, engineImpl texlive-…`，种子预热没有报错。
3. `docker compose -f deploy/compose.yaml up -d` 后：
   - `docker compose -f deploy/compose.yaml logs worker`：selftest 全部通过（bwrap 能建 user namespace、断网生效；`--disable-userns` / `--size` / `--tmp-overlay` 可用）。挂 `/proc` 失败时打开 `compose.yaml` 里 `systempaths=unconfined` 那一行再试，并记下来；
   - `docker compose -f deploy/compose.yaml exec core node packages/server/src/cli/main.ts doctor`：除了 `rlimit` 和 tmpfs 相关的警告，没有 FAIL；
   - `curl -s http://127.0.0.1:3001/healthz` 是 `"worker":"up"`；
   - `docker compose -f deploy/compose.yaml exec worker sh -c 'cat /var/lib/labtex/labtex.db'` 失败（worker 看不到库）。
4. 经宿主机的 Caddy 登录，然后在 个人设置（`/settings`）→ 登录设备 里看到的是**你的公网 IP**，不是 `172.30.57.1` 之类的网关地址（否则把真实的网关地址填进 `docker/core.json` 的 `http.trustedProxies`）。
5. 编译 `fixtures/tex/minimal` 和 `fixtures/tex/zh-ctex` 同款文档：出 PDF，第二次编译明显更快（热目录和格式缓存生效）。
6. `docker compose -f deploy/compose.yaml exec core node packages/server/src/cli/main.ts backup /var/backups/labtex/test`，再在另一台机器上按 4.3 恢复。
7. `docker compose -f deploy/compose.yaml restart`：两个服务都在 40 s 内干净退出（日志里有 core 的 "shutting down" 和关机快照）。

---

## 附录 D：其他落地方式与选线排序

REQUIREMENTS「部署与校外使用」列出的几种国内常见落地方式，和本手册的对应关系：

| 方式 | 怎么做 | 说明 |
|---|---|---|
| 香港 / 境外云（免备案） | 本手册主线（第 1–4 章） | 只在买到三网精品回程时成立 |
| 国内云 + 已备案域名 | 第 5 章（新装时跳过 5.3 的迁移步骤） | 选明确含教育网的全动态 BGP；最快 |
| 学校服务器开公网 + edu.cn 二级域名（沿用学校备案） | 第 2 章照做，域名和 80/443 由信息中心开 | 机房是多线 BGP、或入站能走三家商业出口时，可以和"国内云"并列，而且免费；只有 CERNET 出口时校外体验不可预期 |
| 校内服务器 + 云服务器 frp 中转 | 附录 A.4（中转放大陆要备案；放香港不用） | 编译仍在校内机器；注意中转带宽 |

选线排序（标准：大陆成员晚高峰的丢包和抖动优先，其次 RTT 和带宽）：

1. 大陆多线 BGP 云（含教育网）——需要 ICP 备案；可加香港精品线做海外入口（5.5）。
2. 香港三网精品回程——不能备案时的首选（本手册主线）。
3. 学校服务器 + edu.cn——看机房出口。
4. 闲置机器 + 中转——中转放大陆优于放香港；frp 关 tcpMux 或用 QUIC / KCP。
5. 香港普通 BGP / 廉价港机——不实测不选。
6. IPv6 直连——只做补充入口。
7. Cloudflare Tunnel 免费版——大陆最差之一。
8. Tailscale Funnel——只做临时试用。

HTTP/3 不影响排序，Caddy 保持默认（h1 h2 h3）即可。
