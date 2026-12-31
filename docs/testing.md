# Тесты

В CI сценарий `upgrade.sh` запускается отдельно с v0.1.0 и v0.3.38. Для второй проверки используется скрипт обновления из старой сборки. Windows также проверяет переход с установленной v0.3.38, запуск WinSW, вход прежнего администратора и удаление старой службы.

Оформление Velafall проверяют `theme.test.ts`, `pwa.test.ts`, `Navbar.test.tsx` и `subscription-page.test.ts`. Пропуски и одиночные замеры проверяет `MetricCurve.test.tsx`, охват нагрузки — `serverHealth.test.ts`, направления трафика и настройку блоков — `OverviewView.test.tsx`.

Локально используйте версию Node.js из `.nvmrc`, как в CI. Для клиента Vitest ограничен двумя воркерами, ожидание асинхронного UI в Testing Library — 5 с. Тесты с большим списком серверов и затратными операциями 2FA имеют отдельные лимиты времени.

Cloudflare: `cloudflare-panel.test.ts` — реальные API/БД/файлы TLS с подменой Cloudflare и ACME; сохранённый токен, защита адресов VPN,
чужих DNS-записей, откат, неизменность клиентов, доверенные IP прокси и дополнительный listener. Регрессия повторного выпуска проверяет,
что существующий `proxied: true` сохраняется. `cloudflare-process.test.ts` — настоящий процесс, перезапуск с дополнительным портом, HTTPS API
и WSS на нём при сохранении основного входа. `client/src/components/security/CloudflarePanel.test.tsx` — статус токена, повторное использование
без раскрытия секрета и явное подтверждение настройки домена.

Тесты сервера — vitest, каталог `server/test`. Каждый тестовый файл
получает собственный каталог данных (`test/setup.ts` → `VELAFALL_DATA_DIR`) и, следовательно, свою БД, поэтому файлы
выполняются параллельно в отдельных воркерах. Исключение — прогон с реальными Docker-нодами (`nodes.sh up`): файлы
`real-*` делят одни контейнеры, поэтому e2e в CI запускается с `VELAFALL_TEST_SERIAL=1` (последовательно).
Клиент использует пул `vmThreads`: jsdom создаётся один раз на воркер, изоляция файлов сохраняется.

Сервис-воркер проверяется в песочнице `vm` с поддельными кешем и сетью (`client/src/sw.test.ts`): главное — что `/api`, `/sub`, `/ws` и запросы с токеном не
кешируются; манифест, иконки и мета-теги — `pwa.test.ts`; заголовки кеширования статики — `server/test/static-cache.test.ts` (настоящая раздача через `express.static`).

Клиент (`cd client && npm test`, vitest + Testing Library + jsdom) проверяет то, что можно проверить без браузера: модель карты (`topology/model.test.ts`:
граф, здоровье линий, зазоры между значками), каркас окон и тосты (`components/ui/ui.test.tsx`: Esc, Tab, фокус), таблицу клиентов (сортировка, массовые
действия, подтверждения), раздел «Серверы» (выбор узла, инспекторы, слои), hash routing (`routing.test.ts` и `hooks/useHashRoute.test.tsx`: deep links,
история браузера, канонизация повреждённого адреса), хук живых обновлений (`live.test.ts`: авторизация, переподключение, 4401).
`test/setup.ts` подменяет `ResizeObserver` и `matchMedia`, которых нет в jsdom. API подменяется `vi.mock('../api')`. Правило то же: тест на баг
должен падать на старом коде.

## Локальный запуск

Команды выполняются из корня панели. Оба `npm ci` должны запускать `postinstall` для [подготовки расширений](plugins.md#исходники-расширений-vpn). После смены закреплённого коммита повторите установку в обоих каталогах.

```bash
(cd server && npm ci && npx tsc --noEmit && npm run lint && npm test && npm run build)
(cd client && npm ci && npx tsc -b && npm run lint && npm test && npx vite build)
```

Серверный `tsc --noEmit` охватывает только `src`. Файлы `server/test` нужно запускать через Vitest. После установки зависимостей можно проверить только затронутые модули.

```bash
(cd server && npm test -- test/scheduler.test.ts test/extension-scheduler.test.ts test/shutdown.test.ts test/shutdown-runtime.test.ts)
(cd server && npm test -- test/uptime.test.ts test/server-metrics.test.ts test/metrics.test.ts)
(cd server && npm test -- test/plugins.test.ts test/plugin-instance.test.ts test/plugin-runtime-scheduler.test.ts test/plugin-sdk5.test.ts test/plugin-sdk-v6.test.ts)
(cd server && npm test -- test/agent-history.test.ts test/inventory-queries.test.ts test/bridges.test.ts test/bridge-policy.test.ts)
(cd client && npm test -- src/App.test.tsx src/api/client.test.ts src/hooks/useSessionActive.test.tsx src/hooks/usePanelData.test.tsx)
(cd client && npm test -- src/components/ServersView src/components/servers/serverList.test.ts src/components/UptimeView.test.tsx)
(cd client && npm test -- src/components/PluginsView.test.tsx src/components/PluginWorkspaceView.test.tsx)
```

Для сверки [стартового снимка](plugins.md#официальный-каталог) с конкретной копией репозитория плагинов задайте путь к её `catalog.json`. В этой копии должен быть и соответствующий бандл `plugins/sirena/server.mjs`. Если переменная не задана, тесты ищут соседний каталог `../dementia-plugins` относительно корня панели. При отсутствии этих файлов сверка снимка пропускается, а тесты Сирены используют файлы из `VELAFALL_TEST_PLUGINS`.

```bash
(cd server && OFFICIAL_CATALOG_FILE=/path/to/velafall-plugins/catalog.json npm test -- test/plugins.test.ts test/sirena-runtime.test.ts)
```

Один файл, фильтр по названию и необязательную проверку покрытия можно запустить в `server/`. Провайдер покрытия должен соответствовать установленной версии Vitest.

```bash
npm test -- test/provision-service.test.ts
npm test -- -t "лимит клиентов"
vitest_version=$(node -p "require('./node_modules/vitest/package.json').version")
npm install --no-save "@vitest/coverage-v8@$vitest_version"
npm test -- --coverage --coverage.provider=v8 --coverage.include='src/**'
```

## Что где проверяется

### Клиент (`client/src`)

| Файл | Что покрывает |
|---|---|
| `App.test.tsx`, `api/client.test.ts`, `hooks/useSessionActive.test.tsx` | Ссылки и роли, выход во время записи, повторный вход тем же и другим пользователем, поздний ответ 401, сохранение формы при обновлении профиля |
| `hooks/usePanelData.test.tsx` | Слияние сигналов во время чтения, приоритет полного опроса, частичный отказ, повтор и изоляция очередей разных сессий |
| `components/ServersView.test.tsx`, `components/ServersView.bulk.test.tsx`, `components/servers/serverList.test.ts` | Реестр и фильтры, повтор неудачных операций, прокрутка при переходе между списком и карточкой на телефоне |
| `components/PluginsView.test.tsx`, `components/PluginWorkspaceView.test.tsx` | Подтверждение прав, задержка ответа с историей версий, состояние модуля при обновлении, отказ чтения Docker на отдельной ноде и повтор |
| `components/UptimeView.test.tsx` | Порядок ответов GET и записи, добавление без дублей, сохранение настроек до первой загрузки, удаление во время проверки, возобновление опроса и снятие таймера |

При проверке в браузере используйте временную панель с тестовыми данными. На широком и узком экранах пройдите из сводки в серверы, каталог и мониторинг, откройте прямую ссылку и вернитесь кнопкой браузера. На телефоне прокрутите длинный список и откройте карточку. Проверьте начало карточки, восстановление позиции при возврате и отсутствие прокрутки при фоновом GET. В сети браузера проверьте, что при открытии каталога нет повторного чтения уже полученного `/api/plugins` и что опрос закрытого раздела прекращается.

### Сервер (`server/test`)

| Файл | Что покрывает |
|---|---|
| `awg*.test.ts`, `net.test.ts`, `amnezia-key.test.ts`, `names.test.ts` | Чистые функции: параметры AWG и их проверка, подсети и IP, ключи AmneziaVPN, имена пиров, адрес редиректа |
| `auth.test.ts`, `admin-auth-settings.test.ts`, `login-lockout.test.ts`, `auth-login-limits.test.ts` | Вход, сессии, смена пароля, блокировки, настройки панели и подписки |
| `admin-servers.test.ts` | Админ-API серверов и клиентов: валидация, отсутствие секретов, удаление, конфиги/QR, импорт ключей Amnezia |
| `rustdesk.test.ts` | Универсальные хуки runtime-плагина на примере контракта RustDesk: резервированные порты, бейджи ноды, блокировка удаления плагина и teardown ноды |
| `scheduler.test.ts`, `extension-scheduler.test.ts` | Отсчёт от запуска и от завершения, пауза и возобновление, ошибки, параллелизм опроса нод и независимая проверка лимитов |
| `shutdown.test.ts`, `shutdown-runtime.test.ts` | Отказ новым запросам keep-alive, ожидание старта, чтений, очередей и выгрузки плагинов, повторный сигнал и общий срок остановки |
| `plugins.test.ts`, `plugin-sdk5.test.ts`, `plugin-sdk-v6.test.ts` | Стартовый каталог, установка и удаление, проверка манифеста, разрешения и работа SDK |
| `plugin-instance.test.ts`, `plugin-runtime-scheduler.test.ts` | Ошибка закрытия хранилища, запрет наложения запусков одного интервала, ожидание текущей задачи при выгрузке |
| `inventory-queries.test.ts`, `agent-history.test.ts` | Число запросов к БД при чтении реестра, закреплённых манифестов и истории команд агентов |
| `uptime.test.ts` | Проверки HTTP, TCP и DNS, история, изменение цели в ходе проверки и публичная статус-страница |
| `server-metrics.test.ts`, `metrics.test.ts` | Разбор данных SSH, агрегаты и прореживание истории, прогноз и экспорт Prometheus |
| `bridge-policy.test.ts` | Назначение портов, откат привязок и границы расчёта потребности в мосте |
| `helpers/vless-runtime.ts` | Docker-e2e загружает настоящий `server.mjs` официального `vless-reality`; unit-тесты ядра используют `PluginRuntime.registerTestProtocolProvider` |
| `provision-service.test.ts` | `ProvisionService` с подменой SSH: синхронизация, применение, установка, опрос, TOFU, разбор вывода сканирования, подключение установленного AWG |
| `federation-owner.test.ts`, `api-federation.test.ts`, `federation.test.ts` | Сторона владельца нод: изоляция партнёров, лимиты, приостановка, журнал, ограничения частоты |
| `admin-remote-security.test.ts` | Подключение панелей партнёров (сторона получателя), раздел «Безопасность» |
| `issues-regression.test.ts`, `hardening.test.ts` | Регрессии по Issues/Advisories и результатам аудитов (инъекции из данных партнёра, ошибки HTTP, CSP) |
| `subscription*.test.ts` | Публичная ссылка подписки, заголовки (только ASCII), приостановка по сроку и трафику |
| `ssl-service.test.ts`, `fail2ban-service.test.ts` | Сертификаты (самоподписанные, загруженные, продление, Cloudflare) и fail2ban (подставная утилита, только POSIX) |
| `migrations.test.ts` | Обновление БД со старых версий схемы (`initDatabase(targetVersion)`) |
| `server-process.test.ts` | Настоящий процесс панели: HTTP и HTTPS на одном порту, WebSocket, редирект, устойчивость к мусору |
| `static-cache.test.ts` | Кеширование статики интерфейса: `/assets` — immutable, `sw.js`/`index.html`/манифест — no-cache, тип манифеста |
| `live.test.ts` | Живые обновления: `{type:'changed'}` после успешной записи, не после чтения и ошибки, слияние частых записей, закрытие сокета с сессией (4401) |
| `reset-admin-cli.test.ts` | CLI сброса пароля администратора |
| `migration.test.ts`, `migration-restore.test.ts` | Перенос панели: формат и защита архива, код, состояния прежней панели (423/410, перенаправление подписок), полный круг «экспорт → CLI в чистый каталог», откат при ошибке, выбор сертификата |
| `migration-process.test.ts` | Перенос на настоящем процессе панели (`index.ts`): блокировка записей (423), забор архива по HTTP и по HTTPS с самоподписанным сертификатом, подсказка при HTTP на панели с HTTPS, заморозка и перенаправление подписок |
| `migration-fidelity.test.ts` | Перенос ничего не теряет: каждая таблица БД до и после совпадает построчно, индексы, большая БД (600 клиентов), архив со старой схемой (v7) обновляется при импорте |
| `probes.test.ts` | Проверка из стран с подменой check-host.net и журнала заглушки: разбор ответов и журнала, установка заглушки, подтверждение по журналу (подмена ответа, UDP против TCP, чужой адрес узла), запасной TCP, ноды партнёров, подписка (название, описание, три формата), устаревание, ошибки провайдера |
| `real-docker-nodes.test.ts`, `real-docker-lifecycle.test.ts` | Реальные ноды в Docker: установка, переустановка, 1.x → 3.x, применение, смена порта, TOFU, удаление |
| `real-docker-vless.test.ts` | Нода VLESS на ноде 1: установка Xray, подключение настоящим клиентом Xray (TCP и XHTTP) с выходом в интернет, блокировка частных сетей по IP и по имени (`localhost` → SSH узла), учёт трафика, отказ непринятого конфига без замены, вход через CDN (TLS на 8443 с сертификатом из БД), удаление без чужого `dementia-xray` |
| `real-docker-amnezia.test.ts` | Сервер с контейнером «как у приложения AmneziaVPN»: отказ установки поверх, подключение без перезапуска, синхронизация, применение, замена |
| `real-federation-e2e.test.ts` | Две панели-процесса и реальная нода: получатель → владелец → Docker |
| `bridges.test.ts` | Мосты: правила пересылки, API (установка, привязка, откат, удаление), фоновое применение, решение «нужен мост» (проверки, сигнал от клиентов, гистерезис), подмена адреса в подписке, сквозная проверка, страна пользователя |
| `extra-ports.test.ts` | Запасные порты: правила, проверка списка, откат при сбое, выдача в подписке только применённых, повторное применение после перезапуска контейнера, фоновая сверка |
| `real-docker-extra-ports.test.ts` | Запасные порты на ноде 1: UDP-пакеты с ноды 2 на запасной порт доходят до AmneziaWG в контейнере (счётчик датаграмм), перезапуск контейнера, пропавшие правила, очистка |
| `real-docker-bridge.test.ts` | Заглушка на ноде 1 (TCP, UDP, журнал, сохранение порта) и мост на ноде 2: установка без Docker и systemd, пересылка TCP до заглушки ноды, отсутствие дублей переходов, очистка |
| `panel-update.test.ts` | Обновление панели из интерфейса: API `/api/version/update`, проверка версии, разбор состояния и журнала (запуск `systemd-run` подменён) |
| `update-panel-script.test.ts` | `update-panel.sh` на настоящем git с тегами: обновление, откат с восстановлением БД, сбои. На Windows нужен `TEST_BASH=<bash.exe Git for Windows>`, иначе пропускается |
| `test/install/run.sh` (не vitest) | `install.sh` целиком в чистом Ubuntu 24.04: случайные логин/пароль и вывод данных подключения, обновление (в т.ч. из git: при ошибке `git pull` служба не останавливается; сохранение переменных `.env`), занятый порт, CLI сброса пароля (`in-container.sh`); затем **перенос панели между двумя контейнерами** одной сети (`migration-old.sh` + `migration-new.sh`): интерактивный перенос из файла в псевдотерминале (`pty-drive.py`: вопросы, скрытый ввод кода, сертификат на IP), неверный код, отказ заменить данные, перенос по сети с заменой, прежние логин и пароль, ключ шифрования, заморозка прежней панели и перенаправление подписок, обновление панели при включённом HTTPS; затем **обновление работающей панели предыдущего релиза** (`upgrade.sh`: тег `v0.1.0`, данные, сессия, HTTPS, свой `.env`, схема БД — построчное сравнение до/после, `dump-db.mjs` и `compare-dumps.mjs`; нужны теги git) (≈ 20 минут, нужны Docker и интернет; `SKIP_MIGRATION=1` — только установка, `SKIP_INSTALL=1` — без неё, `SKIP_UPGRADE=1` — без обновления) |

## Хелперы (`test/helpers`)

| Хелпер | Для чего |
|---|---|
| `api.ts` → `createAdminApi(env, username)` | Клиент админ-API тестового приложения (`test-app.ts`): `api(path, method, body)` → `{status, body}` |
| `db.ts` → `insertServer/insertClient/insertSubscriber` | Прямые вставки в БД с валидными ключами и параметрами |
| `ssh-stub.ts` → `stubSsh(responder)` | Подмена `SshService.executeCommand`: записывает команды и stdin (`calls`), ответ задаёт `responder` |
| `remote-panel.ts` → `newRemote`, `createRemotePanel` | Имитация панели владельца нод (подмена `fetch`); поля `failWith`, `latencyMs`, `assignedIp`, `nodeParams` управляют ответами |
| `panel-process.ts` → `startPanel`, `eventually` | Реальный процесс панели с собственной БД и портом, запросы по HTTP/TLS, ожидание фоновых операций |
| `check-host.ts` → `provider`, `installProviderStub`, `stubNodeResponder` | Подмена check-host.net (узлы, ответы http/tcp/udp, недошедшие запросы) и SSH-ответов заглушки: в журнал ноды попадают обращения узлов из `provider.reach` |
| `migration-cli.ts` → `runCli`, `newDataDir`, `readDb` | CLI переноса (`src/cli/migration.ts`) отдельным процессом на собственном каталоге данных; строки `@@ключ=значение` разбираются в `values` |

`test-app.ts` вызывает ту же фабрику `createPanelApp` из `src/app.ts`, что и `src/index.ts`. В тесте без SPA проверка активного HTTPS возвращает `false`. Транспорт HTTP и HTTPS на одном порту и запуск всей службы проверяйте через `startPanel`. Для локального теста WSS с агентом используется общий `createWebSockets` из `src/websockets.ts`.

## Правила для новых тестов

1. **Проверяйте реальный код** — роуты, сервисы, БД. Нельзя копировать логику в тест и «доказывать» её (так были устроены
   первые `edge-cases.test.ts`, они заменены).
2. Тест на баг должен **падать на старом коде**: перед коммитом откатите исправление (`git stash push -- server/src/...`)
   и убедитесь.
3. Не обращайтесь к реальной сети и SSH: `stubSsh` для SSH, `stubRemotePanel` для панели партнёра, `vi.stubGlobal('fetch')`
   для Cloudflare. Подмену `fetch` нужно сопровождать `passthroughBaseUrl`, если тест сам ходит в тестовое приложение.
4. Ограничители (`FailureLimiter`, лимит партнёра) глобальны для файла: тесты, исчерпывающие лимит, ставьте последними
   или сбрасывайте счётчики (`loginIpLimiter.reset(ip)`).
5. Проверки утечек секретов — по именам полей в кавычках (`"ssh_password"`), а не подстроке: поле `has_ssh_password` легально.
6. Тесты процесса и Docker требуют таймаутов (`it(..., 120000)`), а ожидание фоновой синхронизации — `eventually`/`vi.waitFor`,
   не `sleep`.
7. Новая функция или правка поведения — тест и строка в нужном документе (`docs/`), а при новом правиле — пункт в
   `AGENTS.md`.
8. В сценариях с локальным HTTP-сервером запускайте длинные проверки shell асинхронно через `promisify(execFile)`, как в `bridges.test.ts` и `plugins.test.ts`. Синхронное ожидание блокирует обработку keep-alive. Подставляйте тестовые утилиты через временный `PATH`, проверяйте ожидаемый код выхода и отличайте его от ошибки запуска процесса.

## Реальные ноды в Docker

`real-docker-*.test.ts` и `real-federation-e2e.test.ts` ищут ноды по открытому SSH-порту (2222 — нода 1, 2223 — нода 2) и
пропускаются, если их нет. Нода — контейнер Docker-in-Docker с `sshd` (root / `rootpass123`, `--privileged`); Dockerfile и
скрипт — в `server/test/docker`:

Dockerfile удаляет унаследованный SSH-клиент DinD из локальной базы apk перед загрузкой пакетов.
Нода принимает SSH-соединения, поэтому ей достаточно `openssh-server` с его зависимостями.

```bash
server/test/docker/nodes.sh up       # собрать образ, запустить dementia-node-1 (SSH 2222) и dementia-node-2 (SSH 2223)
server/test/docker/nodes.sh status
server/test/docker/nodes.sh down
```

Тесты сами удаляют установленный на ноде контейнер `amnezia-awg`. Нода 1 используется `real-docker-nodes` и
`real-federation-e2e` (последовательно), нода 2 — `real-docker-lifecycle`. Образ AmneziaWG скачивается внутри ноды при первой
установке (нужен интернет).

## CI

Выбор Windows-проверок описан в [windows.md](windows.md). Команда `node --test .github/scripts/windows-scope.test.mjs` проверяет выбор на временном Git-репозитории. В быстром режиме CI пропускает загрузку кэшей, установку и запуск WinSW.

`bridges.test.ts` проверяет API каскада, ограничение локальных портов в конфиге, сокрытие секретов и откат при сбое.
`real-docker-bridge-cascade.test.ts` через SSH запускает Xray на обеих Docker-нодах, проверяет передачу UDP и TCP в обе стороны
на прежнем порту моста, очистку старой записи DNAT и удаление контейнеров при отключении.

Клиентские компонентные тесты запускаются `cd client && npm test` (Vitest, jsdom, Testing Library).

`.github/workflows/ci.yml`: `server` (типы, тесты без Docker, сборка), `client` (линт, тесты, сборка), `scripts` (shellcheck), `install` (`install.sh` в чистом
Ubuntu, `test/install/run.sh`) и `e2e` — поднимает тестовые ноды и запускает весь набор, включая Docker-тесты. Сбой любого задания блокирует CI.
Локально ту же проверку на Linux можно выполнить в контейнере:

```bash
docker run --rm -v "$PWD:/src:ro" node:24-alpine sh -c \
  'mkdir /work && cd /src && tar cf - --exclude=node_modules --exclude=.git --exclude=dist --exclude=data . | tar xf - -C /work \
   && cd /work/server && npm ci && npx vitest run'
```

## Обновления контейнеров AmneziaWG

`node-updates.test.ts`: настоящие сервис, БД и API с `stubSsh`; сохранение обычных, импортированных, отключённых и партнёрских клиентов,
ключей и подписок; очередь с syncconf, расписание UTC, запрет гостю, пауза переноса, ограничение повторов и безопасные ошибки.
`update-awg-script.test.ts`: настоящий bash-скрипт со stateful-подменой Docker CLI — скачивание до остановки,
замена по ID, ошибки pull/rename/stop/run, несовпадение пира, откат и отказ при несохранённых ручных изменениях.
`real-docker-node-updates.test.ts`: реальная нода 2, обновление с сохранением БД/конфига/пиров и откат при потере пира в новом контейнере.

Тесты, которые запускают shell-скрипты с Unix-окружением (PATH вида `/usr/bin:/bin`, `/bin/bash`), помечаются
`it.skipIf(!POSIX)` и суффиксом «[только Linux/macOS: нужен POSIX shell]» в названии (`bridges.test.ts`, #91): на Windows `sh`/`bash`
не находятся с таким PATH или ведут в WSL, и проверяемый код не доходит до своих веток. CI на Linux выполняет их все.

Набор backup-scheduling проверяет атомарность и взаимное исключение, backup-verify — пробный импорт с тестовым хранилищем, migration-drain — завершение операций перед снимком. sync-jobs проверяет частичную ошибку и восстановление статуса после перезапуска. month-usage проверяет учёт после сброса трафика. Клиентские тесты покрывают обработку 150 выбранных серверов, повтор ошибок, подписи форм, клавиатурный выбор и частичный сбой загрузки.

Контейнеры установочного теста Ubuntu 24.04 получают все пакеты, включая noble-security, с archive.ubuntu.com. После установки корневых сертификатов APT использует HTTPS. Для Python (драйвер псевдотерминала и зависимость NodeSource) подготовка повторяет обновление индексов и установку пакетов до четырёх раз. После этого ошибка прерывает тест. Установщик панели автоматически не перезапускается.

## Агент

Исходники, Go-тесты и Windows-проверки агента находятся в [velafall-agent](https://github.com/ghostoftheeleven/velafall-agent). В панели `server/test/agent-integration.test.ts` разделяет два сценария.

**Локальный протокол на Linux.** Для проверки регистрации, метрик и смены интервала через WSS нужны OpenSSL и исполняемый файл агента для архитектуры хоста. Тест использует временный каталог, сертификат и локальный HTTPS-сервер. Собственную сборку можно проверить из `server/`.

```bash
VELAFALL_TEST_AGENT_BINARY=/path/to/velafall-agent npm test -- test/agent-integration.test.ts -t 'реальный Go-агент'
```

`VELAFALL_TEST_AGENT_BINARY` действует только в этом сценарии. Локальная сборка получает приглашение без загрузки установщиков из релиза. Если переменная не задана, тест ищет файл через `agentFilePath` в тестовом каталоге данных и при его отсутствии пропускается. Явно заданный отсутствующий файл приводит к ошибке.

**Установка службы в CI.** Сценарий systemd выполняется только на одноразовой Ubuntu VM при `VELAFALL_TEST_RUNNER=github-hosted` и `TEST_AGENT_SYSTEMD=1`. Он получает проверенные файлы официального релиза через `ensureAgentAssets`, проверяет запуск от пользователя `velafall-agent`, переход к управлению с сохранением регистрации, локальное разрешение службы и выполнение заданий.

`agent-assets.test.ts`, `agent-conversion.test.ts`, `agent-jobs.test.ts` и `AgentManagementPanel.test.tsx` покрывают кэш релизов, перевод сервера на агент, очередь, канал WSS и интерфейс администратора.

Для теста systemd на одноразовой Ubuntu-машине CI читает публичное описание последнего выпуска Agent отдельным шагом `gh api`. В Vitest передаются только тег, имена файлов и SHA-256. Установщик и оба бинарных файла по-прежнему скачивает и проверяет штатный загрузчик. Это исключает зависимость от анонимного лимита запросов к API, токен задания не передаётся тестам. Отдельные тесты `agent-assets.test.ts` проверяют поиск версии, переходы и контрольные суммы.

## Независимость ядра и проверка изменений

Используйте `npm run build:core && npm run check:core` из корня. Это проверка обычной сборки без внешнего проекта. Для серверных и клиентских интеграционных тестов разместите рядом Plugins или укажите его путь в `VELAFALL_TEST_PLUGINS`. В CI проект закреплён отдельным checkout в `catalog-source`. Тестовые импорты обрабатывает `scripts/test-modules.mjs`. В производственный клиент и сервер этот адаптер не входит.

Тест `profile-migration.test.ts` сравнивает значения до и после схемы 59, включая сбой при переносе и повторную попытку. Тест `module-lifecycle.test.ts` запускает HTTP-службу без плагинов, проверяет установку через каталог, отклонение неверной контрольной суммы, обновление, откат, выгрузку и восстановление из одной базы. Тест `client/src/plugins/modules.test.tsx` подключает готовый клиентский модуль и проверяет смену владельцев и очистку интерфейса.

В задании server тест `official-inventory.test.ts` проверяет SHA-256 серверных и клиентских модулей относительно закреплённого каталога, затем загружает их вместе в изолированной БД. Для локального прогона задайте `OFFICIAL_CATALOG_FILE` с путём к catalog.json рядом с исходниками всех модулей.

Проверки контрактов и карты из корня — `npm run check:workers` и `npm run architecture` при расположении трёх репозиториев рядом. Регрессии покрывают выбор профиля, контроль запрошенной версии исполнителя, сохранение истории после привязки, запрет повтора группы, разделение экземпляров, время наблюдения, выбранный сервер и открытие формы Uptime.
