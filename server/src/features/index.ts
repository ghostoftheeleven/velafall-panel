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
  settings?: {
    fields: string[];
    read(): Record<string,unknown>;
    updates(body: Record<string,unknown>): [string,string | null][];
  };
  traffic?: (hour: number) => { since:number;traffic:unknown[] };
  gauges?: () => Array<{name:string; help:string; samples:[Record<string,string>,number][]}>;
  apiPaths?: (helpers: import('../services/openapi.service.js').ApiPathHelpers) => Record<string,Record<string,unknown>>;
  subscriptionBase?: () => string | null;
  helpers?: () => object;
  legacyDatabase?: (db: import('node:sqlite').DatabaseSync) => import('node:sqlite').DatabaseSync;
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
  supports?: (protocol: string) => boolean;
  handlesCreation?: (data: Record<string, unknown>) => boolean;
  handlesUpdate?: (data: Record<string, unknown>) => boolean;
  beforeDelete?: (server: ServerRow) => void;
}

export const features: PanelFeatures = { workers: {}, profiles: {} };
