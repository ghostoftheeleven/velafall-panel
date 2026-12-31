import { AgentOperations } from './AgentOperations';
import { PanelOperations } from './PanelOperations';
import { SyncOperations } from '#profile/views';
import type { Server } from '../types';

export default function OperationsView({ servers, withNetwork = true }: { servers: Server[]; withNetwork?: boolean }) {
  return <section className="space-y-4 text-sm text-ink">
    <AgentOperations />
    <PanelOperations />
    {withNetwork && SyncOperations && <SyncOperations servers={servers} />}
  </section>;
}
