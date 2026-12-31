import * as providers from '../../extensions/vpn/providers';
import { vpnApi } from '../../extensions/vpn/api';
import { subscribersApi } from '../../extensions/vpn/subscribers';
import { bridgesApi } from '../../api/bridges';

export type * from '../../extensions/vpn/types';
export type { SyncJob } from '../../extensions/vpn/api';
export const profileApi = { ...vpnApi, ...subscribersApi, ...bridgesApi };
export const profile = providers;
