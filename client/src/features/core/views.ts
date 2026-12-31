import type { ElementType } from 'react';

type Slot = 'ChooseProfile' | 'InstallLogsModal' | 'ProtocolParams' | 'AddSubscriberModal' | 'SubscriptionModal' |
  'ProbesCard' | 'ProtocolBadge' | 'SyncOperations' | 'Workspace' | 'Traffic';
type Slots = Partial<Record<Slot, ElementType>>;
export let { ChooseProfile, InstallLogsModal, ProtocolParams, AddSubscriberModal, SubscriptionModal,
  ProbesCard, ProtocolBadge, SyncOperations, Workspace, Traffic }: Slots = {};

export function replaceViews(views: Slots) {
  ({ ChooseProfile, InstallLogsModal, ProtocolParams, AddSubscriberModal, SubscriptionModal,
    ProbesCard, ProtocolBadge, SyncOperations, Workspace, Traffic } = views);
}
