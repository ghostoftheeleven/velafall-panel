import { RefreshCw } from 'lucide-react';
import { api } from '../api';
import { usePeriodicRead } from '../hooks/usePeriodicRead';
import type { PluginWidgetTone } from '../types';

const WIDGET_TONE_DOT: Record<PluginWidgetTone, string> = {
  ok: 'bg-ok',
  warn: 'bg-warn',
  bad: 'bg-bad',
  info: 'bg-info',
};

const WIDGET_TONE_TEXT: Record<PluginWidgetTone, string> = {
  ok: 'text-ok',
  warn: 'text-warn',
  bad: 'text-bad',
  info: 'text-info',
};

async function readWidgets() {
  try {
    const { widgets } = await api.getPluginWidgets();
    return Array.isArray(widgets) ? widgets : [];
  } catch (error) {
    throw error instanceof Error && error.message ? error : new Error('Не удалось загрузить сводки плагинов');
  }
}

/** Сводка и список серверов подключают виджеты только для администратора. */
export function PluginWidgetsRow() {
  const { data: widgets = [], error, loading: refreshing, reload: refresh } = usePeriodicRead(readWidgets, null);

  if (refreshing && !error && widgets.length === 0) {
    return (
      <section aria-label="Сводки плагинов" className="bg-card border border-line rounded-2xl p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-xs font-medium text-muted">Сводки плагинов</h2>
          <span className="text-xs text-faint">Загрузка…</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3" aria-hidden="true">
          {[0, 1].map((item) => (
            <div key={item} className="h-20 rounded-xl bg-soft animate-pulse" />
          ))}
        </div>
      </section>
    );
  }

  if (error && widgets.length === 0) {
    return (
      <section aria-label="Сводки плагинов" className="bg-card border border-line rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xs font-medium text-muted">Сводки плагинов</h2>
          <p role="alert" className="text-xs text-bad mt-1">{error}</p>
        </div>
        <button
          type="button"
          onClick={refresh}
          disabled={refreshing}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-soft hover:bg-soft-2 border border-line text-xs font-medium text-ink transition disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          Повторить
        </button>
      </section>
    );
  }

  if (widgets.length === 0) return null;

  return (
    <section aria-label="Сводки плагинов" className="space-y-2.5">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="text-xs font-medium text-muted">Сводки плагинов</h2>
          {error && <span role="alert" className="text-xs text-bad truncate">{error}</span>}
        </div>
        <button
          type="button"
          aria-label="Обновить сводки плагинов"
          onClick={refresh}
          disabled={refreshing}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-card hover:bg-soft border border-line text-xs text-muted hover:text-ink transition disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          Обновить
        </button>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
        {widgets.map((widget) => (
          <article key={`${widget.plugin_id}:${widget.id}`} className="bg-card border border-line rounded-2xl px-4 py-3 min-w-0">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs text-faint truncate">{widget.title}</h3>
              <span aria-hidden="true" className={`w-2 h-2 rounded-full shrink-0 ${WIDGET_TONE_DOT[widget.tone] ?? WIDGET_TONE_DOT.info}`} />
            </div>
            <div className={`mt-1 text-lg font-semibold font-mono tabular-nums truncate ${WIDGET_TONE_TEXT[widget.tone] ?? WIDGET_TONE_TEXT.info}`}>
              {widget.value}
            </div>
            <p className="mt-0.5 text-xs text-muted line-clamp-2 break-words">{widget.detail}</p>
          </article>
        ))}
      </div>
    </section>
  );
}
