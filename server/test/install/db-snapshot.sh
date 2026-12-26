#!/usr/bin/env bash
# Запуск только из update-panel-script.test.ts. Здесь нет установки или вызовов настоящих служб.
set -euo pipefail
work="$1"
# shellcheck disable=SC1091
. "$work/functions.sh"
unset VELAFALL_DB_SNAPSHOT_ID VELAFALL_UPDATE_MANAGED
export SERVICE_STOPPED=true RESTORE_SERVICE=stub PANEL_UP=false YELLOW="" NC="" GREEN=""
runtime_backup_complete() { return 1; }
systemctl() {
  case "$1" in
    stop) return 0 ;;
    is-active) return 1 ;;
    start) touch "$DATA_DIR/started" ;;
    *) exit 9 ;;
  esac
}

make_data() {
  DATA_DIR="$work/$1"
  mkdir "$DATA_DIR"
  printf 'main-original' > "$DATA_DIR/velafall.db"
  printf 'wal-original' > "$DATA_DIR/velafall.db-wal"
  printf 'legacy-original' > "$DATA_DIR/demension.db"
}
write_sirena() {
  local suffix
  for suffix in "" -wal -shm; do printf '%s' "$1$suffix" > "$DATA_DIR/sirena.db$suffix"; done
}
assert_sirena() {
  local suffix
  for suffix in "" -wal -shm; do [ "$(cat "$1/sirena.db$suffix")" = "$2$suffix" ]; done
}

make_data 'manual rollback'
write_sirena original
save_db_backups
printf 'main-migrated' > "$DATA_DIR/velafall.db"
printf 'shm-migrated' > "$DATA_DIR/velafall.db-shm"
rm "$DATA_DIR/demension.db"
write_sirena migrated
restore_stopped_service
[ -e "$DATA_DIR/started" ]
[ "$(cat "$DATA_DIR/velafall.db")" = main-original ]
[ "$(cat "$DATA_DIR/velafall.db-wal")" = wal-original ]
[ ! -e "$DATA_DIR/velafall.db-shm" ]
[ "$(cat "$DATA_DIR/demension.db")" = legacy-original ]
assert_sirena "$DATA_DIR" original

# Сбой и сигнал на установке второго WAL должны вернуть обе живые версии.
printf 'live' > "$DATA_DIR/velafall.db"
write_sirena live
for fault in error signal; do
  mv() {
    if [[ "$*" == *'.db-restore-pending/new/sirena.db-wal.'* ]]; then
      if [ "$fault" = signal ]; then kill -TERM "$BASHPID"; fi
      return 1
    fi
    command mv "$@"
  }
  if restore_db_backups "$DB_BACKUP_STAMP" "$DB_SNAPSHOT_ID"; then echo 'принят частичный откат' >&2; exit 1; fi
  unset -f mv
  [ "$(cat "$DATA_DIR/velafall.db")" = live ]
  assert_sirena "$DATA_DIR" live
  [ ! -e "$DATA_DIR/.db-restore-pending" ]
done

# Порча второй базы не позволяет подменить первую и не запускает прежнюю службу.
rm "$DATA_DIR/started"
printf x >> "$DATA_DIR/backups/sirena.db-wal.$DB_BACKUP_STAMP"
restore_stopped_service
[ ! -e "$DATA_DIR/started" ]
[ "$(cat "$DATA_DIR/velafall.db")" = live ]
assert_sirena "$DATA_DIR" live

make_data 'legacy updater'
export VELAFALL_UPDATE_MANAGED=1
save_db_backups
write_sirena just-created
restore_stopped_service
[ ! -e "$DATA_DIR/started" ]
for suffix in "" -wal -shm; do [ ! -e "$DATA_DIR/sirena.db$suffix" ]; done
assert_sirena "$DATA_DIR/db-quarantine-$DB_BACKUP_STAMP-$DB_SNAPSHOT_ID/live" just-created
[ "$(head -1 "$DATA_DIR/backups/velafall.db.$DB_BACKUP_STAMP.complete")" = dementia-db-backup-v1 ]

make_data 'legacy invalid set'
write_sirena original
save_db_backups
write_sirena live
rm "$DATA_DIR/backups/sirena.db-wal.$DB_BACKUP_STAMP"
restore_stopped_service
assert_sirena "$DATA_DIR" live
for name in velafall.db demension.db; do
  [ ! -e "$DATA_DIR/backups/$name.$DB_BACKUP_STAMP.complete" ]
  [ -e "$DATA_DIR/backups/$name.$DB_BACKUP_STAMP.complete.held" ]
done

make_data 'current updater'
export VELAFALL_DB_SNAPSHOT_ID=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
save_db_backups
write_sirena managed
restore_stopped_service
assert_sirena "$DATA_DIR" managed
[ ! -e "$DATA_DIR/started" ]

make_data 'failed original return'
write_sirena original
save_db_backups
write_sirena live
mv() {
  if [[ "$*" == *'.db-restore-pending/new/sirena.db-wal.'* || "$*" == *'-fT -- '*'.db-restore-pending/live/sirena.db-wal '* ]]; then return 1; fi
  command mv "$@"
}
if restore_db_backups "$DB_BACKUP_STAMP" "$DB_SNAPSHOT_ID"; then exit 1; fi
unset -f mv
[ "$(cat "$DATA_DIR/.db-restore-pending/live/sirena.db-wal")" = live-wal ]
if restore_db_backups "$DB_BACKUP_STAMP" "$DB_SNAPSHOT_ID"; then exit 1; fi
[ "$(cat "$DATA_DIR/.db-restore-pending/live/sirena.db-wal")" = live-wal ]

make_data 'interrupted snapshot'
write_sirena original
cp() { [[ "$*" != *'sirena.db-wal'* ]] && command cp "$@"; }
if save_db_backups; then echo 'принят оборванный снимок' >&2; exit 1; fi
unset -f cp
[ -z "$(ls -A "$DATA_DIR/backups")" ]
assert_sirena "$DATA_DIR" original

# Для шести старых пар и запуска с тремя БД нужны пять полных отметок.
dir="$DATA_DIR/backups"
mkdir "$dir/pre-migration-keep"
for j in {1..6}; do
  for name in dementia.db sirena.db; do
    touch "$dir/$name.20000101-00000$j" "$dir/$name-wal.20000101-00000$j" \
      "$dir/$name-shm.20000101-00000$j" "$dir/$name.20000101-00000$j.complete"
  done
  touch "$dir/databases.20000101-00000$j.complete"
done
save_db_backups
[ -d "$dir/pre-migration-keep" ]
[ "$(find "$dir" -name 'databases.*.complete' | wc -l)" -eq 5 ]
[ "$(find "$dir" -name '*20000101-00000[12]*' | wc -l)" -eq 0 ]
[ "$(find "$dir" -name '*20000101-000003*' | wc -l)" -eq 9 ]
echo 'DB SNAPSHOT OK'
