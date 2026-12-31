import React from 'react';
import { Info } from 'lucide-react';
import type { Bridge, CatalogPluginItem, Server, Subscriber } from '../types';
import { profile } from '#profile/index';
import { Workspace, ChooseProfile } from '#profile/views';
import { getPluginIcon, pluginSectionCount, resolvePluginSection, type PluginSectionId } from '../plugins/menu';
import { ExternalPluginMount } from './plugins/ExternalPluginMount';
import { Button } from './ui/Controls';

// Резервный экран нужен только Docker-плагинам без собственного клиентского бандла.
const DockerPluginInstances = React.lazy(() => import('./plugins/DockerPluginInstances'));

export interface PluginWorkspaceViewProps {
  role?: 'admin' | 'guest' | 'operator';
  plugin: CatalogPluginItem;
  activeSection: PluginSectionId;
  focusServerId?: number;
  readOnly?: boolean;
  servers: Server[];
  bridges: Bridge[];
  subscribers: Subscriber[];
  publicUrl: string | null;
  subscriptionBase: string | null;
  onSelectSection: (section: PluginSectionId) => void;
  onOpenCatalog: () => void;
  onOpenServer: (serverId: number) => void;
  onInstallServer?: (server: Server) => void;
  onEditParams?: (server: Server) => void;
  onSubscriptionUrlChange: (url: string | null) => void;
  onChanged: () => void;
  onAddSubscriber: () => void;
  onEditSubscriber: (sub: Subscriber) => void;
  onShowSubscription: (sub: Subscriber) => void;
  onSubscriberUpdated: (sub: Subscriber) => void;
  onSubscriberDeleted: (id: number) => void;
}

export const PluginWorkspaceView: React.FC<PluginWorkspaceViewProps> = (props) => {
  const { plugin, activeSection, readOnly = false, servers, bridges, subscribers,
    onSelectSection, onOpenCatalog, onOpenServer, onInstallServer, onEditParams, onChanged } = props;
  const { menu, current, section } = resolvePluginSection(plugin, activeSection, readOnly, props.role === 'operator');
  const currentSection = current?.id ?? 'instances';
  const hasExtension = !!profile.extensionFor?.(plugin.id);
  const externalNodesSection = currentSection === 'nodes' && hasExtension;
  const customRuntimeWorkspace = plugin.kind === 'runtime' && !hasExtension;
  const externalWorkspace = menu.length > 0 && plugin.has_client_bundle &&
    (plugin.kind === 'docker-service' || currentSection === 'main' || externalNodesSection || customRuntimeWorkspace);

  const runtime = externalWorkspace ? (
    <ExternalPluginMount
      plugin={plugin}
      focusServerId={props.focusServerId}
      role={props.role}
      servers={externalNodesSection ? servers.filter(server => server.protocol !== null) : servers}
      readOnly={readOnly}
      onOpenServer={onOpenServer}
      onInstallServer={onInstallServer}
      onEditParams={onEditParams}
      onChanged={onChanged}
      section={section ?? currentSection}
      sectionParent={currentSection}
      onNavigateSection={onSelectSection}
    />
  ) : null;

  return (
    <div className="module-workspace">
      <header className="module-heading min-w-0">
        <div className="flex items-center gap-3 min-w-0">
          <div data-plugin={plugin.id} className="plugin-glyph size-10 rounded-xl flex items-center justify-center shrink-0">
            {React.createElement(getPluginIcon(plugin), { className: 'size-5' })}
          </div>
          <div className="min-w-0 flex flex-wrap items-baseline gap-x-3">
            <h2 className="font-semibold text-xl wrap-anywhere text-ink">{plugin.name}</h2>
            <span className="text-xs font-mono text-faint">v{plugin.installed_version || plugin.version}</span>
          </div>
          <Button tone="quiet" className="ml-auto shrink-0" data-guest-ok aria-label="О плагине"
            title="О плагине" onClick={onOpenCatalog}>
            <Info className="size-4" /><span className="hidden sm:inline">О плагине</span>
          </Button>
        </div>
        {menu.length > 1 && (
          <nav aria-label={`Меню плагина ${plugin.name}`} data-guest-ok className="module-sections mt-3">
            <select className="control-field w-full lg:hidden" aria-label="Раздел плагина" value={currentSection}
              data-guest-ok onChange={event => onSelectSection(event.target.value)}>
              {menu.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
            <div className="hidden lg:flex flex-wrap gap-x-4">
              {menu.map(({ id, label, icon: Icon }) => {
                const badge = pluginSectionCount(id, plugin.id, servers, subscribers.length, bridges.length);
                return (
                  <button key={id} type="button" data-guest-ok onClick={() => onSelectSection(id)}
                    aria-current={currentSection === id ? 'page' : undefined}
                    className="inline-flex items-center gap-2 min-h-10 text-sm text-muted hover:text-ink wrap-anywhere">
                    <Icon className="size-4 shrink-0" />
                    <span>{label}</span>
                    {badge !== null && <span className="font-mono text-xs">{badge}</span>}
                  </button>
                );
              })}
            </div>
          </nav>
        )}
      </header>

      <div className="module-content min-w-0 flex-1 space-y-4">
        {ChooseProfile && externalNodesSection && !readOnly && props.role !== 'operator' && <ChooseProfile {...props} />}
        <React.Suspense fallback={<div className="py-16 text-center text-xs text-faint">Загрузка раздела…</div>}>
          {hasExtension && Workspace ? (
            <Workspace {...props} activeSection={currentSection}>{runtime}</Workspace>
          ) : runtime ?? (plugin.kind === 'docker-service' ? (
            <DockerPluginInstances key={plugin.id} plugin={plugin} servers={servers} readOnly={readOnly} onOpenServer={onOpenServer} />
          ) : (
            <div className="bg-card border border-line rounded-2xl p-6 text-xs text-muted">
              У этого плагина нет дополнительных разделов интерфейса.
            </div>
          ))}
        </React.Suspense>
      </div>
    </div>
  );
};
