import { features, type PanelFeatures } from './index.js';
import { windowsSensor } from '../services/sirena-windows.js';
import { openSirenaStore } from '../services/sirena-store.js';
import workers from './worker-pins.json' with { type: 'json' };
import contract from './worker-contract.json' with { type: 'json' };

// Fixed platform permissions, independent from the lifecycle of plugin code.
const official: Partial<PanelFeatures> = {
  sensor: windowsSensor,
  stores: new Map([[windowsSensor.pluginId, openSirenaStore]]),
  workers,
  profiles: contract.profiles,
};
Object.assign(features, official);
