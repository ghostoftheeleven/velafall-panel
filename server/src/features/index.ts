import contract from './worker-contract.json' with { type: 'json' };
import type { Router } from 'express';
import type { ServerRow } from '../db/types.js';
import type { UsedServerPort } from '../services/plugin-runtime.service.js';
import type { Scheduler } from '../services/scheduler.js';
import type { AddressStep } from '../services/panel-address.service.js';

export interface WorkerProfile {
  installer: string;
  input: string;
  minimum?: string;
  protocol?: string;
}

export type WorkerPins = Record<string, { commit: string; sha256: string }>;

/** Typed optional capabilities. The core entrypoint has no dependency on generated code. */
export interface AgentSensor {
  pluginId: string;
  actions: readonly string[];
  commandKey: string;
  read: (id: number, platform: unknown, data: Record<string, unknown>) => {
    enabled: boolean; report: unknown; desired: Record<string, unknown>;
  };
  summary: () => Map<number, Record<string, unknown>>;
  check: (id: number, action: string) => void;
  sdk: (pluginId: string, version?: string) => object;
}

export interface PanelFeatures {
  sensor?: AgentSensor;
  stores?: ReadonlyMap<string, (db: import('node:sqlite').DatabaseSync) => {
    db: import('node:sqlite').DatabaseSync; transaction: <T>(fn: () => T) => T; close: () => void;
  }>;
  workers: WorkerPins;
  profiles: Record<string, WorkerProfile>;
  routes?: (api: Router) => void;
  publicRoutes?: (app: Router) => void;
  partnerRoutes?: (app: Router) => void;
  serverRoutes?: Router;
  initialize?: () => void;
  background?: (scheduler: Scheduler) => void;
  maintenance?: () => void;
  renew?: () => Promise<void>;
  onAddress?: (ip: string, steps: AddressStep[]) => Promise<void>;
  subscriptionBase?: () => string | null;
  helpers?: () => object;
  ports?: (server: ServerRow) => UsedServerPort[];
  beforeUninstall?: (pluginId: string, names: (items: { name: string }[]) => string) => void;
  describe?: (server: ServerRow) => Record<string, unknown>;
  protocolService?: (server: ServerRow) => string | undefined;
  installing?: (id: number) => boolean;
  syncSelected?: (ids: number[]) => Promise<unknown>;
  runProbes?: () => void;
  install?: (id: number, log: (msg: string) => void) => Promise<unknown>;
  newProtocolNode?: (protocol: string, name: string, address: string) => number;
  prepareProtocol?: (server: ServerRow, protocol: string) => void;
  handlesCreation?: (data: Record<string, unknown>) => boolean;
  handlesUpdate?: (data: Record<string, unknown>) => boolean;
  beforeDelete?: (server: ServerRow) => void;
}

export const features: PanelFeatures = { workers: {}, profiles: {} };

// This manifest is metadata only. The runtime cannot opt itself into additional host capabilities.
const known: Record<string, WorkerProfile> = contract.profiles;
export function requiresFullBuild(id: string) {
  const role = Object.hasOwn(known, id) ? known[id].installer : undefined;
  return (role === 'protocol' && !features.install) || (role === 'collector' && !features.stores?.has(id));
}
