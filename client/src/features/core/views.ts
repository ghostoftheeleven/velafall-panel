import type { ElementType } from 'react';

// Missing slots are never mounted, including after restoring an older layout.
type Slot = 'ChooseProfile' | 'InstallLogsModal' | 'ProtocolParams' | 'AddSubscriberModal' | 'SubscriptionModal' |
  'ProbesCard' | 'ProtocolBadge' | 'SyncOperations' | 'Workspace' | 'Traffic';
const views: Partial<Record<Slot, ElementType>> = {};
export const { ChooseProfile, InstallLogsModal, ProtocolParams, AddSubscriberModal, SubscriptionModal,
  ProbesCard, ProtocolBadge, SyncOperations, Workspace, Traffic } = views;
