import { adminApi } from './admin';
import { profileApi } from '#profile/index';
import { pluginsApi } from './plugins';
import { serversApi } from './servers';
import { uptimeApi } from './uptime';

export { clearToken, getToken, setToken } from './client';

export const api = {
  ...serversApi,
  ...profileApi,
  ...adminApi,
  ...pluginsApi,
  ...uptimeApi,
};
