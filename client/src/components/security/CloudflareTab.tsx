import React, { useState } from 'react';
import { Lock, Cloud, CheckCircle2, Loader2 } from 'lucide-react';
import { api } from '../../api';
import type { CloudflarePanelStatus, CloudflareZone, SslStatus } from '../../types';
import type { BannerMessage } from './SecurityBanner';
import { HTTPS_SWITCH_NOTE, switchToHttps } from './https';
import { useFeedback } from '../ui/feedback-context';

const DEFAULT_CF_HTTPS_PORTS = [443, 2053, 2083, 2087, 2096, 8443];

interface TabProps {
  sslStatus?: SslStatus | null;
  cfStatus?: CloudflarePanelStatus | null;
  onCfStatusChange?: (status: CloudflarePanelStatus) => void;
  setMessage: (message: BannerMessage | null) => void;
  onReload: () => void;
  onDomainChanged?: () => void;
}

export const CloudflareTab: React.FC<TabProps> = ({
  sslStatus,
  cfStatus,
  onCfStatusChange,
  setMessage,
  onReload,
  onDomainChanged,
}) => {
  const { toast, confirm } = useFeedback();
  const saved = Boolean(sslStatus?.cfTokenSaved || cfStatus?.token_saved);
  const [cfToken, setCfToken] = useState('');
  const [cfValid, setCfValid] = useState<boolean | null>(null);
  const [cfVerifying, setCfVerifying] = useState(false);
  const [cfZones, setCfZones] = useState<CloudflareZone[]>([]);
  const [proxyEnabled, setProxyEnabled] = useState(Boolean(cfStatus?.enabled));
  const [cfDomain, setCfDomain] = useState(cfStatus?.domain || sslStatus?.domain || '');
  const [cfEmail, setCfEmail] = useState(cfStatus?.email || sslStatus?.email || '');
  const [cfCreateARecord, setCfCreateARecord] = useState(true);
  const [originIp, setOriginIp] = useState(cfStatus?.origin_ip || '');
  const [port, setPort] = useState(cfStatus?.port || 443);
  const [busy, setBusy] = useState(false);

  const httpsPorts = cfStatus?.https_ports?.length ? cfStatus.https_ports : DEFAULT_CF_HTTPS_PORTS;

  const handleVerifyCfToken = async () => {
    if (!cfToken.trim() && !saved) return;
    setCfVerifying(true);
    setCfValid(null);
    try {
      const res = await api.verifyCloudflareToken(cfToken.trim());
      setCfValid(res.valid);
      if (res.valid) {
        const zones = await api.getCloudflareZones(cfToken.trim());
        setCfZones(zones);
        setMessage({ type: 'success', text: 'Токен Cloudflare подтвержден! Найдено зон: ' + zones.length });
      } else {
        setMessage({ type: 'error', text: res.message });
      }
    } catch (err: unknown) {
      setCfValid(false);
      setMessage({ type: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setCfVerifying(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage(null);

    if (proxyEnabled) {
      const ok = await confirm({
        title: 'Настроить домен панели через Cloudflare?',
        message: `Для ${cfDomain.trim()} будет создана или обновлена A-запись с проксированием. При необходимости панель выпустит сертификат и откроет отдельный HTTPS-вход на TCP-порту ${port}. Публичный адрес панели и адрес новых ссылок подписок изменятся.`,
        confirmLabel: 'Настроить домен',
      });
      if (!ok) return;

      setBusy(true);
      try {
        const result = await api.configureCloudflarePanel({
          domain: cfDomain.trim(),
          token: cfToken.trim(),
          origin_ip: originIp.trim(),
          email: cfEmail.trim(),
          port,
        });
        setCfToken('');
        setOriginIp(result.origin_ip);
        onCfStatusChange?.(result);
        toast('DNS-запись настроена, проксирование включено. Проверьте новый адрес в отдельной вкладке.', 'success');
        if (onDomainChanged) onDomainChanged();
        else onReload();
      } catch (err: unknown) {
        setMessage({ type: 'error', text: err instanceof Error ? err.message : String(err) });
      } finally {
        setBusy(false);
      }
      return;
    }

    setBusy(true);
    try {
      await api.issueLetsEncryptCf({
        domain: cfDomain.trim(),
        email: cfEmail.trim(),
        token: cfToken.trim(),
        createARecord: cfCreateARecord,
      });
      setCfToken('');
      setMessage({
        type: 'success',
        text: `Сертификат Let's Encrypt для ${cfDomain.trim()} выпущен, HTTPS включён, автопродление настроено.` + HTTPS_SWITCH_NOTE,
      });
      onReload();
      switchToHttps(cfDomain.trim());
    } catch (err: unknown) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const inputClass =
    'w-full bg-paper border border-line rounded-xl px-3.5 py-2 text-ink text-xs focus:outline-none focus:border-brand';

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="flex items-start gap-2 text-xs text-muted">
        <Cloud className="w-4 h-4 text-warn shrink-0 mt-0.5" />
        <span>
          Панель выпускает сертификат Let&apos;s Encrypt через DNS-01 (<code>_acme-challenge</code>, без открытия 80-го порта)
          и при включении проксирования выводит сайт панели, API и подписки за оранжевое облако Cloudflare.
        </span>
      </div>

      {/* Cloudflare Token Input with Verify button */}
      <div>
        <label htmlFor="cfApiToken" className="block text-xs font-medium text-muted mb-1">
          API Токен Cloudflare (Zone:Read и DNS:Edit)
        </label>
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <input
            id="cfApiToken"
            type="password"
            required={!saved}
            aria-label="API токен Cloudflare"
            autoComplete="new-password"
            placeholder={saved ? 'Сохранён — оставьте пустым для повторного использования' : 'Вставьте токен из Cloudflare Dashboard...'}
            value={cfToken}
            onChange={(e) => {
              setCfToken(e.target.value);
              setCfValid(null);
            }}
            className="flex-1 min-w-0 bg-paper border border-line rounded-xl px-3.5 py-2 text-ink text-xs font-mono focus:outline-none focus:border-brand"
          />
          <button
            type="button"
            onClick={handleVerifyCfToken}
            disabled={cfVerifying || (!cfToken.trim() && !saved)}
            className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-soft hover:bg-soft-2 text-ink rounded-xl transition disabled:opacity-50 border border-line"
          >
            {cfVerifying ? <Loader2 className="w-3.5 h-3.5 motion-safe:animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5 text-ok" />}
            <span>{cfValid ? 'Подтвержден' : 'Проверить'}</span>
          </button>
        </div>
        {saved && (
          <p role="status" className="text-xs text-ok mt-2">
            Токен Cloudflare сохранён зашифрованным. Оставьте поле пустым, чтобы использовать его; новый токен заменит прежний после успешной операции.
          </p>
        )}
      </div>

      {cfZones.length > 0 && (
        <div className="text-xs text-faint">
          Доступные домены в Cloudflare: {cfZones.map((z) => z.name).join(', ')}
        </div>
      )}

      {/* Proxy mode toggle */}
      <div className="p-3.5 rounded-xl bg-card border border-line space-y-1.5">
        <label htmlFor="cfProxyEnabled" className="flex items-center gap-2.5 text-xs font-semibold text-ink cursor-pointer">
          <input
            type="checkbox"
            id="cfProxyEnabled"
            checked={proxyEnabled}
            onChange={(e) => setProxyEnabled(e.target.checked)}
            className="rounded border-line text-brand focus:ring-0"
          />
          <span>Проксировать панель через Cloudflare (оранжевое облако)</span>
        </label>
        <p className="text-xs text-muted pl-6">
          Откроет отдельный HTTPS-порт для сайта и API панели за Cloudflare.
          Для прямого доступа к другим сервисам используйте отдельное имя без проксирования или IP сервера.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="cfDomainInput" className="block text-xs font-medium text-muted mb-1">
            {proxyEnabled ? 'Отдельный домен панели' : 'Доменное имя для панели'}
          </label>
          <input
            id="cfDomainInput"
            type="text"
            required
            placeholder="panel.example.com"
            value={cfDomain}
            onChange={(e) => setCfDomain(e.target.value)}
            className={inputClass}
          />
        </div>

        <div>
          <label htmlFor="cfEmailInput" className="block text-xs font-medium text-muted mb-1">
            Email для уведомлений Let&apos;s Encrypt
          </label>
          <input
            id="cfEmailInput"
            type="email"
            required={!proxyEnabled}
            placeholder={proxyEnabled ? 'Для выпуска сертификата, если его ещё нет' : 'admin@example.com'}
            value={cfEmail}
            onChange={(e) => setCfEmail(e.target.value)}
            className={inputClass}
          />
        </div>

        {proxyEnabled && (
          <>
            <div>
              <label htmlFor="cfPortSelect" className="block text-xs font-medium text-muted mb-1">
                HTTPS-порт
              </label>
              <select
                id="cfPortSelect"
                value={port}
                onChange={(e) => setPort(Number(e.target.value))}
                className={inputClass}
              >
                {httpsPorts.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="cfOriginIpInput" className="block text-xs font-medium text-muted mb-1">
                IPv4 сервера панели
              </label>
              <input
                id="cfOriginIpInput"
                type="text"
                placeholder="Определить автоматически"
                value={originIp}
                onChange={(e) => setOriginIp(e.target.value)}
                className={inputClass}
              />
            </div>
          </>
        )}
      </div>

      {proxyEnabled ? (
        <div className="bg-card border border-line rounded-xl p-3 text-xs text-muted space-y-1">
          <p>В Cloudflare выберите SSL/TLS → Full (strict). Режим Flexible не подходит. Откройте выбранный TCP-порт в фаерволе VPS и у хостинга.</p>
          <p>Порт 443 позволяет открыть домен без номера порта. Если он занят другим сайтом, выберите другой HTTPS-порт из списка. Текущий порт панели останется доступен.</p>
          <p>Для API и публичных адресов плагинов отключите кэширование и CAPTCHA, чтобы сохранить доступ приложений.</p>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <input
            type="checkbox"
            id="cfARecord"
            checked={cfCreateARecord}
            onChange={(e) => setCfCreateARecord(e.target.checked)}
            className="rounded border-line text-ok focus:ring-0"
          />
          <label htmlFor="cfARecord" className="text-xs text-ink cursor-pointer">
            Автоматически добавить или обновить A-запись в Cloudflare на IP-адрес этого сервера
          </label>
        </div>
      )}

      <div className="pt-2">
        <button
          type="submit"
          disabled={busy || (!cfToken.trim() && !saved)}
          className="flex items-center gap-2 bg-brand disabled:opacity-50 text-on-accent font-bold text-xs px-5 py-2.5 rounded-lg transition btn-press"
        >
          {busy ? (
            <>
              <Loader2 className="w-3.5 h-3.5 motion-safe:animate-spin" />
              <span>{proxyEnabled ? 'Настройка домена…' : 'Выпуск сертификата (проверка DNS)...'}</span>
            </>
          ) : (
            <>
              {proxyEnabled ? <Cloud className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
              <span>
                {proxyEnabled
                  ? 'Настроить домен и включить проксирование'
                  : "Выпустить сертификат Let's Encrypt через Cloudflare"}
              </span>
            </>
          )}
        </button>
      </div>
    </form>
  );
};
