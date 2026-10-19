# Deploying labtex

This guide takes a fresh **Debian 12 / 13** server to a working labtex site with HTTPS, a sandboxed TeX Live compiler, and daily backups. It is the condensed English version of the full Chinese manual, [`RUNBOOK.md`](RUNBOOK.md). The manual also covers choosing a VPS whose network works well from mainland China, off-site backups, migrating hosts, tunnels for machines without a public IP, and troubleshooting.

> Commands run as **root** on the server unless they start with `$`, which means your own machine. Replace `tex.lab.example` with your domain.

## Contents

- [How the pieces fit](#how-the-pieces-fit)
- [Requirements](#requirements)
- [1. Base system, SSH and the code](#1-base-system-ssh-and-the-code)
- [2. Firewall and TCP tuning](#2-firewall-and-tcp-tuning)
- [3. System packages, Caddy, Node 24, Rust](#3-system-packages-caddy-node-24-rust)
- [4. Users, directories and the worker secret](#4-users-directories-and-the-worker-secret)
- [5. TeX Live and font caches](#5-tex-live-and-font-caches)
- [6. Build labtex](#6-build-labtex)
- [7. Configuration and services](#7-configuration-and-services)
- [8. HTTPS with Caddy](#8-https-with-caddy)
- [9. Health check, first admin, first invite](#9-health-check-first-admin-first-invite)
- [10. Daily backups](#10-daily-backups)
- [Upgrading](#upgrading)
- [Troubleshooting](#troubleshooting)
- [Other ways to run it](#other-ways-to-run-it)

## How the pieces fit

```mermaid
flowchart LR
    B[Browser] -- "HTTPS (HTTP/2, HTTP/3)" --> C[Caddy :443]
    C -- "127.0.0.1:3001" --> Core["labtex core (Node 24)<br/>API · WebSocket collab · SSE · scheduler"]
    Core -- "127.0.0.1:3101, Bearer secret" --> W["labtex-worker (Rust)<br/>latexmk in a bwrap sandbox"]
    Core --- D[("/var/lib/labtex<br/>SQLite · blobs · git history")]
    W --- T[("TeX Live 2026<br/>/usr/local/texlive/2026")]
```

Only TCP 22/80/443 and UDP 443 are open. Core and worker listen on loopback only, and they run as separate users. The worker cannot see the database or the git repositories. It reads content-addressed blobs and writes build outputs, and every compile runs in a fresh bubblewrap sandbox with no network.

| Path | What |
|---|---|
| `/opt/labtex` | code (a git checkout) |
| `/etc/labtex` | `core.json`, `worker.json`, `worker.secret`, `latexmkrc` |
| `/var/lib/labtex` | data: `labtex.db`, `blobs/`, `builds/`, `git/` |
| `/var/lib/labtex-work` | the worker's warm project directories (tmpfs) |
| `/var/backups/labtex` | daily backups |

## Requirements

| | Minimum | Recommended (10–30 people) |
|---|---|---|
| OS | Debian 12 or 13. Ubuntu 24.04 also works, but its bubblewrap is 0.9: build bwrap ≥ 0.11 from source (RUNBOOK §2.5) and install the [AppArmor profile](RUNBOOK.md#216-只能用-ubuntu-2404-时放行-bwrap) with its path changed to `/usr/local/bin/bwrap`. | Debian 13 |
| CPU / RAM | 2 vCPU / 4 GB. This runs our group's site: the preview of a 10-page paper takes about 2 s, and the full build about 16 s. | 4–8 vCPU / 8–16 GB. Compile slots scale with cores and memory. |
| Disk | 40 GB SSD. TeX Live full without docs and sources took 4.8 GB on our host. | 60 GB+ |
| Network | A domain name pointing at the server. Ports 80/443 must be reachable for Let's Encrypt. | Low evening packet loss to where your users are. This matters more than bandwidth; see [RUNBOOK §1](RUNBOOK.md#1-选线验收先测三个晚上再决定续费). |

Software installed below: bubblewrap ≥ 0.11, Node ≥ 24.16, Rust ≥ 1.96 (only to build the worker), Caddy ≥ 2.6, TeX Live 2026 (scheme-full).

## 1. Base system, SSH and the code

```bash
apt update && apt full-upgrade -y
apt install -y git curl ca-certificates gnupg xz-utils perl rsync tmux
# Key-only SSH. Keep your current session open until you have logged in again.
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' > /etc/ssh/sshd_config.d/00-labtex.conf
sshd -T | grep -Ei '^(passwordauthentication|kbdinteractiveauthentication|permitrootlogin) '
systemctl reload ssh
git clone <repository URL> /opt/labtex && cd /opt/labtex
```

All later commands run in `/opt/labtex`.

## 2. Firewall and TCP tuning

```bash
apt install -y nftables
nft -c -f deploy/nftables.conf                       # syntax check; edit the SSH port first if it is not 22
install -m 0755 deploy/nftables.conf /etc/nftables.conf
systemctl enable --now nftables

# BBR + fq, no slow start after idle, small unsent queues (helps PDFs and live updates on lossy links)
install -m 0644 deploy/sysctl-labtex.conf /etc/sysctl.d/90-labtex.conf
echo tcp_bbr > /etc/modules-load.d/bbr.conf && modprobe tcp_bbr
sysctl --system
```

Allow the same four rules in your cloud provider's security group: TCP 22, 80 and 443, and UDP 443 for HTTP/3.

## 3. System packages, Caddy, Node 24, Rust

```bash
apt install -y bubblewrap fonts-noto-cjk ghostscript fontconfig libpdf-api2-perl
bwrap --version            # must be ≥ 0.11 (Debian 13 ships 0.12; on Debian 12 build it from source, RUNBOOK §2.5)

# Caddy (official repository)
apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
apt update && apt install -y caddy

# Node 24 (NodeSource puts it at /usr/bin/node, which the systemd units expect)
curl -fsSL https://deb.nodesource.com/setup_24.x -o /tmp/nodesource_setup.sh && bash /tmp/nodesource_setup.sh
apt install -y nodejs && node --version

# Rust, only to build the worker
apt install -y gcc libc6-dev
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
. "$HOME/.cargo/env" && rustc --version
```

## 4. Users, directories and the worker secret

```bash
useradd --system --home-dir /var/lib/labtex --no-create-home --shell /usr/sbin/nologin labtex
useradd --system --no-create-home --shell /usr/sbin/nologin --groups labtex labtex-worker
install -d -o labtex -g labtex -m 0750 /var/lib/labtex
install -d -o labtex -g labtex -m 2750 /var/lib/labtex/blobs        # worker: read-only
install -d -o labtex -g labtex -m 2770 /var/lib/labtex/builds       # worker writes, core finalizes
install -d -o labtex -g labtex -m 0700 /var/lib/labtex/git /var/lib/labtex/git-home /var/lib/labtex/tmp
install -d -o labtex-worker -g labtex-worker -m 0700 /var/cache/labtex-worker /var/lib/labtex-work
echo 'tmpfs /var/lib/labtex-work tmpfs size=8g,mode=0700,uid=labtex-worker,gid=labtex-worker 0 0' >> /etc/fstab
systemctl daemon-reload && mount /var/lib/labtex-work
install -d -o labtex -g labtex -m 0700 /var/backups/labtex          # same filesystem as /var/lib, so backups hard-link blobs
install -d -m 0755 /etc/labtex
head -c 32 /dev/urandom | basenc --base64url > /etc/labtex/worker.secret
chown root:labtex /etc/labtex/worker.secret && chmod 0640 /etc/labtex/worker.secret
install -m 0644 deploy/latexmkrc /etc/labtex/latexmkrc
```

## 5. TeX Live and font caches

TeX Live full takes a while to download and install, so run it inside `tmux`:

```bash
tmux new -s texlive
cd /usr/local/src && curl -LO https://mirror.ctan.org/systems/texlive/tlnet/install-tl-unx.tar.gz
tar xf install-tl-unx.tar.gz && cd install-tl-20*
perl ./install-tl --profile=/opt/labtex/deploy/texlive.profile --repository https://mirror.ctan.org/systems/texlive/tlnet
cd /opt/labtex
```

`deploy/texlive.profile` installs scheme-full into `/usr/local/texlive/2026`, without docs or sources. When a newer TeX Live year is out, copy the profile and change the year there and in `worker.json` ([RUNBOOK B.2](RUNBOOK.md#b2-tex-live-换版)).

Warm the font caches. Without this, every `fontspec` compile rebuilds the font database, which costs seconds to tens of seconds:

```bash
ln -s /usr/local/texlive/2026/texmf-var/fonts/conf/texlive-fontconfig.conf /etc/fonts/conf.d/09-texlive.conf
fc-cache -fsv
install -d -o labtex-worker -g labtex-worker /var/cache/labtex-worker/texmf-var-seed /var/cache/labtex-worker/texmf-var-seed/cache
runuser -u labtex-worker -- env PATH=/usr/local/texlive/2026/bin/x86_64-linux:$PATH \
  TEXMFVAR=/var/cache/labtex-worker/texmf-var-seed XDG_CACHE_HOME=/var/cache/labtex-worker/texmf-var-seed/cache \
  sh -c 'luaotfload-tool -u && fc-cache -v'
```

## 6. Build labtex

```bash
cd /opt/labtex
npm ci                        # the web build needs dev dependencies (Vite)
npm run build:web             # vite build + precompression (.br/.zst/.gz served as-is)
npm prune --omit=dev
npm run build:worker          # cargo build --release -p labtex-worker
install -D -m 0755 target/release/labtex-worker /opt/labtex/bin/labtex-worker
```

## 7. Configuration and services

```bash
install -m 0640 -g labtex deploy/core.example.json /etc/labtex/core.json
install -m 0640 -g labtex deploy/worker.example.json /etc/labtex/worker.json
sed -i 's|https://tex.lab.example|https://<your domain>|' /etc/labtex/core.json

install -m 0644 deploy/labtex-core.service deploy/labtex-worker.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now labtex-worker
journalctl -u labtex-worker -n 50 --no-pager      # the 8 selftest checks must all pass; failures print a fix
systemctl enable --now labtex-core
curl -s http://127.0.0.1:3001/healthz             # {"ok":true,"worker":"up",…}
```

- `core.json`:
  - `publicUrl` is the address in the browser; it is the only allowed Origin.
  - `cookieSecure: true` is for HTTPS.
  - `http.maxBodyBytes` must not exceed Caddy's `request_body max_size`, which is 256 MB in `deploy/Caddyfile`.
- `worker.json`: `slots: 0` sizes concurrency from cores and memory.
- Both files are validated strictly, so a typo stops the service and the log names the field.
- Before the worker starts, `ExecStartPre` runs `labtex-worker selftest`. It checks:
  - user namespaces and the bwrap options;
  - the cgroup limiter;
  - TeX Live, font speed and a real compile;
  - a memoize round trip;
  - file permissions.

  The worker never falls back to running without a sandbox.

## 8. HTTPS with Caddy

Point an **A record** (and AAAA if you have IPv6) for your domain at the server first, then:

```bash
sed 's/tex.lab.example/<your domain>/' deploy/Caddyfile > /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl reload caddy && journalctl -u caddy -n 30 --no-pager    # look for the issued certificate
$ curl -sI https://tex.lab.example/healthz | head -1                # HTTP/2 200
```

The Caddyfile enables HTTP/1.1, HTTP/2 and HTTP/3, streams SSE without buffering, and compresses only dynamic responses. Static assets are already precompressed, and SSE and the collaboration WebSocket are excluded from compression. If you put a CDN or another proxy in front of Caddy, add its ranges to **both** Caddy's `trusted_proxies` and `core.json`'s `http.trustedProxies` ([RUNBOOK §2.10](RUNBOOK.md#210-caddy自动-httpshttp2-与-http3)).

## 9. Health check, first admin, first invite

```bash
ln -sf /opt/labtex/deploy/labtex /usr/local/bin/labtex
labtex doctor        # config, permissions, disk, database, worker, backups; non-zero exit on any FAIL
labtex admin:create --username alice --display-name 'Alice'   # prints a one-time password, changed at first login
```

Alternatively, open the one-time admin invite link that core prints on its first start while there are no users:

```bash
journalctl -u labtex-core --no-pager | grep -A1 '还没有任何用户'
```

Then log in and open **管理 → 邀请** (`/admin/invites`; 管理 is in the menu under the group name) to create an invite link for your group. There is no open sign-up. To share a single paper with someone outside the group, use the paper's 共享 dialog: they join as a guest who sees only that paper.

Run `labtex --help` to see the other commands: `verify`, `backup`, `restore`, `backup:prune`, `user:create`, and more.

## 10. Daily backups

```bash
install -m 0644 deploy/labtex-backup.service deploy/labtex-backup.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now labtex-backup.timer
systemctl start labtex-backup.service && journalctl -u labtex-backup -n 30 --no-pager
```

Every night at 03:30 Beijing time, `labtex backup` writes `/var/backups/labtex/<date>/`. Each backup contains:

- a consistent copy of the database, made with `VACUUM INTO` and verified;
- blobs, hard-linked to the live store (or to the previous backup when the backup is on another filesystem), so unchanged blobs cost no extra space;
- one git bundle per paper;
- `manifest.json`, written last.

Seven daily and four weekly backups are kept. `labtex doctor` warns when the newest backup is more than 36 hours old.

**A backup on the same disk is not enough.** Copy it somewhere else:

- **Pull from another machine** (recommended): the other machine fetches the backups itself.
- **Push over SSH** to another host.
- **restic to object storage.**

Each option is in [RUNBOOK §4.2](RUNBOOK.md#42-异地备份). Rehearse a restore with `labtex restore` once after going live ([RUNBOOK §4.3](RUNBOOK.md#43-恢复演练上线一周内做一次之后每学期一次)).

## Upgrading

```bash
cd /opt/labtex
labtex backup /var/backups/labtex/pre-upgrade-$(date +%F-%H%M)   # migrations run when core starts
git pull
npm ci && npm run build:web && npm prune --omit=dev
npm run build:worker && install -D -m 0755 target/release/labtex-worker /opt/labtex/bin/labtex-worker
install -m 0644 deploy/labtex-core.service deploy/labtex-worker.service /etc/systemd/system/ && systemctl daemon-reload
systemctl restart labtex-worker labtex-core
labtex doctor
```

The restart interrupts service for a few seconds. Editors and live updates reconnect on their own, and open tabs get a "新版本可用 · 刷新" (new version, refresh) prompt.

To roll back, you cannot just check out an older commit, because the database has already been migrated. Restore the pre-upgrade backup with the older code instead, as described in [RUNBOOK B.1](RUNBOOK.md#b1-升级).

## Troubleshooting

| Symptom | Where to look |
|---|---|
| Worker does not start | `journalctl -u labtex-worker`. The failing selftest check prints its fix. On Ubuntu, check 1 needs the bwrap AppArmor profile. |
| `labtex doctor` reports FAIL | The line names the file or setting. Permissions are the usual cause: database, `git/` and `tmp/` must not be group-readable. |
| Compiles are slow on `fontspec` documents | The font caches were not warmed (step 5). Check selftest check 6. |
| Site loads but stays on an old version | Something in front of Caddy is caching `/sw.js` or `index.html`; both must be `no-cache`. |
| Uploads fail with 413 | Raise 管理 → 运行参数 → 配额 → 单个文件上传上限 (`limits.maxUploadMb`, default 100 MB). If that goes above `http.maxBodyBytes`, raise that too, keeping `http.maxBodyBytes` ≤ Caddy's `request_body max_size` ≤ any CDN or tunnel limit. |

More cases are in [RUNBOOK appendix B](RUNBOOK.md#附录-b日常运维升级tex-live-换版常见故障).

## Other ways to run it

- **A machine without a public IP** (a spare lab machine): Cloudflare Tunnel, Tailscale Funnel or frp. See [RUNBOOK appendix A](RUNBOOK.md#附录-a闲置机器--隧道).
- **Docker**: `deploy/compose.yaml` and the two Dockerfiles exist but are **not verified** in production. See [RUNBOOK appendix C](RUNBOOK.md#附录-cdocker-部署unverified).
- **Local development**: `npm ci && npm run dev` runs core with the fake compile engine and the Vite dev server. No TeX Live is needed.
