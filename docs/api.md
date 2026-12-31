# HTTP API панели

## Доступность маршрутов с 0.3.67

OpenAPI и метрики Prometheus получают описание подписчиков только при активном провайдере.

Служба предоставляет управление машинами, агентами и каталогом без установленных плагинов. Маршруты профилей, клиентов, подписчиков, подписок, мостов, партнёров, проб и образов ниже предоставляют установленные плагины. До их подключения и после выгрузки последнего владельца отдельные маршруты плагинов недоступны. У прежних установок совместимые обработчики восстанавливаются до открытия порта.

В ответе `GET /api/plugins` необязательный объект `module` содержит `id`, `version`, `digest` и `owners`. Интерфейс загружает проверенный JavaScript через `GET /plugin-modules/:digest`. Доступна только текущая контрольная сумма. Обычная точка входа плагина по-прежнему расположена в `/plugin-assets/:id/client.mjs`.

Запрос `POST /api/servers` без параметров профиля создаёт машину с `protocol: null`. Установка сервисного плагина через агента также оставляет её без профиля. Выбор установленного провайдера через `PUT /api/servers/:id` с одним полем `protocol` создаёт профиль отдельно. При отсутствии выбранного провайдера возвращается 409.

## Домен панели через Cloudflare

- `GET /api/security/cloudflare` → `{enabled, domain, origin_ip, port, url, token_saved, email, listener_ready, error, https_ports}`.
- `POST /api/security/cloudflare` — `{domain, token?, origin_ip?, email?, port?}`. Пустой токен использует сохранённый; IPv4 определяется автоматически,
  email обязателен при отсутствии подходящего сертификата и сохранённой почты; порт по умолчанию 443. Создаёт или проксирует только адрес панели,
  выпускает сертификат при необходимости, сохраняет публичный адрес. При ошибке — откат HTTPS/настроек и подтверждённых изменений DNS.
- `DELETE /api/security/cloudflare` — DNS only для сохранённой записи, без удаления DNS/сертификата/HTTPS-входа/публичного адреса.
- Все три маршрута закрыты гостю. Подробности и ограничения — [cloudflare.md](cloudflare.md).
- `GET /api/security/ssl` дополнительно возвращает `cfTokenSaved` и `email`. `verify-cf`, `cf-zones`, `issue-cf` допускают пустой/отсутствующий токен
  для использования ранее сохранённого. Сам токен не возвращается. Изменения TLS и настройка домена сериализованы.

Все `/api/*`, кроме отмеченных, требуют `Authorization: Bearer <токен сессии>`. Ошибки — JSON `{error}` с
HTTP-кодом. Тела — JSON.

## Публичные
| Метод | Путь | Описание |
|---|---|---|
| GET | `/sub/:token` | Подписка, см. [subscriptions.md](subscriptions.md) |
| GET | `/api/health` | `{status, uptime, https, timestamp}`; доступен по HTTP и при включённом HTTPS (его опрашивает `install.sh`) |
| GET | `/api/migration/archive` | Зашифрованный архив переноса для нового сервера; заголовок `X-Migration-Auth` (производная от кода переноса). 403/429 при неверном коде |
| POST | `/api/migration/finish` | `{newUrl?}` — новая панель запущена, эта замораживается; тот же заголовок |
| POST | `/api/auth/login` | `{username, password}` → `{token, user}`; 429 при переборе |
| GET | `/.well-known/acme-challenge/:token` | Let's Encrypt HTTP-01 |
| * | `/api/federation/v1/*` | Партнёрский API (токен партнёра), см. [partners.md](partners.md) |
| WS | `/ws` | Первое сообщение `{type:'auth', token}` → `auth_ok`. Затем: логи установки (`{type:'start_install', serverId}` → `log`… `install_finished`) и живые обновления — сервер присылает `{type:'changed'}` (без данных) после успешной записи через API и итога фоновых опросов; клиент в ответ перезапрашивает списки. Гость сокет не открывает (закрытие 4401); при недействительной сессии сокет закрывается кодом 4401 на очередной рассылке |

## Авторизация
`GET /api/auth/me`, `POST /api/auth/logout`, `POST /api/auth/change-password` (`{oldPassword, newPassword}` → новый `token`),
`POST /api/auth/change-username` (`{password, newUsername}` → `{token, user}`; логин — до 64 символов `A-Za-z0-9._@-`, 409 если занят;
остальные сессии завершаются). Неверные пароли при смене логина/пароля ограничены: 5 за 15 минут на администратора (429).

## Обзор `/api/overview`

`GET /api/overview` доступен сессии администратора. Возвращает текущий час Unix `hour`, начало учёта `since` (секунды Unix), до 720 почасовых дельт `traffic` (`hour,rx,tx`, байты), сводку `monitors`, до шести предстоящих платежей `payments` (сумма за месяц), даты и статусы `backups` и список `services` без конфигураций и журналов. Отсутствующий час не гарантирует, что опрос прошёл успешно.

## Серверы `/api/servers`
| Метод | Путь | Описание |
|---|---|---|
| GET | `/`, `/:id` | Серверы (без секретов; `has_ssh_password`, `has_ssh_key`, параметры AWG, `remote_panel_name`, `metrics`, `plugin_badges`…). Связность хоста: `monitor_status`, `monitor_fail_count`, `monitor_error`; готовый цветовой статус интерфейса — `indicator` (`ok`/`warn`/`bad`/`idle`/`installing`), см. [node-management.md](node-management.md#мониторинг-fetchserverstats-applydump) |
| GET | `/:id/metrics?range=1h\|6h\|24h\|7d\|30d\|1y` | История системных ресурсов ноды (ЦП, ОЗУ, диск, Swap, uptime): `{range, granularity, latest, points, summary, forecast}` (до 120 точек после прореживания). Детализация: `raw` для 1h/6h/24h, `5m` для 7d, `1h` для 30d, `6h` для 1y; для партнёрской ноды `latest` и `points` пусты |
| GET | `/metrics/compare?range=…&ids=1,2` | Сравнение ресурсов до 8 локальных нод: `{range, granularity, servers[{server_id, server_name, country, latest, summary, forecast, points}]}`. Без `ids` — до 6 первых локальных серверов; партнёрские ноды исключаются, гостю закрыто |
| POST | `/` | Создать: `name, host, ssh_port, ssh_user, ssh_password \| ssh_key, awg_port, subnet`. 409, если сервер с таким хостом и портом AmneziaWG уже есть (то же при смене хоста/порта в PUT) |
| POST | `/awg-signature` | `{preset: "quic" \| "dns" \| "stun", domain?}` → `{preset, i1}` — готовый сигнатурный пакет I1 ([awg-protocol.md](awg-protocol.md)); ничего не сохраняет |
| POST | `/import-amnezia` | `{keys}` — импорт по ключам AmneziaVPN, см. [amnezia-import.md](amnezia-import.md) |
| PUT | `/:id` | Изменить: имя/хост/SSH (`auth_type` + секрет), `reset_host_key`, порт, подсеть, параметры AWG. У установленного сервера смена порта/подсети/параметров ждёт применения на ноде; при неудаче — 502 `{success: false, error, server}`, порт и параметры возвращены к прежним (остальные правки сохранены). Смена только `i1`–`i5` ноду не перезапускает |
| PUT | `/:id/extra-ports` | `{ports: [443, 53]}` — запасные UDP-порты ноды AmneziaWG (до 4, [node-management.md](node-management.md#extra-ports)); на установленной ноде применяются сразу, при неудаче — 502 `{success: false, error, server}` и прежний список. В ответах серверов — `extra_ports`, `extra_ports_active`, `extra_ports_error` |
| PUT | `/:id/country` | Локальная метка для глобуса: `{country: "FI"}` или `{country: null}`. Возвращает сервер, поддерживает партнёрские ноды |
| DELETE | `/:id?teardown=1&force=1` | Удалить из панели (опционально с teardown VPN и сервисов runtime-плагинов на локальной ноде) |
| POST | `/:id/test-ssh` | Проверка SSH |
| POST | `/:id/reboot` | Отложенная перезагрузка ОС локальной ноды по SSH (`systemctl reboot` / `reboot` / `shutdown -r now`); для партнёрских нод — 400, во время установки — 409 |
| POST | `/:id/scan` | Найти и подключить установленный AmneziaWG |
| POST | `/:id/sync` | Синхронизировать пиры |
| POST | `/:id/apply` | Применить параметры (перезапуск) |
| POST | `/:id/randomize-params` | Новые параметры текущей версии + применение (при неудаче — 502, как у PUT, параметры прежние) |
| POST | `/:id/reality-candidates` | `{domain?}` → `{candidates: [{domain, latency_ms, suitable}]}` — подбор сайта маскировки Reality с VLESS-ноды по SSH (TLS 1.3, HTTP/2, публичный IP) |
| POST | `/:id/upgrade-protocol` | Переход на AWG 3.x + переустановка |

Для нод партнёра доступны GET, sync и изменение локальной метки через `PUT /:id/country`.

Поле `plugin_badges` в объектах серверов содержит короткие бейджи сервисов внешних runtime-плагинов. Их прикладные API
монтируются отдельно на `/api/p/<pluginId>` (например, RustDesk Server управляется внешним официальным плагином, а не маршрутами ядра).
Администратор получает сводку виджетов через `GET /api/plugins/widgets`. В ответе `widgets` каждый элемент содержит идентификаторы `plugin_id` и `id`, заголовок `title`, значение `value`, пояснение `detail` и статус `tone`. Сбой отдельного источника не должен мешать загрузке списка серверов.

Подробности — [plugins.md](plugins.md) и [node-management.md#rustdesk](node-management.md#rustdesk).

Для VLESS укажите `protocol: "vless"` при создании ноды. Порт `awg_port` используется по TCP (по умолчанию 443),
подсеть не требуется. `PUT /:id` принимает `reality_sni`, `reality_dest`, `reality_short_ids` (массив строк),
`xray_flow` и `xray_fingerprint`. Если применить параметры к работающей ноде не удалось, панель возвращает 502
и восстанавливает прежние значения. `randomize-params` обновляет параметры Reality с сохранением пары ключей.
Сканирование, импорт AmneziaVPN, обновление протокола AWG и выдача ноды партнёру для VLESS недоступны.

Транспорт VLESS — `xray_transport` (`tcp` | `xhttp`), `xhttp_path`, `xhttp_mode` (`auto`, `packet-up`, `stream-up`, `stream-one`) в том же
`PUT /:id`; `randomize-params` их транспорт и режим не меняет, путь генерирует заново.

Вход через CDN Cloudflare ([vless.md](vless.md#cdn)):

| Метод | Путь | Тело / ответ |
|---|---|---|
| POST | `/api/servers/:id/cdn` | `{domain, port?, address?, origin_ip?, token?, email?}` → сервер. `port` — 443, 2053, 2083, 2087, 2096, 8443 (не порт VLESS, по умолчанию 8443); `token`/`email` — если не сохранены. 400 — не VLESS/неверные данные, 409 — имя занято (панель, нода, мост, чужая DNS-запись), 502 — Cloudflare/ACME/переустановка не удались (всё откатывается) |
| DELETE | `/api/servers/:id/cdn` | → сервер (+ `warning`, если нода или DNS не обновились) |

В ответе сервера — `cdn_enabled`, `cdn_cert_ready`, `cdn_domain`, `cdn_port`, `cdn_address`, `cdn_expires_at`, `cdn_error`; `cdn_cert`/`cdn_key` не отдаются.

## Клиенты
| Метод | Путь | Описание |
|---|---|---|
| GET | `/api/servers/:serverId/clients` | Клиенты ноды (`external`, `partner_name`, `owner_blocked`, `pending`, `remote_state`) |
| POST | `/api/servers/:serverId/clients` | `{name?}` — создать (на ноде партнёра ждёт выдачи IP) |
| PUT | `/api/clients/:id` | `{name?, enabled?}`; для клиента партнёра `enabled` = блокировка владельцем |
| DELETE | `/api/clients/:id` | Удалить (клиента партнёра — 409) |
| GET | `/api/clients/:id/config` | `.conf` (409 для импортированных, партнёрских, ещё не созданных) |
| GET | `/api/clients/:id/qrcode` | `{qrcode, config, clientName}` |

## Пользователи подписок `/api/subscribers`
- `GET /api/subscribers/tariffs/trash` — доступные для восстановления шаблоны за 30 дней. `POST /api/subscribers/tariffs/trash/:id/restore` принимает необязательное `name`, возвращает новый шаблон (201). Занятое имя даёт 409 без потери записи, истёкший или восстановленный ID — 404. Только сессия администратора.
`GET /`, `POST /` (`name, server_ids, traffic_limit, expire_at, country`), `PUT /:id` (+ `enabled`), `DELETE /:id`,
`POST /:id/reset-token` (новый токен и ключи), `POST /:id/reset-traffic`.

## Версия
- `GET /api/version[?refresh=1]` — `{current, latest, latest_url, published_at, update_available, releases_url, checked_at, check_enabled, error}`: версия панели и последний релиз GitHub, см. [releases.md](releases.md).
- `GET /api/version/update` — `{available, reason, current, state, from, to, started_at, finished_at, message, log}`: можно ли обновить панель из интерфейса (иначе `reason`), состояние последнего обновления (`idle`/`running`/`success`/`failed`/`rolled_back`) и последние 300 строк журнала.
- `POST /api/version/update` `{version}` — обновить панель до последнего релиза (`version` должна совпасть с `latest`); 409 — недоступно, уже идёт или версия не последняя; 423/410 — во время переноса. См. [releases.md](releases.md#обновление-из-интерфейса).
- Серверы в `GET /api/servers` содержат версии ПО ноды: `node_awg_go`, `node_awg_tools`, `node_image`, `node_image_created`, `node_info_at`.

## Настройки
- `GET/PUT /api/settings` управляет `public_url`. Подключённый плагин сохраняет совместимость полей `client_dns` и `client_mtu` и добавляет в ответ `subscription_url`. Непереданные поля не перезаписываются. Проверяются все переданные значения до начала записи.
- `GET/PUT /api/subscription-settings` — оформление подписки, `servers[{id, sub_name, sub_order}]` и `direct` («напрямую, мимо VPN»); `POST /api/subscription-settings/direct/refresh` — обновить сети стран. Подробно — [direct-routing.md](direct-routing.md).
- В `settings` поля `remind_days` (0–365) и `remind_usage` (0–100) задают пороги напоминаний подписчику. Допускаются целые числа, 0 выключает порог.

Для клиента VLESS маршрут `config` отдаёт ссылку `vless://` в файле `.txt`, а `qrcode` кодирует ту же ссылку.
UUID не входит в списки и обычные ответы API. При сбросе ссылки подписчика его VLESS UUID перевыпускаются.

## Партнёры
- Владелец `/api/partners`: `GET /`, `POST /` (`name, node_ids, max_clients, traffic_limit, expire_at` →
  `{partner, token, connect_string}`), `PUT /:id` (+ `enabled`), `POST /:id/regenerate-token`, `DELETE /:id`,
  `GET /:id/clients`, `GET /:id/audit`.
- Получатель `/api/remote-panels`: `GET /`, `POST /` (`connect_string, name?`), `POST /:id/sync`, `PATCH /:id`
  (`name`), `DELETE /:id`.

## Перенос панели `/api/migration`
Администратор: `GET /status` (`{state, expiresAt, exportedAt, migratedAt, newUrl}`), `POST /prepare` (`{password}` → `{code, expiresAt}`, код показывается один раз),
`GET /download` (архив файлом), `POST /cancel`. Публичные (по коду) — `archive` и `finish` выше. В состоянии `exporting` все записи `/api/*` дают 423, у
перенесённой панели — 410, см. [migration.md](migration.md).

## Проверка доступности нод `/api/probes`
`GET /`, `GET /countries`, `PUT /` (`settings`, `servers[{id, probe_port}]`), `POST /run`, см. [probes.md](probes.md). `GET /api/servers` содержит `probes` и `stub_port`.

## Мосты `/api/bridges`
`GET /`, `POST /` (добавить и установить), `PUT /:id`, `PUT /:id/links` (`links[{server_id, mode}]`), `POST /:id/install`, `POST /:id/apply`,
`POST /:id/test-ssh`, `DELETE /:id` (`?teardown=1&force=1`), см. [bridges.md](bridges.md). SSH-секреты мостов в ответах не отдаются.

`PUT /:id/links/:serverId/cascade` принимает `{port: number | 'auto' | null, sni?: string}` (`sni` — сайт маскировки Reality для нового каскада, по умолчанию выбирает панель) и включает каскад XHTTP на указанном TCP-порту ноды (или на свободном, который подберёт нода при `"auto"`, с открытием в ufw/firewalld/iptables)
или возвращает DNAT. Ответ содержит обновлённый мост с `cascade_port` в привязке. Секреты каскада остаются на сервере.

## События, уведомления и резервные копии
- `GET /api/events?level=warning` учитывает предупреждения плагинов с прежним обозначением `warn`. В ответе они имеют уровень `warning`, включая запросы без фильтра.
- `GET /api/events`, `GET/PUT /api/telegram`, `POST /api/telegram/test`, `POST /api/telegram/detect-chat`.
- `GET /api/providers` — `{items, settings, telegram_ready}`: панель, ноды и мосты с данными кабинета (без пароля, только `password_saved`) и ближайшим платежом (`next_due`, `days_left`). `PUT /api/providers/:type/:id` (`type` = `panel|node|bridge`, у панели id `0`) — `url`, `login`, `password` (не передан — не менять, пустой — стереть), `amount` (стоимость месяца), `currency`, `pay_day`, `pay_month`; пустая форма удаляет запись. `GET /api/providers/:type/:id/password` — пароль по запросу администратора. `PUT /api/providers/settings` — `{remind_enabled, remind_days, remind_hour}`. Гостю недоступно. См. [providers.md](providers.md).
- `GET /api/providers/analytics` — финансовая аналитика `{budgets, currency_summary, calendar, monthly_trend, price_history}`: суммы и бюджеты строго по валютам, календарь списаний на 90 дней (`charge_amount` у годовой оплаты равен 12 месячным суммам), тренд за 12 месяцев и последние 100 изменений цены без логинов/паролей.
- `PUT /api/providers/budgets` — `{RUB, USD, EUR}`; пустая строка или `null` снимает лимит, иначе число/числовая строка в диапазоне `(0; 100000000]` с округлением до двух знаков. Ответ: `{budgets, analytics}`.
- `GET /api/providers/export.csv` — CSV `providers-costs.csv` в UTF-8 с BOM. В поле «Кабинет» только hostname ссылки; логины, пароли, userinfo и query-параметры не выгружаются. Маршруты аналитики и экспорта также закрыты гостю.
- `GET/PUT /api/backups/settings`, `POST /api/backups/test`, `/api/backups/run`, `/api/backups/verify`, `GET /api/backups`, `GET /api/backups/:id/download`, `DELETE /api/backups/:id`, `POST /api/backups/recovery-key`. ID файла непрозрачен и действителен до смены основного назначения или перезапуска. Устаревший ID при скачивании и удалении возвращает 409. Список включает свои архивы и старые без идентификатора (`legacy: true`, только скачивание, удаление возвращает 404). Проверка выбирает последнюю свою копию. `success: true` вместе с `error` при создании означает успешную загрузку с предупреждением о ротации или загрузке зеркала.
- Основное назначение `provider` и необязательное `mirror_provider` различны, допустимы `local`, `google`, `yandex`, `webdav`, `s3`. Без явного выбора зеркала сохраняется прежняя пара облаков. Для локальных копий история находится в `checks.local`. Путь к каталогу через API не задаётся.
- В настройках копирования `mirror_retention` (целое 0–100, 0 отключает ротацию зеркала) и `mirror_verify` (boolean, по умолчанию false) необязательны. При активной операции запись настроек возвращает 409. Поля проверки верхнего уровня относятся к основному облаку, `mirror_status` содержит те же поля для второго. `POST /api/backups/verify` без тела проверяет основное облако, с `{"mirror":true}` проверяет зеркало (400 при выключенном дублировании).
- Ответы `GET` и `PUT /api/backups/settings` содержат `settings.checks` по ключу провайдера (только чтение). Каждая запись содержит `at` (ISO UTC), `duration_ms`, `file` (имя архива или null) и `result` (`success` или этап сбоя `list`, `download`, `integrity`, `restore`). До 20 записей на облако в порядке от новых к старым.

## Учётная запись и 2FA
`POST /api/auth/login` дополнительно принимает `totp` или `recovery_code`. Настройка: `POST /api/auth/totp/setup`, `/totp/enable`, `/totp/disable`, `/totp/recovery/rotate`. Сессии: `GET /api/auth/sessions` (поле `role`), `DELETE /api/auth/sessions/:id`.

### Гостевой доступ
`GET /api/auth/guest` → `{enabled, username, has_password}`; `PUT /api/auth/guest` `{enabled, username, password?, current_password}` — включить/отключить гостя,
задать логин и пароль (пароль администратора обязателен, 409 если логин занят администратором); завершает гостевые сессии. Гость входит через
`POST /api/auth/login` (в ответе `user.role = "guest"`) и может только читать адреса из белого списка (см. [security.md](security.md)); остальные запросы — 403 `{guest: true}`.

## Безопасность `/api/security`
`GET /ssl`, `POST /ssl/verify-cf`, `/ssl/cf-zones`, `/ssl/issue-cf`, `/ssl/issue-http`, `/ssl/issue-ip`,
`/ssl/custom`, `/ssl/toggle`; `GET /fail2ban`, `POST /fail2ban/ban`, `/fail2ban/unban`, `/fail2ban/setup`.

## Обновления контейнеров AmneziaWG (только администратор)

- `GET /api/node-updates` → `{settings: {auto_update, hour_utc}, running, active_server, nodes}`. В `nodes` — имя, ID ноды и состояние из `node_updates`, без SSH-вывода и секретов.
- `PUT /api/node-updates` — `{auto_update: boolean, hour_utc: 0..23}`. По умолчанию автообновление выключено.
- `POST /api/node-updates/check` — проверить образы всех подходящих нод; опционально `{server_ids: [id, …]}`.
- `POST /api/node-updates/update` — обновить все подходящие ноды с доступным образом; опционально `{server_ids: [id, …]}` для явной повторной попытки.
- POST возвращает `202 {started: true}`; пакет выполняется по одной ноде, прогресс читается GET. Пересечение пакетов — 409. Итоги отдельной ноды — `result`/`error` и журнал событий.
- `GET /api/servers` и `/api/servers/:id` включают `node_update` с результатом проверки/обновления (null, если проверки не было или это партнёрская нода).

## API-ключи
`GET /api/api-keys`, `POST /api/api-keys`, `DELETE /api/api-keys/:id` доступны администратору. Ключ показывается только при создании и передаётся как `Bearer dpk_…`. Области: `subscribers:read` (чтение подписчиков без поля `token`), `subscribers:token` (чтение с `token`), `subscribers:write` (включая реальный `POST /api/subscribers/:id/reset-token`), `servers:read`, `uptime:read` (включая реальный `GET /api/uptime/:id/checks`), `metrics:read` (`GET /api/metrics`).

## Метрики `/api/metrics`
`GET /api/metrics` доступен сессии администратора или API-ключу с областью `metrics:read`. Отвечает текстом Prometheus (`text/plain; version=0.0.4`) без кеширования: `velafall_up`, `velafall_panel_info{version}`, `velafall_uptime_seconds`, `velafall_db_bytes{file="main"|"wal"}`, `velafall_servers{status}`, `velafall_subscribers{state}`, `velafall_uptime_monitors{status}`, `velafall_uptime_incidents_open`, `velafall_agent_jobs{state}`, `velafall_plugins_installed`, `velafall_backup_last_success_timestamp_seconds`. Только агрегаты: адреса, имена серверов, конфигурации и секреты не передаются. Гость и оператор получают 403.

## Мониторинг (Uptime)
- `GET /api/uptime` — список мониторов с аптаймом за 24ч/7д/30д, последними проверками и настройками статус-страницы (администратор и оператор, гостю закрыто по умолчанию).
- `POST /api/uptime` — создать проверку (`http` / `tcp` / `dns`; URL с userinfo отклоняется; исходящие проверки фильтруют приватные/loopback/metadata адреса).
- `PUT /api/uptime/:id`, `DELETE /api/uptime/:id` — изменить или удалить монитор.
- `POST /api/uptime/:id/check` — выполнить немедленную проверку монитора.
- `GET /api/uptime/:id/checks` — история для текущей цели. При изменении типа, адреса, порта, таймаута, ожидаемого статуса или ключевого слова статистика и история начинаются заново. Пауза отменяет результат незавершённого опроса даже после быстрого возобновления. Вручную можно проверить отключённый монитор.
- `PUT /api/uptime/:id/maintenance` — одно окно на монитор. Поле `minutes` от 1 до 10080, необязательное `start` в ISO 8601 в пределах года. Без него работы начинаются сразу. `DELETE` отменяет окно. Оба запроса возвращают монитор.
- `GET /api/uptime/incidents?offset=0&open=1` — 20 записей и общее число, без open выводит также закрытые. `GET /api/uptime/incidents/:id` — массив точек `{at,kind,state}`. Чтение доступно администратору и оператору.
- `PUT /api/uptime/settings` — включить/выключить и озаглавить публичную статус-страницу.
- `GET /api/uptime/public` — публичная JSON статус-страница без авторизации (отключена по умолчанию → 404; включает `groups`, 30-дневную `daily_history`, `announcements` и `maintenances`; не раскрывает `target`, IP, `keyword` и `last_error`).
- `GET /status` — адаптивная публичная HTML статус-страница без внешних ресурсов (отключена по умолчанию → 404). Кнопка «Копировать URL» копирует адрес этой страницы. JSON и RSS доступны по отдельным ссылкам.
- `GET /api/uptime/public.rss` — публичная RSS 2.0 лента статуса, объявлений и плановых работ (отключена по умолчанию → 404).
- `GET/POST /api/uptime/announcements`, `PATCH/DELETE /api/uptime/announcements/:id` — управление публичными объявлениями и плановыми работами (только администратор).

## Операции администратора
- `GET /api/overview/operations` доступен только сессии администратора. Возвращает до 30 операций с копиями и последнее обновление панели. Поля `kind`, `state`, `started_at`, `finished_at`, при наличии `phase` или версия `to`. Состояние `review` обозначает прерывание. Журналы и сообщения провайдеров не передаются.

- POST /api/servers/operations с JSON `{"server_ids":[1,2]}` создаёт фоновое задание синхронизации (202, id). От 1 до 1000 ID, дубли исключаются. Одно активное задание, при конфликте 409. Запросы идут через ProvisionService.requestSync.
- GET /api/servers/operations — 30 последних заданий с инициатором, датами и результатами нод (queued, running, done, failed, cancelled). Журнал сохраняется при закрытии вкладки. Незавершённые операции при перезапуске помечаются ошибкой без повторной отправки.
- `POST /api/servers/operations/:id/cancel` снимает только ожидающие ноды, возвращает `{cancelled}` или 409, если очередь пуста.
- `GET /api/uptime/revisions` показывает последние 100 изменений активных проверок, `?trash=1` — удалённые проверки. `POST /api/uptime/revisions/:id/restore` восстанавливает настройки; удалённая проверка создаётся с новым ID и выключенной. Срок хранения 30 дней. Эти операции доступны только сессии администратора.
- GET /api/plugins/compatibility?target=v0.3.8 — требования установленных версий. meets_minimum равно null при ошибке чтения манифеста.
- GET /api/subscribers/:id — карточка подписчика; при чтении API-ключом поле `token` возвращается только при `subscribers:write` или `subscribers:token`.
- GET /api/subscribers/:id/diagnostics — причины ограничений, остаток и диагностика назначенных нод. Гостям недоступен.
- GET/POST `/api/subscribers/tariffs`, PUT/DELETE `/api/subscribers/tariffs/:tariffId` — управление редактируемыми тарифными шаблонами.
- POST `/api/subscribers/bulk-extend` — массовое продление или применение тарифа к выбранным пользователям.
- GET `/api/subscribers/export.csv` — CSV-экспорт пользователей без токенов, приватных ключей и UUID (гостю закрыт).
- GET `/api/subscribers/:id/history`, POST `/api/subscribers/:id/archive`, POST `/api/subscribers/:id/unarchive` — история изменений лимитов и архивирование.
- GET `/api/plugins/:id/health`, GET `/api/plugins/:id/history`, POST `/api/plugins/:id/rollback` — здоровье, история версий и откат плагина (SDK v6).
- GET `/api/settings/openapi.json` — спецификация OpenAPI 3.1.0 (`X-API-Version: 1`).
- GET `/api/settings/diagnostics` — диагностический отчёт панели без секретов (только администратор).
- GET `/api/settings/db/stats`, POST `/api/settings/db/maintenance` — статистика размера SQLite/WAL и безопасная оптимизация БД (`wal_checkpoint(TRUNCATE)` + `PRAGMA optimize`, только администратор, 423 при переносе).

### История настроек

Для сессии администратора доступны `GET /api/settings/history/:scope` (список без значений), `GET /api/settings/history/:scope/:id` (состояние перед изменением) и `PUT /api/settings/history/:scope/:id/comment` с полем `comment` до 300 символов. Разделы — `panel`, `appearance`, `budgets`. Просмотр не меняет настройки. Для применения используется обычное сохранение соответствующего раздела с валидацией.

## Машины мониторинга

Только сеанс администратора. Гости, операторы и API-ключи доступа не имеют.

- `GET /api/hosts` возвращает массив машин. Удалённая машина включает `serverIds`, `intervalSeconds`, `desiredRevision` и `appliedRevision`. ID 0 зарезервирован для локальной машины.
- `POST /api/hosts/invitations` по HTTPS принимает `{name,panelUrl,platform?,plugins?}` (флаг plugins по умолчанию включён в интерфейсе, при отсутствии поля в API доступен только мониторинг) и возвращает 201 с `{command,token,expiresAt}`. Токен показывается один раз.
- `PATCH /api/hosts/:id` принимает `{intervalSeconds}` со значением 10, 20 или 60.
- `PUT` и `DELETE /api/hosts/:id/servers/:serverId` привязывают и отвязывают SSH-запись. Чужая привязка или партнёрская запись возвращают 409.
- `DELETE /api/hosts/:id` отзывает доступ.

Отдельный [протокол агента](https://github.com/ghostoftheeleven/velafall-agent#протокол) использует HTTPS и исходящий с ноды WSS на `/api/agent/ws`. Публичные файлы загружаются панелью из релизов `ghostoftheeleven/velafall-agent` (с проверкой SHA-256) в `data/agent/<version>/` и доступны по `GET /api/agent/install.sh` и `GET /api/agent/binaries/linux-{amd64,arm64}`. Для Windows используются `GET /api/agent/install.ps1` и `GET /api/agent/binaries/windows-{amd64,arm64}.exe`. При создании приглашения поле `platform` выбирает систему (`linux` по умолчанию или `windows`). Windows отправляет `platform: "windows"` и `load1: null` по HTTPS без WSS. Регистрация и отправка замеров ограничены по IP. На время экспорта записи блокируются.

Администратору по HTTPS доступны также следующие операции для зарегистрированной машины с ненулевым ID.

- `GET /api/hosts/:id/management` возвращает `{connected,helper,services,jobs}`. Поле `connected` показывает наличие WSS, `helper` отражает последний сообщённый режим управления. Список включает до 100 последних заданий.
- `POST /api/hosts/:id/helper` принимает `{panelUrl,platform?}` и возвращает `{command}` для обновления агента с сохранением регистрации.
- `POST /api/hosts/:id/jobs` принимает `{serverId,pluginId,container,action}` и возвращает 202 с записью задания. Первые три значения возьмите из одной записи `services`. Поле `container` содержит имя контейнера или службы systemd. Значение `serverId: 0` обозначает локальное разрешение без сопоставленной SSH-записи. Допустимые действия — `status`, `start`, `stop`, `restart`. Неизвестное действие даёт 400, недоступная служба, выключенное управление или дубликат дают 409, переполнение очереди — 429. Принятое задание может завершиться ошибкой, например при отсутствии локального разрешения. Проверяйте [статус](database.md#схема-51-очередь-агента) по ID через `management`.

### Исполнители плагинов

Сеанс администратора и HTTPS обязательны. `GET /api/hosts/:id/management` возвращает также массив `workers` с доступными исполнителями и назначенными серверами. `PUT /api/hosts/:id/servers/:serverId/worker` принимает `{pluginId, enabled}`. Для создания ноды без SSH передайте в `POST /api/servers` поля `agent_host_id`, `agent_plugin_id`, `protocol`, `name` и `host`. Существующие запросы установки и синхронизации автоматически используют выбранный транспорт.

Флаг `autoPlugins` в ответе management и кадре авторизации означает автоматическую проверку и загрузку исполнителей. Первый кадр WSS может содержать `pluginTasks` со списком разрешённых плагинов. Администратор не может отправить произвольный payload через HTTP. Для VPN доступны `inspect/install/sync/apply/poll`, для сервисов — `inspect/install/apply/update/remove`. Для проверки и обновления образа AmneziaWG служит `update`. Поле `workerSha256` передаётся в автоматическом режиме, а также для агентов версии `>= 1.3.0` в ручном режиме (включая операции `update` и запасные порты). Привязка создаётся отдельно для каждого плагина. Кадр `pluginTask` содержит id, pluginId, operation, payload, expiresAt. Ответ `pluginResult` содержит id, code, stdout, stderr. Максимальный размер кадра 8 МиБ. Не журналируйте содержимое кадров.

### Перевод SSH-сервера на агент

`POST /api/hosts/convert/:serverId` принимает `{panelUrl, automatic?}` и возвращает 202 при запуске. Поле `automatic` — необязательный булев флаг: `true` переводит агента в автоматический режим управления плагинами (установщик с `--plugins`), по умолчанию или при `false` сохраняется ручной режим с отдельными разрешениями служб. Небулево значение даёт 400. `GET` по этому же пути возвращает `{state,message}` со статусом `idle`, `running`, `succeeded` или `failed`. Требуются HTTPS и сеанс администратора. Посторонние данные SSH в теле запроса не используются. Состояние выполняющейся операции хранится в памяти панели, успешное переключение определяется по привязке в БД. Списки и карточки серверов содержат флаг `agent_managed`.

### Обновление агента и Sirena 1.11

- Администратор по HTTPS вызывает `POST /api/hosts/:id/update` с единственным полем `{"confirm":true}`. Ответ 202 содержит `id` и `state`. При занятом хосте, отсутствии связи, поддержки обновления или более новой сборки возвращается 409. В списке хостов поле `update` содержит текущую и целевую сборки, доступность и состояние.
- Для приглашения с мониторингом и обновлениями передайте `updates: true`. Включение плагинов также подключает обновления. Для прежней регистрации можно получить команду через `POST /api/hosts/:id/helper` с `panelUrl`, `platform` и `onlyUpdates: true`.
- Heartbeat передаёт `update.release` и `update.state`. В ответе `desired.update` задаёт версию и номер попытки. Задание Windows в `desired.sirenaJob` содержит только идентификатор, срок действия и одно из действий `audit`, `signatures`, `quick`, `full`. Результат возвращается через `sirena.job`. Для запуска используется SDK официальной Sirena, выдача задания однократная.

### Разовое обновление агента 1.4.0 по SSH

`POST /api/hosts/:id/ssh-upgrade` доступен по HTTPS в сеансе администратора. Тело запроса имеет вид `{"serverId":12,"panelUrl":"https://panel.example.org","confirm":true}`. Сервер должен быть привязан к активному хосту, иметь сохранённые данные SSH и принадлежать этой панели. Произвольные команды, новые ключи, пароли и выбор версии не принимаются.

Ответ 202 подтверждает запуск операции. В `GET /api/hosts` поле `sshUpgrade` содержит доступные `serverIds`, `state` и `message`. Состояния — `idle`, `running`, `succeeded`, `failed`. Панель ждёт до 90 секунд после завершения установщика. Прогресс хранится в памяти, завершённое задание отображается до часа. После перезапуска панели операция не повторяется. Актуальная сборка видна по `update.release` после получения метрик.

### Установка плагина на выбранный хост

`POST /api/hosts/:id/plugin-node` принимает `{"pluginId":"sirena","confirm":true}` в сеансе администратора по HTTPS. Для первой привязки AmneziaWG, VLESS или RustDesk добавьте `address`. Возвращаемый `serverId` используется клиентом для установки через штатный API плагина или канал установки VPN. Подготовка привязки идемпотентна. При обрыве связи проверьте состояние службы до повтора. Для Windows используется `PUT /api/p/sirena/windows/:id` с сохранением политики хоста.

## Новые возможности 0.3.66

- Без явных параметров протокола `POST /api/servers` создаёт чистый SSH-сервер. Для выбора профиля запросите `PUT /api/servers/:id` с единственным полем `protocol` и значением `awg` или `vless`. Это отдельная операция до установки.
- `GET /api/overview` возвращает `service_inventory: 1` и общий список экземпляров. `GET /api/overview/services/:id` возвращает строки одного сервера. Только сессия администратора.
- `GET /api/hosts/:id/metrics?range=24h` возвращает отведённый период 1h, 6h, 24h или 7d. `at` измеряется в миллисекундах, `rx` и `tx` в байтах в секунду, загрузки в процентах. `PUT /api/hosts/:id/limits` принимает целые `cpu`, `ram`, `disk` от 10 до 100.
- `GET /api/hosts/operations` — до 200 заданий, активные первыми, и состояние плана. Без полезной нагрузки, вывода и идентификаторов обновления из служебной команды.
- `POST /api/hosts/interval` и `POST /api/hosts/rollout` требуют HTTPS, сессию администратора, `confirm: true`, список `ids` из 1–100 разных машин. Для первого также `intervalSeconds` со значением 10, 20 или 60. Выбор версии обновления остаётся за панелью.
- `POST /api/hosts/rollout/:id` принимает `action` со значением `next` или `stop`, число уже выданных заданий `issued` и `confirm: true`. Повтор устаревшего подтверждения даёт 409.
