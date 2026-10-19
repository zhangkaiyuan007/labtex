# TeX Live 2026, scheme-full, for labtex's compile worker (ARCH §10.1). UNVERIFIED: written for install-tl's
# profile format of recent years; no TeX Live on the development machine to try it with.
#   perl ./install-tl --profile=/opt/labtex/deploy/texlive.profile --repository <CTAN mirror>/systems/texlive/tlnet
# Documentation and sources are left out (a few GB); PATH is not touched: the worker is configured with the
# absolute bin directory (worker.json texlive.bin), and fontconfig is linked by hand (RUNBOOK §2.7).
# When the year changes, change every 2026 below and texlive.root / bin / engineImpl in worker.json (RUNBOOK 附录 B.2).
selected_scheme scheme-full
TEXDIR /usr/local/texlive/2026
TEXMFLOCAL /usr/local/texlive/texmf-local
TEXMFSYSCONFIG /usr/local/texlive/2026/texmf-config
TEXMFSYSVAR /usr/local/texlive/2026/texmf-var
TEXMFCONFIG ~/.texlive2026/texmf-config
TEXMFVAR ~/.texlive2026/texmf-var
TEXMFHOME ~/texmf
binary_x86_64-linux 1
instopt_adjustpath 0
instopt_adjustrepo 1
instopt_letter 0
instopt_portable 0
instopt_write18_restricted 1
tlpdbopt_autobackup 1
tlpdbopt_backupdir tlpkg/backups
tlpdbopt_create_formats 1
tlpdbopt_desktop_integration 0
tlpdbopt_file_assocs 0
tlpdbopt_generate_updmap 0
tlpdbopt_install_docfiles 0
tlpdbopt_install_srcfiles 0
tlpdbopt_post_code 1
tlpdbopt_sys_bin /usr/local/bin
tlpdbopt_sys_info /usr/local/share/info
tlpdbopt_sys_man /usr/local/share/man
tlpdbopt_w32_multi_user 1
