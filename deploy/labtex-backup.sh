#!/bin/bash
# Daily backup (ARCH §10.6; RUNBOOK §4): `labtex backup` into <root>/<date>, keep 7 daily and 4 weekly
# backups, then copy them off the machine. Run by labtex-backup.service as the labtex user.
#
# Settings (/etc/labtex/backup.env, all optional):
#   LABTEX_BACKUP_ROOT      where the backups go (default /var/backups/labtex, same filesystem as
#                           /var/lib/labtex so blobs are hard links, not copies). The unit has
#                           ProtectSystem=strict, so the job can write only under its ReadWritePaths= (/var).
#                           Another root must exist (install -d -o labtex -g labtex -m 0700) and, outside /var,
#                           be added to them with a drop-in of labtex-backup.service (RUNBOOK §4.1); otherwise
#                           every run fails here.
#   LABTEX_BACKUP_KEEP_DAILY / LABTEX_BACKUP_KEEP_WEEKLY   retention (default 7 / 4)
#   LABTEX_BACKUP_OFFSITE   rsync destination when this host pushes (RUNBOOK §4.2 B), e.g.
#                           labtex-backup@backup.school.example:. with the key restricted to one directory there
#                           (rrsync). Not set when the other machine pulls (§4.2 A, recommended).
#   LABTEX_BACKUP_SSH       ssh command for rsync (default "ssh -F none -o BatchMode=yes": never read
#                           ~/.ssh/config, which is in dataDir, where core can write), e.g.
#                           "ssh -F none -i /etc/labtex/offsite_ed25519 -o UserKnownHostsFile=/etc/labtex/offsite_known_hosts -o BatchMode=yes"
#   LABTEX_BACKUP_RESTIC_REPOSITORY   a restic repository (object storage) that receives each new backup;
#                           restic's own variables (RESTIC_PASSWORD_FILE, AWS_ACCESS_KEY_ID, …) go in the same file
#
# The rsync copy is `rsync -aH --delete` of the whole root: -H keeps the hard links between the daily
# directories, so the remote side stores each blob once, exactly like the local side. restic deduplicates by
# content, so it uploads only what is new as well; its snapshots follow the same 7 daily / 4 weekly retention.
# Each snapshot has a different path (<root>/<date>), and `restic forget` groups by host and paths unless told
# otherwise, which would put every snapshot in a group of its own and keep all of them forever: hence
# --group-by host,tags.
set -euo pipefail
root="${LABTEX_BACKUP_ROOT:-/var/backups/labtex}"
keep_daily="${LABTEX_BACKUP_KEEP_DAILY:-7}"
keep_weekly="${LABTEX_BACKUP_KEEP_WEEKLY:-4}"
# Say what is wrong and how to fix it, rather than leave a bare "Read-only file system" from `labtex backup`.
if [ ! -d "$root" ] || [ ! -w "$root" ]; then
  echo "labtex-backup: $root is not a directory $(id -un) can write. A backup root other than /var/backups/labtex" \
    "must exist (install -d -o labtex -g labtex -m 0700 $root) and, outside /var, be listed in the unit's" \
    "ReadWritePaths= (a drop-in of labtex-backup.service; RUNBOOK §4.1)." >&2
  exit 1
fi
dest="$root/$(date +%F)"
# A second run on the same day (by hand, say) gets its own directory.
[ -e "$dest" ] && dest="$root/$(date +%F-%H%M%S)"

labtex backup "$dest"
labtex backup:prune "$root" --keep-daily "$keep_daily" --keep-weekly "$keep_weekly"

if [ -n "${LABTEX_BACKUP_OFFSITE:-}" ]; then
  rsync -aH --delete --partial --info=stats1 -e "${LABTEX_BACKUP_SSH:-ssh -F none -o BatchMode=yes}" "$root/" "$LABTEX_BACKUP_OFFSITE/"
fi

if [ -n "${LABTEX_BACKUP_RESTIC_REPOSITORY:-}" ]; then
  # Every snapshot is one complete backup directory; unchanged blobs are recognised by content, not uploaded again.
  restic -r "$LABTEX_BACKUP_RESTIC_REPOSITORY" backup --tag labtex --host labtex "$dest"
  restic -r "$LABTEX_BACKUP_RESTIC_REPOSITORY" forget --tag labtex --host labtex --group-by host,tags \
    --keep-daily "$keep_daily" --keep-weekly "$keep_weekly" --prune
fi
