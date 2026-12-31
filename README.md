# Velafall Panel

[English overview](README.en.md)

**Velafall Panel — самостоятельный сервис управления серверами.** Установите панель, добавьте машину по SSH или через агента и откройте мониторинг. Каталог позволяет добавить нужные сервисы позднее. Установка и обновление совместимых плагинов проходят без пересборки панели.

С v0.3.39 установщики автоматически переводят Dementia и Demension на Velafall. Обновляйте работающую панель через интерфейс или обычной командой установки. Служба называется `velafall`, база — `data/velafall.db`, переменные — `VELAFALL_*`. На Linux прежний каталог остаётся ссылкой на `/opt/velafall-panel`. На Windows существующий каталог сохраняется. [Подробности обновления](docs/releases.md).

На компьютере кнопка под знаком Velafall разворачивает меню. Чтобы перейти к новой стандартной сводке со старой персональной раскладки, откройте «Настроить» → «Сбросить расположение». Сброс заменяет порядок, ширину и видимость блоков только для текущего профиля.

Velafall управляет Linux-серверами через агент или SSH. В «Добавить сервер» можно один раз разрешить [установку и обновление официальных плагинов](docs/node-management.md#установка-через-агент). Агент Windows поддерживает мониторинг и Sirena. [Агент для Linux и Windows](https://github.com/ghostoftheeleven/velafall-agent) поставляется в отдельном репозитории и обновляется независимо от релизов панели: передаёт метрики по HTTPS и по выбору администратора принимает задания по WSS без входящих соединений на ноде. Через [локального помощника](docs/node-management.md#управление-службами-плагинов) можно проверить состояние, запустить, остановить или перезапустить разрешённую службу плагина без SSH. Для AmneziaWG и VLESS Reality доступны [установка и синхронизация через агент](docs/node-management.md#установка-через-агент) и [обновление плагинов через каталог](docs/vpn-extensions.md). На вкладке «Серверы» администратор автоматически видит метрики Linux-машины панели. При обновлении существующие ноды сохраняют доступ по SSH. Для перехода откройте [«Перевести на агент»](docs/node-management.md#перевод-с-ssh-на-агент) в действиях сервера.

Базовое ядро мониторит серверы, Uptime, провайдеров, безопасность и зашифрованные резервные копии, а весь прикладной функционал — **AmneziaWG**, **VLESS Reality**, **Сирена (мини-SIEM)**, **Caddy Manager**, **AdGuard Home**, **Stalwart Mail**, **Midnight Protocol**, **RustDesk Server** и сторонние Docker-сервисы — подключается через **Каталог плагинов (Plugin SDK v5+, панель поддерживает v6)**.

---

## Установка одной командой

Поддерживаются **Ubuntu**, **Debian** и **AlmaLinux** (`x86_64` для панели; для VLESS Reality и мостов также поддерживаются **ARM64**-ноды). Node.js и зависимости установятся автоматически.

```bash
curl -sSL https://raw.githubusercontent.com/ghostoftheeleven/velafall-panel/main/install.sh | sudo bash
```

**Windows** (Windows 10/11 или Server 2016+, x64; PowerShell от имени администратора — см. [docs/windows.md](docs/windows.md)):

```powershell
Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/ghostoftheeleven/velafall-panel/main/install.ps1 -OutFile "$env:TEMP\velafall-install.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\velafall-install.ps1"
```

**Что сделает установщик:**
1. Установит Node.js 22 LTS, соберёт панель и создаст службу `systemd` (`velafall.service` на Linux или WinSW-службу на Windows).
2. Спросит порт (по умолчанию `3001`) и откроет его в фаерволе, если он активен.
3. Сгенерирует случайные **логин и пароль администратора** и выведет их в консоль **один раз** — сохраните их.

> **Автоматическая установка без вопросов:**
> ```bash
> curl -sSL https://raw.githubusercontent.com/ghostoftheeleven/velafall-panel/main/install.sh | sudo PANEL_PORT=3001 bash
> ```
> Свои учётные данные можно передать через `PANEL_USER` и `PANEL_PASSWORD`.

---

## Первые шаги

1. **Откройте панель** по адресу `http://<IP-вашего-сервера>:3001` и войдите с выданными логином и паролем.
2. **Добавьте первый сервер** в разделе **«Серверы → + Нода»** (IP и SSH-доступ) — панель сразу начнёт собирать статистику ЦП, ОЗУ и диска.
3. **Установите нужные плагины** в разделе **«Каталог плагинов»**:
   - Каждый официальный runtime-плагин работает на **Plugin SDK v5** — перед установкой и обновлением панель показывает явный список запрашиваемых разрешений (и diff изменений при обновлении), а на экране серверов появляются компактные дашборд-виджеты плагинов.

---

## Возможности панели

### Базовое ядро
- **Серверы и визуализация:** мониторинг ЦП, ОЗУ и диска без агентов (`1ч / 6ч / 24ч / 7д`), теги серверов, фильтрация и групповые операции (массовая синхронизация, тегирование), карта сети (2D / 3D Глобус / Город), проверка доступности из выбранных стран (`probes`).
- **Встроенный Uptime-мониторинг:** проверки HTTP/HTTPS (включая срок SSL), TCP и DNS с историей задержек и уведомлениями.
- **Уведомления (`NotificationService` / `ctx.notify`):** Telegram-бот и HTTPS Webhook с опциональной подписью `X-Dementia-Signature` (HMAC-SHA256), тихие часы (UTC) с пропуском критических ошибок и дедупликация.
- **Безопасность и доступ (RBAC):**
  - 2FA (TOTP + recovery-коды), HTTPS на одном порту (Let's Encrypt / Cloudflare с оранжевым облаком / свой сертификат), fail2ban, журнал событий.
  - Три роли: **Администратор**, **Оператор** (управление подписчиками, инцидентами Сирены, тегами и синхронизацией без доступа к SSH/бэкапам/плагинам) и **Гость** (только просмотр, без секретов).
  - **Скоупленные API-ключи (`dpk_…`)** для Telegram-ботов и автоматизации (`subscribers:read`, `subscribers:token`, `subscribers:write`, `servers:read`, `uptime:read`, `metrics:read`).
- **Резервные копии и обслуживание:**
  - Зашифрованные облачные архивы (AES-256-GCM) на Яндекс Диск и Google Drive с ротацией и **автоматической проверкой целостности** (расшифровка + `PRAGMA integrity_check`).
  - Учёт провайдеров и сроков оплаты серверов с напоминаниями.
  - Перенос панели на другой сервер одной командой с заморозкой прежней панели.
  - PWA (установка панели как приложения на Android / iOS).

### Официальный каталог плагинов ([velafall-plugins](https://github.com/ghostoftheeleven/velafall-plugins))
Все 8 официальных runtime-плагинов переведены на **Plugin SDK v5** с минимальными разрешениями и дашборд-виджетами:
- **AmneziaWG** — VPN-ноды AmneziaWG 1.x / 3.x, полная обфускация, запасные UDP-порты, импорт `vpn://`, автообновляемые подписки (Incy, Hiddify / sing-box, mihomo) с веб-страницей и QR-кодом, мосты-ретрансляторы и партнёрский доступ.
- **VLESS Reality** — VPN-ноды Xray VLESS + Reality (TCP / XHTTP, вход через Cloudflare CDN), подбор и мониторинг здоровья Reality SNI, поддержка **amd64 и arm64**.
- **Сирена (Sirena)** — мини-SIEM для Linux-нод (SSH, `auditd`, FIM, Docker, `systemd`, веб/WAF/БД), корреляция MITRE ATT&CK, аналитика за 1/7/30 дней, аудит действий операторов и активное реагирование.
- **Caddy Manager** — единый Reverse Proxy с автовыпуском HTTPS (TLS-ALPN-01 / Cloudflare DNS-01), Basic Auth, IP allowlist и контролем сроков сертификатов.
- **AdGuard Home** — сетевой DNS-блокировщик рекламы и трекеров (DoH / DoT).
- **Stalwart Mail** — почтовый сервер (SMTP / IMAP / JMAP) + опциональная веб-почта SnappyMail.
- **Midnight Protocol** — комплект из 9 инструментов анализа угроз в изолированном read-only контейнере с loopback-доступом / HTTPS.
- **RustDesk Server** — собственный сервер удалённого рабочего стола (`hbbs` + `hbbr`) с QR-кодом настройки.
- **Docker-плагины** — **PrivateBin**, **LibreSpeed**, а также подключение любых сторонних репозиториев `catalog.json` по URL.

---

## Обновление и управление

- **Обновление из интерфейса:** при выходе новой версии в сайдбаре появляется кнопка **«Обновить vX.Y.Z»** — панель делает проверенный бэкап БД и снимок текущей сборки, обновляется и выполняет offline-откат при сбое.
- **Обновление из терминала:** повторно запустите команду установки (данные, `.env` и пароли сохраняются).
- **Перенос на другой сервер:** в прежней панели откройте *«Безопасность → Перенос панели»*, получите код и на новом сервере запустите установщик в режиме переноса.

### Полезные команды на сервере

```bash
systemctl status velafall      # Статус панели
systemctl restart velafall     # Перезапуск
journalctl -u velafall -f      # Логи в реальном времени

# Сбросить пароль администратора (выдаст новый случайный один раз):
cd /opt/velafall-panel && node server/dist/cli/reset-admin.js
```

> ⚠️ Секреты (SSH-доступы, токены) зашифрованы мастер-ключом `data/secret.key`. При ручном бэкапе сохраняйте весь каталог `data/`.

---

## Разработка и документация

Локальный запуск для разработки: используйте `nvm install && nvm use` из корня проекта (версия CI указана в `.nvmrc`). Для тестов клиента нужны Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`. Минимум для запуска собранного сервера — 22.13.0.

```bash
git clone https://github.com/ghostoftheeleven/velafall-panel.git
cd velafall-panel
npm install --prefix server && npm install --prefix client
npm run dev:server   # Бэкенд :3001
npm run dev:client   # Фронтенд :3000
```

Подробная документация по подсистемам:

| Раздел | Файл |
|---|---|
| Плагины, SDK v5 и сторонние репозитории | [docs/plugins.md](docs/plugins.md) |
| Архитектура и база данных | [docs/architecture.md](docs/architecture.md), [docs/database.md](docs/database.md) |
| Ноды, мониторинг, VLESS, прямое направление | [docs/node-management.md](docs/node-management.md), [docs/vless.md](docs/vless.md), [docs/direct-routing.md](docs/direct-routing.md) |
| Подписки, мосты, пробы, партнёры | [docs/subscriptions.md](docs/subscriptions.md), [docs/bridges.md](docs/bridges.md), [docs/probes.md](docs/probes.md), [docs/partners.md](docs/partners.md) |
| Безопасность, бэкапы, Cloudflare, перенос, Windows | [docs/security.md](docs/security.md), [docs/backups.md](docs/backups.md), [docs/cloudflare.md](docs/cloudflare.md), [docs/migration.md](docs/migration.md), [docs/windows.md](docs/windows.md) |
| HTTP API, тесты и история версий | [docs/api.md](docs/api.md), [docs/testing.md](docs/testing.md), [CHANGELOG.md](CHANGELOG.md) |
| Совместимость панели, плагинов и агента | [docs/compatibility.md](docs/compatibility.md) |

## Независимость службы и карта проекта

С версии 0.3.67 служба собирается без исходников плагинов. В чистой копии выполните `npm run build:core` и `npm run check:core` для проверки обычной сборки в изолированном каталоге. В первом обновлении с существующими профилями потребуются проверенные файлы совместимости. [Порядок обновления и подготовка без сети](docs/vpn-extensions.md) · [Границы службы и карта Obsidian](docs/core.md)
