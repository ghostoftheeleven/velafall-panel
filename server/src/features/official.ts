import { features, type PanelFeatures } from './index.js';
import { windowsSensor } from '../services/sirena-windows.js';
import { openSirenaStore } from '../services/sirena-store.js';
import { workers } from '../extensions/workers.js';
import contract from './worker-contract.json' with { type: 'json' };

// This adapter is deliberately outside the standalone core. Runtime modules
// cannot grant themselves database or agent capabilities by declaring metadata.
const official: Partial<PanelFeatures> = {
  sensor: windowsSensor,
  stores: new Map([[windowsSensor.pluginId, openSirenaStore]]),
  workers,
  profiles: contract.profiles,
};
Object.assign(features, official);
