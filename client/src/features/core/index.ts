import type { LucideIcon } from 'lucide-react';
import type { PluginMenuItem } from '../../plugins/menu';
import type { Server, Bridge } from '../../types';

// Minimal read models consumed by the map. A core build has no protocol implementations.
export type NodeProtocol = string;
export interface ProtocolFields { protocol: string | null; deployed_port?: number | null }
export interface ProtocolUpdate { protocol?: string }
export interface BridgeDestination { awg_port?: number }
export interface Subscriber {
  id: number;
  name: string;
  suspended: boolean;
  enabled: number;
  country: string | null;
  peer_count: number;
  server_ids: number[];
}
export interface SyncJob { id: number }
export const profileApi: {
  getSubscribers?(): Promise<Subscriber[]>;
  getBridges?(): Promise<Bridge[]>;
  syncServer?(id: number): Promise<{ success: boolean; error?: string }>;
} = {};

interface Provider {
  id: string;
  name: string;
  icon: LucideIcon;
  protocol: string;
  describe(server: Server, detail: string): string[];
}

export const profile: {
  extensionFor?(id?: string): Provider | undefined;
  providerFor?(protocol: string): Provider | undefined;
  bridgeProvider?(installed: string[]): Provider | undefined;
  protocolUpdate?(server: Server): { label: string; version: string } | null;
  protocolPort?(link: BridgeDestination): number;
  providerMenu?(id: string): PluginMenuItem[] | undefined;
  sectionCount?(section: string, plugin: string, servers: Server[], people: number, bridges: number): number | null;
} = {};
