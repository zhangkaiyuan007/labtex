# labtex-worker 生产验证清单

开发机没有 TeX Live（ARCH §0.5、附录 B），下面这些只能在装了 TeX Live 2026 的生产机（或同配置的预发机）上验证。
第 1–9 条是 ARCH §11 WP5 列出的清单，第 10–15 条是 WP5 实现时补充的部署项。每条做完把结果、日期、版本填进"结果"，
需要改默认值或改代码的，同时更新 ARCHITECTURE 的对应小节。（下文提到的 contract-changes 是开发期的契约变更日志，没有随仓库公开。）

约定：

- 以下命令在仓库根目录执行；`W=/opt/labtex/bin/labtex-worker`，`TL=/usr/local/texlive/2026`，`BIN=$TL/bin/x86_64-linux`。
- "worker 作业"指经 `POST /v1/jobs` 跑的作业；最省事的办法是跑 worker 自带的 TeX Live 集成测试
  （`LABTEX_TEXLIVE_ROOT=$TL cargo test -p labtex-worker -- --ignored texlive`），或者在预发 core 上建论文后点编译。
- 作业结束后，热目录在 `<workRoot>/projects/<projectId>/src/`，产物在 `<buildsDir>/<projectId>/<buildId>/`。
- 手工复现命令行时，argv 以 `crates/labtex-worker/tests/golden/texlive-*.txt` 为准（`--` 之后的部分；golden 文件逐行一个参数）。

## 0. 前置

| 步骤 | 命令 | 通过标准 |
|---|---|---|
| selftest | `sudo -u labtex-worker $W selftest --config /etc/labtex/worker.json` | 8 项无 FAIL，末尾 `sandbox=bwrap`、`limiter=cgroup`（systemd 下）、`engineImpl=texlive-2026` |
| worker 的 TeX Live 测试 | `LABTEX_TEXLIVE_ROOT=$TL cargo test -p labtex-worker -- --ignored texlive --nocapture` | 9 个用例通过（6 个夹具的 fast/full 都出 PDF、refs-bib 有 `output.bbl`；minimal 与 zh-ctex 的格式 missing → dump ok → used；怪文件名与 EPS 补转；memoize 抽取与复用、四种导言区注入、缓存关着与 nomemoize；biber；`\includeonly`），且输出里**没有** `skipping` 行（缺 xelatex、ctex、mylatexformat、memoize、biber 或字体的 TeX Live 才会跳过对应夹具）。2026-10-19 生产机：除 zh-ctex 的 xelatex dump（第 3 条）外全部通过 |

结果：

## 1. latexmk 的 `-pdflatex=` / `-xelatex=` / `-lualatex=` 拼写（§6.8 UNVERIFIED）

- 做法：对 `fixtures/tex/minimal` 分别以 pdflatex、xelatex、lualatex 跑 full 作业（或照 golden 文件
  `texlive-full-{pdflatex,xelatex,lualatex}-off.txt` 在临时目录里手工执行 `--` 之后的 argv）。
- 检查：
  - `output.log` 第 2 行是 `\write18 disabled.`（说明 `-no-shell-escape` 经 `-<engine>=` 传给了引擎；restricted / full 时分别是
    `restricted \write18 enabled.` / `\write18 enabled.`）；
  - xelatex：latexmk 的 `%O` 带上了 `-no-pdf`，生成 `output.xdv` 并跑了 xdvipdfmx（stdout 有 `Run number 1 of rule 'xdvipdfmx'`）；
  - stdout 里 `Run number N of rule '…latex'` 能被 worker 的正则 `Run number \d+ of rule '(?:pdf|xe|lua)latex'` 数到：
    `JobResult.scan.passes ≥ 1`（latexmk 4.8x 的规则名如果变了，改 `src/sandbox/mod.rs` 的 `RUN_NUMBER`）。
- 结果：pdflatex 部分 PARTIAL（2026-10-18，本机临时装了 TeX Live scheme-basic `~/.local/texlive/2026`，latexmk 4.88）：按
  `texlive-full-pdflatex-off.txt` 在 §6.9 沙箱里手工跑 `fixtures/tex/minimal`，退出 0、`Run number 1 of rule 'pdflatex'`、
  `output.log` 第 3 行 `file:line:error style messages enabled.`、出 `output.pdf`。xelatex/lualatex 的 `%O`/`-no-pdf` 仍待
  scheme-full 机器验证（scheme-basic 缺字体/宏包）。安全侧另已验证：恶意主文件名与 EPS 名不会注入（见下面 §14 与
  contract-changes "WP5 · 修复复核发现的六条"）。

## 2. mylatexformat dump 与 `-fmt=preamble` + `TEXFORMATS=/fmt:`（§6.8、§6.11）

- 做法：第 0 步的 `texlive_format_dump_and_use` 覆盖 minimal（pdflatex）和 zh-ctex（xelatex）；再拿组里一篇真实的英文论文
  经预发 core 编译两次 fast（第一次 `formatState = missing`，dump 完成后第二次 `used`）。
- 检查：dump 退出码 0 且 `cacheRoot/fmt/texlive-2026/<baseKey>-<deps8>/preamble.fmt` 大于 0；`status.json` 为 `ok`；
  带格式的 fast 日志第 1 行有 `(preloaded format=preamble)`，没有 `I can't find the format file`；`deps.json` 列出了
  导言区 `\input` 的项目文件（改其中一个后下一次是 `missing`）。
- 结果：

## 3. xelatex 格式：输出一致且提速 ≥ 30%（§6.11；通过后把 `compile.formatXelatex` 默认改 true）

- 样本：`fixtures/tex/zh-ctex` 加组里两篇真实的中文论文（共 3 篇）。
- 做法（每篇）：
  1. 预发 core 上临时打开 `compile.formatXelatex`，编译一次 fast 得到 `missing`，等 dump 完成；
  2. 在热目录里（worker 写好的 `.labtex-main.tex` 就是带 `\csname endofdump\endcsname` 的派生主文件），分别执行
     带格式和不带格式的 fast 命令（argv 同 `texlive-fast-xelatex-off.txt`，带格式时加 `-fmt=preamble`、环境变量
     `TEXFORMATS=<候选目录>:`），各跑 5 次取中位耗时；
  3. 逐页比对文本层：`n=$(pdfinfo a.pdf | awk '/^Pages/{print $2}'); for i in $(seq 1 $n); do diff <(pdftotext -f $i -l $i -layout a.pdf -) <(pdftotext -f $i -l $i -layout b.pdf -) || echo "page $i differs"; done`。
- 通过：3 篇逐页文本一致，fast 中位耗时下降 ≥ 30%。然后在 contract-changes 追加"`compile.formatXelatex` 默认 true"，由集成者改
  `packages/shared/src/settings.ts`。
- 结果：未做（组里不写中文论文，`compile.formatXelatex` 保持 false）。顺带发现：2026-10-19 在生产机上跑
  `texlive_format_dump_and_use`，zh-ctex 的 xelatex dump 失败："Can't \dump a format with native fonts or font-mappings"
  （`TU/lmr/m/n/10=[lmroman10-regular]` 在 dump 时已经加载），minimal 的 pdflatex 格式正常。要打开 xelatex 格式之前得先查这个。

## 4. `\includeonly` 命令行注入；格式与 includeOnly 能否同用（§6.8）

- 做法：`fixtures/tex/includeonly`，fast 作业 `includeOnly: ["ch1"]`（argv 见 `texlive-fast-pdflatex-include-only.txt`，
  最后一个参数是 `\includeonly{ch1}\input{main.tex}`，作为一个 argv 元素）。先 full 编译一次让 `.aux` 齐全。
- 检查：PDF 只有第 1 章；`See \ref{two}` 显示 full 编译留下的编号（不是 `??`）；日志无错误。
- 再试：同一参数加 `-fmt=preamble`（先 dump 这个项目的格式）。能工作（PDF 同上、无 `Can be used only in preamble` 错误）的话，
  在 contract-changes 追加"includeOnly 也用格式"，需要同时改 core 的 `formatPolicy`（WP4，§6.11）和 worker 的
  `job.rs::decide_format`（目前 includeOnly 非空时 `disabled / include_only`）。
- 结果：第一部分 PASS（2026-10-19，生产机）：`tests/texlive.rs` 的 `texlive_include_only`，full 之后 fast `includeOnly: ["ch1"]` 0 错误、日志里没有 `ch2.tex`、`\ref{two}` 没有 undefined。格式与 includeOnly 同用没试，维持 `disabled / include_only`。

## 5. memoize（§6.7、§6.8、§6.11）

- 注入安全：对下面四种导言区各编一次 full（`memoize: true`），都要出 PDF、无新增错误：
  `tikz`；`tikz + pgfplots`（`\pgfplotsset{compat=newest}`）；`hyperref + tikz`；`\documentclass{beamer}` + tikz。
- 抽取生效：`fixtures/tex/memoize-tikz`，`memoize: true` 连编两次。第一次 `JobResult.memoize = {injected: true, extracted ≥ 1}`，
  PDF 末尾多出 extern 页；第二次 `extracted = 0`，PDF 页数恢复正常（`pdfinfo`），日志里 memoize 用上了 extern（没有再次 `\mmzNewExtern`）。
- 进格式：同一文档 `formatPolicy: use` 跑 fast → dump → fast，结果同上。不正常时按 §6.11 把注入挪到 `\endofdump` 之后
  （改 `src/job.rs` 里 `memo_text` 与 `fmt::split` 的先后）。
- 用户自带 `\usepackage{memoize}`、shell-escape 关：照常出 PDF、无错误，`injected = false`，作业后仍抽取。
- 结果：2026-10-19，第一台生产机（TeX Live 2026，LaTeX 2026-06-01，memoize 1.4.1）。上线时这一条没做，第一篇真实论文就每次编译
  报 5 个错，修了四处（contract-changes "2026-10-19 · 生产机 · memoize"）：
  1. LaTeX 2026-06-01 的 `\DeclareUnknownKeyHandler` 把字面的 `#1` 交给处理器，`\usepackage[extract=no]{memoize}` 报
     "Illegal parameter number in definition of \mmz@extraction@method"，格式 dump 也因此失败。注入改为先用 `\DeclareKeys`
     把 `extract` 声明成已知键（`engine::MEMOIZE_INJECTION`）；用户自带 memoize 时只注入 `extract=no`（`OWN_MEMOIZE_OPTIONS`）。
  2. `-no-shell-escape` 下 memoize 建不了 `output.memo.dir/`，带 TikZ 的文档 "I can't write on file" 直接中止、没有 PDF。
     worker 在引擎运行前建好（`engine::memo_dirs`）。
  3. 抽取命令写成了 `memoize-extract.pl --mkdir output`，那是"建一个叫 output 的目录"，从没抽取过。改为 `memoize-extract.pl output`。
  4. 机器上没有 PDF::API2（`apt install libpdf-api2-perl`，RUNBOOK §2.5 已补）。
  复查又补了三处：自带 memoize 写在 `\documentclass` 之前（beamer 的推荐写法）时，选项改为插在它的加载命令前面；TikZ 缓存关着时
  自带的 memoize 改为 `extract=no,disable`；加载 `nomemoize` 的文件不再注入。core 的编译缓存键升到 v2，修复前带错的构建不再命中缓存。
  修完：`tests/texlive.rs` 的三个 memoize 用例通过（memoize-tikz 注入 / 注入加格式 / 自带 / 自带加格式 / 自带写在类之前，各编两次：第一次
  `extracted ≥ 1`，第二次 `extracted = 0` 且日志里没有新 extern；四种导言区 full 各一次，出 PDF、0 错误；缓存关着时自带 memoize、缓存开着时 nomemoize 各一次，0 错误、没有 extern）；selftest 第 7 项
  改成真实走一遍 memoize（1 个 extern，约 1.4 s），以后 TeX Live 升级再弄坏它，worker 起不来而不是每次编译报错。那篇论文
  （pdflatex，10 页，无 TikZ）fast → dump（1.6 s）→ fast 用格式 2.1 s → full 16.5 s，全部 0 错误。

## 6. EPS 预转换（§6.7）

- 做法：`fixtures/tex/eps`，shell-escape off，fast 与 full 各一次（第 0 步的测试已包含）。
- 检查：热目录里有 `figures/plot-eps-converted-to.pdf`；`stdoutTail` 没有 `labtex: figures/plot.eps: epstopdf failed`；
  PDF 里有图（`pdfimages -list` 或目视）；日志里没有 `epstopdf … not allowed in restricted mode` 之类的错误（说明 graphicx 直接用了转换结果）。
- 结果：

## 7. biber 在 256 MiB 的沙箱 `/tmp` 下（§6.9 `tmpMb`）

- 做法：一篇 `\usepackage[backend=biber]{biblatex}` + `\addbibresource{refs.bib}` 的文档跑 full。
- 检查：出 PDF、`output.bbl` 存在、引用不是 `??`；记下 full 耗时。TeX Live 的 biber 是 PAR 打包的，每次在 `/tmp` 解包
  （约 50–100 MB）：沙箱的 `/tmp` 每个作业都是新的 tmpfs，所以每次都要解包。如果耗时明显（> 2 s），记下来，评估是否给 biber
  预解包一份只读缓存（`PAR_GLOBAL_TMPDIR` 指向 seed 里的目录）——这要改 §6.9，走 contract-changes。
- 结果：PASS（2026-10-19，生产机）：`tests/texlive.rs` 的 `texlive_biber_runs_in_the_sandbox`，`tmpMb = 256` 下 full 出 PDF、有 `output.bbl`、引用已解析，单页文档 full 20.6 s。测试框架默认的 64 MiB `/tmp` 不够（biber 解包时 "No space left on device"），所以别把 `compile.tmpMb` 调到 256 以下。

## 8. 字体缓存：selftest 第 6 项在 7 s 内（§10.1）

- 做法：按 §10.1 链上 `09-texlive.conf`、`fc-cache -fsv`、预热 `texmf-var-seed`（`luaotfload-tool -u` 与 `fc-cache -v`），然后跑 selftest。
- 检查：第 6 项 xelatex 与 lualatex 都 PASS，记下两者的毫秒数。按实测把阈值定下来：改 `src/selftest.rs` 的 `FONT_COMPILE_LIMIT`
  （原为 3 s；已按下面的实测改为 7 s，即最慢实测值的 2 倍）。
- 结果：2026-10-19，香港 VPS（2 核 Xeon E5-2696 v3 @ 2.30GHz，4 GB，Debian 13，TeX Live 2026 full）。按 §10.1 预热之后，
  worker 启动时的 selftest 连跑 7 次：xelatex 1650–2203 ms，lualatex 2802–3749 ms。原来的 3 s 让 lualatex 时过时不过，
  worker 要靠 systemd 重启几次才起得来。`FONT_COMPILE_LIMIT` 改为 7 s（最慢实测值的 2 倍；缓存没预热时是几十秒）。

## 9. TS 版 SyncTeX 与 `synctex` CLI 的一致性 ≤ 1 bp（§6.14，与 WP4 一起做）

- 样本：minimal、multi-file、一篇真实论文，各取 50 个点。
- 反向：对随机 `(page, x, y)`（bp，左上原点）跑 `synctex edit -o "$page:$x:$y:output.pdf" -d .`，与 core 的
  `GET …/builds/:buildId/synctex/pdf?page&h&v` 比较行号。
- 正向：对随机行跑 `synctex view -i "$line:1:main.tex" -o output.pdf -d .`，取 `h`、`v`、`W`、`H`，与
  `GET …/synctex/code?fileId&line&column` 的第一个框比较（注意 CLI 的 `v` 是基线，core 的 `v` 是框顶：比较前按 `H` 换算）。
- 通过：行号一致；坐标误差 ≤ 1 bp。
- 结果：

## 10. systemd：`ExecStartPre=selftest` 之后主进程能起来，`limiter=cgroup`

- 背景：selftest 作为 `ExecStartPre=` 与 `serve` 在同一个委派 cgroup 里运行。selftest 只探测限制器、不动 cgroup；
  如果它像 `serve` 那样把自己移进 `supervisor/` 并打开 `cgroup.subtree_control`，systemd 就没法把主进程放进这个 cgroup，
  启动失败（`Failed to spawn executor: Device or resource busy`）。开发机上用 systemd 262 的用户实例验证过
  （`tests/cgroup.rs` 的 `cgroup_selftest_as_exec_start_pre_leaves_the_unit_startable`）；Debian 12（systemd 252）/ 13（257）的系统实例 **UNVERIFIED**。
- 做法：`systemctl start labtex-worker && systemctl status labtex-worker`；`journalctl -u labtex-worker -b | grep -E 'limiter=|chosen'`；
  `curl -s -H "Authorization: Bearer $(cat /etc/labtex/worker.secret)" http://127.0.0.1:3101/v1/health | jq .limiter`。
  再查 unit 对数据目录的遮挡（`TemporaryFileSystem=/var/lib/labtex:ro`，只绑回 `blobs/` 只读、`builds/` 可写；RUNBOOK 2.14）。要在 core
  建好 `labtex.db` 之后做：selftest 第 8 项对被遮住的库和还没建的库都报 "does not exist yet"，替代不了这一步。
  ```bash
  test -s /var/lib/labtex/labtex.db && test -d /var/lib/labtex/git && echo present   # 在宿主上，库和 git/ 都在
  pid="$(systemctl show -P MainPID labtex-worker)"                  # 0 表示 worker 没在运行
  nsenter -t "$pid" -m ls -A /var/lib/labtex                        # 期望只有 blobs 和 builds
  nsenter -t "$pid" -m cat /var/lib/labtex/labtex.db > /dev/null    # 期望失败：No such file or directory
  nsenter -t "$pid" -m touch /var/lib/labtex/blobs/.probe           # 期望失败：Read-only file system
  ```
- 通过：服务 active；selftest 打印 `limiter=cgroup`；health 的 `limiter` 是 `cgroup`；`systemctl restart labtex-worker` 之后同样。
  宿主上打印 `present`；worker 的挂载命名空间里 `ls -A` 只列出 `blobs builds`，`cat labtex.db` 报 No such file or directory，
  `touch blobs/.probe` 报 Read-only file system。
- 结果：

## 11. bubblewrap 版本（§1.6：≥ 0.11 为 UNVERIFIED）

- 做法：`bwrap --version`，然后看 selftest 第 1、2 项。
- 检查：Debian 12 自带的版本没有 `--disable-userns` / `--overlay-src` 时，第 2 项 FAIL 并打印 `Unknown option` 与升级办法；
  装了 backports 或源码版后两项 PASS。把实际能用的最低版本写回 ARCH §1.6（contract-changes）。
- 结果：

## 12. Ubuntu 24.04 的 AppArmor 限制（§10.0、§10.1 selftest 第 1 项）

- 做法（只在 Ubuntu 上）：`sysctl kernel.apparmor_restrict_unprivileged_userns` 为 1 时先跑 selftest，再照它打印的命令
  装 profile（与 `deploy/apparmor-bwrap` 相同），再跑一次。
- 通过：第一次第 1 项 FAIL，有"Ubuntu 的 AppArmor 禁止了非特权 user namespace"和完整的 profile 安装命令，退出码非 0；
  装好后第 1、2 项 PASS。
- 结果：

## 13. `shell_escape` 环境变量这道第二保险是否生效（§6.8 UNVERIFIED）

- 做法：沙箱外在临时目录里执行（命令行**不带** `-shell-escape` 类参数）：
  `env shell_escape=t $BIN/pdftex -interaction=nonstopmode '\immediate\write18{touch pwned}\end'`，再用 `shell_escape=f` 重复。
- 通过：`t` 时日志第 2 行是 `\write18 enabled.` 且生成了 `pwned`，`f` 时是 `\write18 disabled.`、没有 `pwned`——说明 kpathsea
  读这个变量，worker 设的 `f|p|t` 有效。不生效时只剩命令行开关这一道，记进 ARCH §6.8。
- 结果：PASS（2026-10-18，本机 scheme-basic pdfTeX 1.40.29）：`shell_escape=t` 日志第 3 行 `\write18 enabled.` 且生成 `pwned`，
  `shell_escape=p` 为 `restricted \write18 enabled.`、`shell_escape=f` 无 `\write18` 行、都没有 `pwned`。kpathsea 采纳该环境变量，
  第二道保险有效（§6.8 的 UNVERIFIED 可去掉）。

## 14. 沙箱内 TeX Live 的读写边界

- 做法：一个作业里依次尝试（主文件里写）：`\openout` 写 `/tmp/x`（沙箱 `/tmp`，可以）、写 `../x`（`openout_any=p` 拒绝）、
  `\input{/etc/labtex/worker.secret}`（沙箱里不存在）、`\input{/var/lib/labtex/labtex.db}`（不存在）。
- 通过：后三者都失败，日志里是 `not writable` / `not found`；宿主上没有新文件。
- 结果：PARTIAL（2026-10-18，scheme-basic）：另验证了命令行注入面——主文件名 `-pdflatex=touch pwned;#.tex`、
  `a$(touch pwned).tex`、`-shell-escape.tex` 与 EPS 名 `|touch pwned;.eps` 在真实 latexmk/epstopdf/Ghostscript 下
  都不再执行命令（修复前能 `touch pwned`），见 `tests/texlive.rs::texlive_odd_file_names_never_reach_a_shell`。`\openout ../x`
  等读写边界仍待 scheme-full 机器按本条做一遍。

## 15. rlimit 模式（Docker，§10.2 UNVERIFIED）

- 只在用 Docker 部署时做：容器里 selftest 第 3 项为 WARN（`limiter=rlimit`），`RLIMIT_AS = 2 × memoryMb`。
  对 lualatex 跑 `fixtures/tex/xelatex-fonts`（lualatex 编译）与一篇带 pgfplots 的论文，确认没有因为地址空间上限而
  `not enough memory`；有的话调大 `compile.memoryMb` 或在 contract-changes 里提议把倍数改大。
- 结果：
