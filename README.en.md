# Velafall Panel

Self-hosted panel for managing Linux servers, VPN nodes (AmneziaWG / VLESS Reality), a built-in mini-SIEM and a catalog of official Docker services. The interface and the documentation are currently in Russian; this file is a short English overview.

> Русская версия и полное описание: [README.md](README.md).

## What it does

- **Servers without agents:** monitors CPU, RAM and disk over SSH, shows the network topology (map, globe, 3D city), tags and bulk operations.
- **VPN nodes:** deploys AmneziaWG 1.x/3.x and Xray VLESS Reality in Docker, manages clients, auto-updating subscriptions (Incy, Hiddify/sing-box, mihomo), bridges in other countries and partner access between panels.
- **Uptime monitoring:** HTTP/HTTPS (including TLS expiry), TCP and DNS checks with history, incidents, maintenance windows and a public status page.
- **Notifications:** Telegram bot and HTTPS webhooks with HMAC signatures, quiet hours and deduplication.
- **Security:** TOTP 2FA with recovery codes, scoped API keys, three roles (administrator, operator, guest), HTTPS on the same port (Let's Encrypt, Cloudflare, custom certificate), fail2ban support and an event log.
- **Backups:** encrypted (AES-256-GCM) archives to Yandex Disk, Google Drive, WebDAV, S3 or a local directory, with retention, mirroring and an automated restore drill.
- **Plugins (Plugin SDK v5+):** AmneziaWG, VLESS Reality, Sirena (mini-SIEM), Caddy Manager, AdGuard Home, Stalwart Mail, Midnight Protocol, RustDesk Server, PrivateBin and LibreSpeed. Runtime plugins come only from the official catalog and are pinned by SHA-256.
- **PWA:** the panel installs as an app on Android and iOS.

## Install

Supported: Ubuntu, Debian and AlmaLinux (`x86_64` for the panel; ARM64 nodes for VLESS Reality and bridges). Node.js and dependencies are installed automatically.

```bash
curl -sSL https://raw.githubusercontent.com/ghostoftheeleven/velafall-panel/main/install.sh | sudo bash
```

Windows 10/11 or Server 2016+ (PowerShell as administrator):

```powershell
Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/ghostoftheeleven/velafall-panel/main/install.ps1 -OutFile "$env:TEMP\velafall-install.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\velafall-install.ps1"
```

The installer generates a random administrator login and password and prints them **once**.

Non-interactive: `curl -sSL …/install.sh | sudo PANEL_PORT=3001 bash` (optional `PANEL_USER`, `PANEL_PASSWORD`).

## Development

Use the Node.js version from `.nvmrc`.

```bash
npm install --prefix server && npm install --prefix client
npm run dev:server   # backend :3001
npm run dev:client   # frontend :3000, proxies /api, /sub and /ws
```

## Documentation

The detailed documentation lives in [docs/](docs/) (Russian):

- [Architecture](docs/architecture.md) and [database schema](docs/database.md)
- [HTTP API](docs/api.md)
- [Node management](docs/node-management.md), [VLESS](docs/vless.md), [subscriptions](docs/subscriptions.md)
- [Security](docs/security.md), [backups](docs/backups.md), [migration](docs/migration.md), [Windows](docs/windows.md)
- [Plugins and SDK](docs/plugins.md)
- [Changelog](CHANGELOG.md)

## Security

Report vulnerabilities privately through a [GitHub Security Advisory](https://github.com/ghostoftheeleven/velafall-panel/security/advisories/new) — see [SECURITY.md](SECURITY.md).

## License

MIT — see [LICENSE](LICENSE).

## Standalone core

Run `npm run build:core` followed by `npm run check:core` in a clean checkout to build and exercise the core without the optional extension archive. Production installers still use the full distribution. Use a separate data directory for the core. See [build profiles and the Obsidian map](docs/core.md).
