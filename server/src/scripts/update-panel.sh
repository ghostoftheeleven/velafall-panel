#!/usr/bin/env bash
# Обновление панели из интерфейса (docs/releases.md). Запускается панелью через systemd-run отдельной службой
# velafall-update: install.sh останавливает velafall.service, и процесс обновления не должен остановиться вместе с ней.
#
#   update-panel.sh КАТАЛОГ_ПАНЕЛИ КАТАЛОГ_СОСТОЯНИЯ ВЕРСИЯ ТЕКУЩАЯ_ВЕРСИЯ
#
# 1. Скачивает тег релиза и берёт install.sh из него (новая версия сама знает, как себя установить).
# 2. Запускает install.sh без терминала с PANEL_UPDATE_REF=ВЕРСИЯ: резервная копия БД, сборка, перезапуск, проверка запуска.
#    Логин, пароль, порт, .env и данные не меняются — как при обновлении из терминала.
# 3. Если установка не удалась после смены кода — откат: прежний коммит, БД из проверенной резервной копии этого
#    обновления, прежние dist/node_modules без обращения в сеть (при их отсутствии — сборка), запуск.
# Состояние — КАТАЛОГ_СОСТОЯНИЯ/status.json (его читает панель), журнал — update.log там же.
set -uo pipefail

INSTALL_DIR="$1"
STATE_DIR="$2"
TARGET="$3"
FROM="$4"

STATUS_FILE="$STATE_DIR/status.json"
LOG_FILE="$STATE_DIR/update.log"
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
VERSION_RE='^v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}$'

if ! [[ "$TARGET" =~ $VERSION_RE ]]; then echo "Некорректная версия: $TARGET" >&2; exit 2; fi
if ! [[ "$FROM" =~ $VERSION_RE ]]; then FROM="unknown"; fi

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
umask 077

write_status() { # write_status СОСТОЯНИЕ "сообщение" — сообщения только из этого файла, без кавычек и переводов строк
  local finished="null"
  if [ "$1" != running ]; then finished="\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\""; fi
  printf '{"state":"%s","from":"%s","to":"%s","started_at":"%s","finished_at":%s,"message":"%s"}\n' \
    "$1" "$FROM" "$TARGET" "$STARTED_AT" "$finished" "$2" > "$STATUS_FILE.tmp"
  mv -f "$STATUS_FILE.tmp" "$STATUS_FILE"
}

: > "$LOG_FILE"
exec >> "$LOG_FILE" 2>&1 < /dev/null
write_status running "Обновление до $TARGET"
echo "=== Обновление панели $FROM → $TARGET ($STARTED_AT)"

git_() { git -c safe.directory="$INSTALL_DIR" -C "$INSTALL_DIR" "$@"; }

# Каталог данных панели: VELAFALL_DATA_DIR (или прежнее DEMENSION_DATA_DIR) из server/.env, как читает server/src/config.ts.
# Относительный путь считается от каталога панели. Без этого откат БД молча «успешно» завершался бы при вынесенном каталоге.
panel_data_dir() {
  local value dir="$INSTALL_DIR/data"
  if [ -f "$INSTALL_DIR/server/.env" ]; then
    value="$(awk '
      { sub(/^[[:space:]]*(export[[:space:]]+)?/, "") }
      /^(VELAFALL|DEMENTIA|DEMENSION)_DATA_DIR[[:space:]]*=/ {
        rank = /^VELAFALL_/ ? 3 : /^DEMENTIA_/ ? 2 : 1
        if (rank >= best) { best = rank; sub(/^[^=]*=[[:space:]]*/, ""); value = $0 }
      }
      END { print value }
    ' "$INSTALL_DIR/server/.env")"
    value="${value%$'\r'}"
    value="${value#\"}"; value="${value%\"}"
    value="${value#\'}"; value="${value%\'}"
    if [ -n "$value" ]; then
      case "$value" in
        /*) dir="$value" ;;
        *) dir="$INSTALL_DIR/$value" ;;
      esac
    fi
  fi
  printf '%s' "$dir"
}
DATA_DIR="$(panel_data_dir)"

panel_port() { # порт из server/.env (по умолчанию 3001)
  local port
  port="$(sed -n 's/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}PORT[[:space:]]*=[[:space:]]*\([0-9]\{1,5\}\).*/\2/p' "$INSTALL_DIR/server/.env" 2>/dev/null | head -n1)"
  printf '%s' "${port:-3001}"
}

panel_up() { # ждёт ответа /api/health до 60 секунд
  local port
  port="$(panel_port)"
  for _ in $(seq 1 60); do
    if curl -fsS --max-time 2 "http://127.0.0.1:${port}/api/health" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}

service_name() { # velafall.service; до v0.1.4 служба называлась demension.service (install.sh мог не дойти до её замены)
  if systemctl cat velafall.service >/dev/null 2>&1; then echo velafall.service; else echo demension.service; fi
}

ensure_running() { # панель не должна остаться остановленной
  local service
  service="$(service_name)"
  if ! systemctl is-active --quiet "$service"; then systemctl start "$service" || true; fi
}

# Снимок прежней работающей сборки, который install.sh делает до npm ci/сборки. Благодаря ему откат не зависит
# от сети: npm ci в момент отката мог бы повторить ту же ошибку, из-за которой обновление уже не установилось.
RUNTIME_BACKUP_DIR="$DATA_DIR/update-runtime"
runtime_backup_complete() {
  [ -f "$RUNTIME_BACKUP_DIR/complete" ] &&
    [ -f "$RUNTIME_BACKUP_DIR/server-dist/index.js" ] &&
    [ -f "$RUNTIME_BACKUP_DIR/client-dist/index.html" ] &&
    [ -d "$RUNTIME_BACKUP_DIR/server-node_modules" ] &&
    [ -n "$(ls -A "$RUNTIME_BACKUP_DIR/server-node_modules" 2>/dev/null)" ]
}

copy_tree_verified() { # copy_tree_verified ИСТОЧНИК НАЗНАЧЕНИЕ — сначала полная копия рядом, затем замена
  local src="$1" dst="$2" tmp old
  tmp="${dst}.restore-new"
  old="${dst}.restore-old"
  rm -rf "$tmp" "$old"
  if ! cp -a "$src" "$tmp"; then
    rm -rf "$tmp"
    return 1
  fi
  if [ -e "$dst" ] || [ -L "$dst" ]; then
    if ! mv "$dst" "$old"; then
      rm -rf "$tmp"
      return 1
    fi
  fi
  if mv "$tmp" "$dst"; then
    rm -rf "$old"
    return 0
  fi
  if [ -e "$old" ] || [ -L "$old" ]; then mv "$old" "$dst" 2>/dev/null || true; fi
  rm -rf "$tmp"
  return 1
}

restore_runtime_backup() {
  runtime_backup_complete || return 1
  copy_tree_verified "$RUNTIME_BACKUP_DIR/server-dist" "$INSTALL_DIR/server/dist" &&
    copy_tree_verified "$RUNTIME_BACKUP_DIR/client-dist" "$INSTALL_DIR/client/dist" &&
    copy_tree_verified "$RUNTIME_BACKUP_DIR/server-node_modules" "$INSTALL_DIR/server/node_modules"
}

# BEGIN DB SNAPSHOT — одинаковый код в install.sh и update-panel.sh (оба распространяются отдельными файлами).
db_snapshot_id() {
  od -An -N16 -tx1 /dev/urandom | tr -d ' \n'
}

db_file_hash() {
  sha256sum < "$1" | awk '{print $1}'
}

# Канонический v1 читается и уже установленным updater. При проверке повторяем его из самих файлов:
# пути из манифеста никогда не используются как аргументы команд.
db_backup_manifest() {
  local dir="$1" name="$2" stamp="$3" suffix file size hash
  printf 'dementia-db-backup-v1\n'
  for suffix in "" "-wal" "-shm"; do
    file="$dir/$name$suffix.$stamp"
    [ ! -L "$file" ] || return 1
    if [ -n "$suffix" ] && [ ! -e "$file" ]; then continue; fi
    [ -f "$file" ] && { [ -n "$suffix" ] || [ -s "$file" ]; } || return 1
    size=$(stat -c '%s' "$file") || return 1
    hash=$(db_file_hash "$file") || return 1
    printf '%s %s %s\n' "$name$suffix.$stamp" "$size" "$hash" || return 1
  done
}

# Один маркер на попытку. В нём зафиксировано и отсутствие каждой БД, и точное содержимое
# всех её манифестов. Даже одновременная потеря WAL и строки о нём нарушает проверку.
db_set_manifest() {
  local dir="$1" stamp="$2" id="$3" name manifest hash suffix
  printf 'velafall-db-set-v1 %s\n' "$id"
  for name in velafall.db dementia.db demension.db sirena.db; do
    manifest="$dir/$name.$stamp.complete"
    [ ! -L "$manifest" ] || return 1
    if [ -f "$manifest" ]; then
      hash=$(db_file_hash "$manifest") || return 1
    else
      [ ! -e "$manifest" ] || return 1
      for suffix in "" "-wal" "-shm"; do
        [ ! -e "$dir/$name$suffix.$stamp" ] && [ ! -L "$dir/$name$suffix.$stamp" ] || return 1
      done
      hash=absent
    fi
    printf '%s %s\n' "$name" "$hash" || return 1
  done
}

# Выход по ошибке или сигналу во время замены. Не удаляем последние экземпляры оригиналов,
# если даже их возврат не удался. После SIGKILL каталог также переживает перезапуск сценария.
undo_db_restore() {
  trap '' HUP INT TERM
  local file ok=true
  [ -d "$pending" ] || return 0
  if [ "$phase" = installing ]; then
    for file in "${files[@]}"; do
      rm -f -- "$DATA_DIR/$file" || ok=false
    done
  fi
  if [ "$phase" != preparing ]; then
    for file in "$pending/live"/*; do
      [ -e "$file" ] || continue
      mv -fT -- "$file" "$DATA_DIR/${file##*/}" || ok=false
    done
  fi
  # Только rmdir для live: ошибка чтения каталога не должна привести к потере оригиналов.
  if [ "$ok" = true ]; then
    rm -rf -- "$pending/new"
    if [ -d "$pending/live" ]; then rmdir -- "$pending/live" || ok=false; fi
    rmdir -- "$pending" || ok=false
  fi
  if [ "$ok" != true ]; then
    echo "Нужна ручная проверка БД. Исходные файлы сохранены в $DATA_DIR и $pending/live." >&2
  fi
}

restore_db_backups() (
  local stamp="$1" id="$2" dir="$DATA_DIR/backups" pending="$DATA_DIR/.db-restore-pending"
  local marker expected name file suffix source stage quarantine phase=preparing keep=false
  local files=()
  [[ "$stamp" =~ ^[0-9]{8}-[0-9]{6}$ && "$id" =~ ^[0-9a-f]{32}$ ]] || exit 1
  marker="$dir/databases.$stamp.complete"
  [ -f "$marker" ] && [ ! -L "$marker" ] && [ ! -L "$dir" ] || exit 1
  expected=$(db_set_manifest "$dir" "$stamp" "$id") || exit 1
  cmp -s "$marker" <(printf '%s\n' "$expected") || exit 1

  stage="$pending/new"
  quarantine="$DATA_DIR/db-quarantine-$stamp-$id"
  [ ! -e "$quarantine" ] && [ ! -L "$quarantine" ] || exit 1
  mkdir -m 700 -- "$pending" || exit 1
  trap undo_db_restore EXIT
  trap 'exit 1' HUP INT TERM
  mkdir -m 700 -- "$stage" "$pending/live" || exit 1
  for name in velafall.db dementia.db demension.db sirena.db; do
    [ -f "$dir/$name.$stamp.complete" ] || continue
    for suffix in "" "-wal" "-shm"; do
      file="$name$suffix"
      source="$dir/$file.$stamp"
      [ ! -L "$source" ] || exit 1
      [ -e "$source" ] || continue
      [ -f "$source" ] && cp -a -- "$source" "$stage/$file.$stamp" || exit 1
      files+=("$file")
    done
    # Размеры и SHA-256 проверяются на подготовленных копиях до перемещения хоть одного оригинала.
    expected=$(db_backup_manifest "$stage" "$name" "$stamp") || exit 1
    printf '%s\n' "$expected" > "$stage/$name.$stamp.complete" || exit 1
    cmp -s "$dir/$name.$stamp.complete" "$stage/$name.$stamp.complete" || exit 1
  done
  expected=$(db_set_manifest "$stage" "$stamp" "$id") || exit 1
  cmp -s "$marker" <(printf '%s\n' "$expected") || exit 1

  phase=moving
  for name in velafall.db dementia.db demension.db sirena.db; do
    for suffix in "" "-wal" "-shm"; do
      file="$name$suffix"
      source="$DATA_DIR/$file"
      [ ! -L "$source" ] || exit 1
      [ -e "$source" ] || continue
      [ -f "$source" ] && mv -T -- "$source" "$pending/live/$file" || exit 1
      if [ "$name" = sirena.db ] && [ ! -f "$stage/sirena.db.$stamp.complete" ]; then keep=true; fi
    done
  done

  phase=installing
  for file in "${files[@]}"; do
    mv -T -- "$stage/$file.$stamp" "$DATA_DIR/$file" || exit 1
    cmp -s "$dir/$file.$stamp" "$DATA_DIR/$file" || exit 1
  done
  # Переименование в том же каталоге фиксирует замену. При первой миграции оставляем всю
  # отложенную версию вместе с созданной Sirena на случай ручного извлечения новых событий.
  mv -T -- "$pending" "$quarantine" || exit 1
  trap - EXIT HUP INT TERM
  if [ "$keep" = true ]; then
    rm -rf -- "$quarantine/new"
    echo "Базы неудачного обновления, включая новую sirena.db, отложены в $quarantine/live"
  else
    rm -rf -- "$quarantine" || echo "Не удалось очистить $quarantine" >&2
  fi
)
# END DB SNAPSHOT

# Выбираем только снимок с одноразовым идентификатором этого запуска. Время недостаточно:
# прошлый запуск мог быть в ту же секунду, а часы могли перевести.
find_db_snapshot() {
  local id="$1" file header stamp found=""
  for file in "$DATA_DIR/backups/databases."*.complete; do
    [ -f "$file" ] && [ ! -L "$file" ] || continue
    stamp=${file##*/databases.}
    stamp=${stamp%.complete}
    [[ "$stamp" =~ ^[0-9]{8}-[0-9]{6}$ ]] || continue
    IFS= read -r header < "$file" || continue
    [ "$header" = "velafall-db-set-v1 $id" ] || continue
    [ -z "$found" ] || return 1
    found="$stamp"
  done
  printf '%s' "$found"
}

OLD_REV="$(git_ rev-parse HEAD 2>/dev/null || true)"
if [ -z "$OLD_REV" ]; then
  write_status failed "Каталог панели не является клоном git: обновите панель командой установки из терминала"
  exit 1
fi

if [ -e "$DATA_DIR/.db-restore-pending" ] || [ -L "$DATA_DIR/.db-restore-pending" ]; then
  write_status failed "Предыдущий откат БД прерван. Проверьте исходные файлы в каталоге данных и .db-restore-pending/live"
  exit 1
fi

echo "--- Получение релиза $TARGET"
if ! git_ fetch --no-tags origin "+refs/tags/${TARGET}:refs/tags/${TARGET}" \
  || ! git_ show "refs/tags/${TARGET}:install.sh" > "$STATE_DIR/install.sh"; then
  ensure_running
  write_status failed "Не удалось скачать релиз $TARGET с GitHub. Панель работает на прежней версии"
  exit 1
fi

DB_SNAPSHOT_ID=$(db_snapshot_id)
if ! [[ "$DB_SNAPSHOT_ID" =~ ^[0-9a-f]{32}$ ]]; then
  write_status failed "Не удалось подготовить идентификатор снимка БД"
  exit 1
fi

echo "--- Установка $TARGET (install.sh)"
# VELAFALL_UPDATE_MANAGED=1 зеркалирует Windows-контракт: install.sh восстанавливает файлы, но не запускает службу —
# сначала updater возвращает прежний коммит и проверенную БД.
(cd "$INSTALL_DIR" && VELAFALL_UPDATE_MANAGED=1 VELAFALL_DB_SNAPSHOT_ID="$DB_SNAPSHOT_ID" PANEL_UPDATE_REF="$TARGET" bash "$STATE_DIR/install.sh")
RC=$?
rm -f "$STATE_DIR/install.sh"

if [ "$RC" = 0 ] && panel_up; then
  rm -rf "$RUNTIME_BACKUP_DIR"
  echo "=== Панель обновлена до $TARGET"
  write_status success "Панель обновлена до $TARGET"
  exit 0
fi
echo "=== install.sh завершился с кодом $RC"

NEW_REV="$(git_ rev-parse HEAD 2>/dev/null || true)"
BACKUP=$(find_db_snapshot "$DB_SNAPSHOT_ID")
if [ "$NEW_REV" = "$OLD_REV" ] && [ -z "$BACKUP" ]; then
  # Код не менялся (не скачался релиз, локальные правки): прежняя версия цела, достаточно убедиться, что она запущена
  ensure_running
  write_status failed "Обновление не выполнено, код панели не менялся. Подробности в журнале"
  exit 1
fi

echo "--- Откат на прежнюю версию ($OLD_REV)"
write_status running "Обновление не удалось, откат на $FROM"
# Живую службу оставлять нельзя: она держит открытой БД, пока ниже подменяются код и файл БД
if ! systemctl stop "$(service_name)"; then
  ensure_running
  write_status failed "Не удалось остановить службу перед откатом. Обновите панель командой установки из терминала"
  exit 1
fi
for _ in $(seq 1 30); do
  systemctl is-active --quiet "$(service_name)" || break
  sleep 1
done
if systemctl is-active --quiet "$(service_name)"; then
  ensure_running
  write_status failed "Служба не остановилась за 30 секунд, откат отменён. Обновите панель командой установки из терминала"
  exit 1
fi
# reset --hard без проверки нельзя: при сбое (битый .git, блокировка) дальше восстановилась бы старая БД
# поверх НОВОГО кода — состояние хуже исходного
if ! git_ reset --hard "$OLD_REV"; then
  ensure_running
  write_status failed "Откат кода не удался (git reset). Обновите панель командой установки из терминала"
  exit 1
fi

# Откат всех БД одной попытки, включая их прежние имена и состояние до появления Sirena.
if [ -n "$BACKUP" ] && restore_db_backups "$BACKUP" "$DB_SNAPSHOT_ID"; then
  echo "БД восстановлена из проверенной резервной копии databases.$BACKUP.complete"
else
  echo "Полная проверенная резервная копия БД этого обновления недоступна. Проверьте $DATA_DIR/backups и $DATA_DIR/.db-restore-pending."
  write_status failed "Откат БД не выполнен. Служба оставлена остановленной до ручной проверки данных"
  exit 1
fi

ROLLBACK_BUILD_OK=false
if restore_runtime_backup; then
  echo "Прежние dist и production-зависимости восстановлены из снимка без обращения в сеть"
  ROLLBACK_BUILD_OK=true
else
  echo "Снимок прежней сборки недоступен — пересобираю прежнюю версию"
  if (cd "$INSTALL_DIR" && npm ci --prefix server && npm ci --prefix client && npm run build); then
    ROLLBACK_BUILD_OK=true
  fi
fi

ROLLBACK_OK=false
if [ "$ROLLBACK_BUILD_OK" = true ]; then
  systemctl restart "$(service_name)" || true
  if panel_up; then ROLLBACK_OK=true; fi
fi

if [ "$ROLLBACK_OK" = true ]; then
  rm -rf "$RUNTIME_BACKUP_DIR"
  echo "=== Откат выполнен: панель работает на $FROM"
  write_status rolled_back "Обновление до $TARGET не удалось, панель возвращена на $FROM. Подробности в журнале"
  exit 1
fi
ensure_running
echo "=== Откат не удался"
write_status failed "Обновление и откат не удались. Обновите панель командой установки из терминала"
exit 1
