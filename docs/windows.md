# Установка панели на Windows

Новая установка использует `C:\velafall-panel`. Установка из прежней версии сохраняет существующий путь, включая `C:\dementia-panel` или каталог из `DEMENTIA_INSTALL_DIR`.

При обновлении из интерфейса v0.3.38 установщик регистрирует `velafall` с ручным запуском. До подтверждения старым скриптом работает служба `dementia`. Одноразовая задача `VelafallServiceMigration` ждёт `success` в `data\update\status.json`, останавливает старую службу, запускает новую и проверяет HTTP. При ошибке запуска возвращается старая служба. При ручном обновлении установщик переключает службы сам.

Панель может работать службой Windows Server или десктопной Windows — установка выполняется `install.ps1` из корня репозитория (аналог `install.sh` для Linux).

## Требования

- Windows 10/11 или Windows Server 2016+ (только **x64**, ARM не поддерживается);
- PowerShell от имени **администратора** (Windows PowerShell 5.1, встроенный в систему);
- доступ в интернет (nodejs.org, github.com, api.github.com).

## Установка

В PowerShell от администратора:

```powershell
Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/ghostoftheeleven/velafall-panel/main/install.ps1 -OutFile "$env:TEMP\velafall-install.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\velafall-install.ps1"
```

или локально из клона репозитория: `.\install.ps1`.

Запуск конвейером `irm … | iex` **не поддерживается**: PowerShell 5.1 читает файл без BOM как ANSI и ломает русские строки — скрипт скачивается файлом и запускается как файл (поэтому все `.ps1` проекта хранятся в UTF-8 с BOM).

Логин и пароль администратора при первой установке генерируются случайно и показываются один раз в конце установки. Свои значения — через `PANEL_USER`/`PANEL_PASSWORD`.

## Что делает установщик

1. **Инструменты.** Установщик использует доступные Node.js ≥ 22.13 и npm из одного каталога. При необходимости он загружает ZIP Node.js 22 LTS с nodejs.org, проверяет SHA-256 по `SHASUMS256.txt` и распаковывает его в `%ProgramFiles%\Velafall Panel Runtime\nodejs`. Служба использует полный путь к `node.exe`. Git при необходимости устанавливается из портативного архива MinGit с проверкой SHA-256 по полю `digest` GitHub.
2. Копирует/клонирует код в `C:\velafall-panel` (переопределяется `VELAFALL_INSTALL_DIR`). Каталог сразу закрывается по ACL: доступ только у SYSTEM и Administrators — это же покрывает `data`, `server\.env` и журналы.
3. `npm ci` и сборка; перед обновлением — резервная копия БД в `data\backups\` (хранятся 5 наборов, как на Linux).
4. Служба Windows через **WinSW**: `service\velafall.exe` + `service\velafall.xml` (id `velafall`, автозапуск, перезапуск при сбое, журналы в `service\logs` с ротацией). Исполняемый файл WinSW проверяется по закреплённому в скрипте SHA-256.
5. Правило брандмауэра `VelafallPanel-TCP-<порт>`; панель проверяется запросом `/api/health`.

## Проверка в CI

Задание `install-windows` на `windows-latest` всегда проверяет BOM и синтаксис PowerShell 5.1. Для обычных изменений интерфейса и документации этого достаточно. Смена только номера версии в корневом `package.json` тоже не запускает установку.

Полный сценарий `server/test/install/windows.ps1` включает PSScriptAnalyzer, установку WinSW, обновление, перенос и откат. Его запускают изменения PowerShell, установщиков, тестов установки, зависимостей и настроек сборки, CLI, конфигурации, БД, переноса, резервных копий, секретов и обновления панели. Список хранится в `.github/scripts/windows-scope.mjs`. Для PR сравнение идёт с базовым коммитом, для push на main дополнительно проверяются все изменения после последнего релиза. Если Git не смог определить разницу, выполняется полный сценарий.

В полном сценарии действуют следующие настройки.


- npm-кэш восстанавливается закреплённым `actions/cache` в один абсолютный путь `${{ runner.temp }}/velafall-npm` (кэшируется его `_cacache`) по ключу с ОС, архитектурой и хэшем обоих lock-файлов (`server/package-lock.json` и `client/package-lock.json`); шаг теста получает `npm_config_cache` с этим путём, а дочерние `npm ci` наследуют `npm_config_prefer_offline=true`. `actions/setup-node` здесь не используется: в образе runner уже есть системный Node.js, а реальный portable bootstrap проверяет сам `install.ps1`. После `windows.ps1` шаг без рекурсивного сканирования сообщает о наличии `_cacache/content-v2` и возвращает исходный код выхода теста.
- Только в Windows-задании выставлено `npm_config_audit=false`: оно отключает повторный implicit audit множества `npm ci` внутри установщика и обновлений. Блокирующие `npm audit --omit=dev --audit-level=high` сервера и клиента в Linux-заданиях сохраняются.
- PSScriptAnalyzer закреплён версией **1.24.0** и кэшируется в профиле runner. Если кэш отсутствует или модуль не импортируется, тест устанавливает ту же версию из PSGallery и продолжает полную проверку.
- `VELAFALL_FORCE_BOOTSTRAP=1` сохраняется: установщик по-прежнему реально скачивает и проверяет portable Node.js и MinGit, даже если подходящие инструменты уже есть в образе runner.
- Тест выводит длительность этапов и общее время. В таймингах только названия этапов и секунды; учётные данные в выводе установщика по-прежнему маскируются перед печатью.

## Переменные окружения (неинтерактивный режим)

Те же, что у `install.sh`: `PANEL_PORT`, `PANEL_USER`, `PANEL_PASSWORD`, `PANEL_RESET_CREDENTIALS`, `PANEL_UPDATE_REF` (`vX.Y.Z` — обновление до релиза), `MIGRATE`, `MIGRATE_FROM`, `MIGRATE_FILE`, `MIGRATION_CODE`, `MIGRATE_REPLACE`, `PANEL_CERT_MODE` (`cf`/`http`/`ip`/`custom`/`none`, при переносе ещё `keep`), `PANEL_DOMAIN`, `PANEL_EMAIL`, `CF_API_TOKEN`, `PANEL_CERT_FILE`, `PANEL_KEY_FILE`, `PANEL_CERT_IP` (IP для режима `ip`; по умолчанию — определённый внешний IPv4), `VELAFALL_INSTALL_DIR`, `PANEL_NONINTERACTIVE=1`.

## Отличия от Linux-установки

- **Нет fail2ban** — защита SSH от перебора паролей недоступна; защитные меры панели — в разделе «Безопасность».
- Служба — WinSW вместо systemd: `Get-Service velafall`, `Restart-Service velafall`, журналы — `C:\velafall-panel\service\logs\` (`velafall.out.log`/`velafall.err.log` с ротацией по размеру), а не journalctl.
- Брандмауэр Windows вместо ufw/firewalld — правила `VelafallPanel-TCP-*`.
- HTTPS предлагается настроить и при **чистой установке** (не только при переносе): те же варианты — Cloudflare DNS, HTTP-01, самоподписанный на IP, свои файлы или без HTTPS. Для HTTP-01 нужен свободный порт 80: его может держать IIS или драйвер `http.sys` (проверка — `netsh http show servicestate`).
- Доступ к данным ограничен ACL (SYSTEM + Administrators) вместо `chmod 700`.

## Обновление

- Из интерфейса — как на Linux (docs/releases.md): кнопка «Обновить до vX.Y.Z». Панель запускает `update-panel.ps1` через запланированную задачу **`VelafallPanelUpdate`** (от SYSTEM) — задача живёт вне дерева процессов службы WinSW и переживает остановку панели. Механика та же: `install.ps1` из тега релиза, резервная копия БД, при сбое — откат на прежний коммит и прежнюю БД; состояние в `data\update\status.json`, журнал — `data\update\update.log`. Обновление из интерфейса доступно, только если панель запущена службой (`VELAFALL_SERVICE=winsw` выставляется WinSW).
- Из PowerShell — повторный запуск `install.ps1`. Установка из Git обновляется до `main` или `PANEL_UPDATE_REF`; для копии исходников без `.git` запускайте скрипт из новой копии. При обновлении служба должна остановиться до копирования БД и сборки. При сбое ручного обновления перед возвратом прежней службы БД восстанавливается из полного SHA-256-проверенного снимка этого запуска; если снимок повреждён, служба не запускается вслепую и выводится путь к резервным копиям. При сбое обновления из интерфейса служба остаётся остановленной до восстановления прежней версии средствами `update-panel.ps1` (без дублирующего отката БД в `install.ps1`).

## Перенос панели

С v0.3.61 в набор резервной копии при обновлении входят обе базы панели, если Сирена создала `data\sirena.db`. PowerShell проверяет общий манифест `databases.*.complete`, контрольные суммы БД и журналы WAL/SHM. При откате первой миграции отложенная база Сирены остаётся в `data\db-quarantine-<время>-<id>\live`. Если обнаружен `data\.db-restore-pending`, проверьте [незавершённый откат](backups.md#откат-установки) перед повторным запуском.

Выполняется тем же `install.ps1` по тем же правилам, что на Linux (docs/migration.md): на прежней панели «Безопасность → Перенос панели» выдаёт код, дальше либо интерактивно («2) Перенос»), либо неинтерактивно `MIGRATE_FROM`/`MIGRATE_FILE` + `MIGRATION_CODE`. Перенос возможен в обе стороны между Linux- и Windows-установками: архив переноса платформенно-независим.

## Удаление

```powershell
C:\velafall-panel\service\velafall.exe stop
C:\velafall-panel\service\velafall.exe uninstall
Remove-NetFirewallRule -Name 'VelafallPanel-TCP-*'
Remove-Item C:\velafall-panel -Recurse -Force
```

Данные (`C:\velafall-panel\data`, включая ключ шифрования `secret.key`) перед удалением сохраните — без них ноды не подключить обратно.
