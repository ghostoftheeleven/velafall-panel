// Explicit imports for ABI 1. Only a pinned official module with the required grants may receive these.
import * as dep0 from '../db/index.js';
import dep1 from 'express';
import * as dep2 from '../middleware/auth.middleware.js';
import * as dep3 from '../middleware/migration-guard.js';
import * as dep4 from '../middleware/rate-limit.js';
import dep5 from 'qrcode';
import * as dep6 from '../routes/server-data.js';
import * as dep7 from '../services/activity.js';
import * as dep8 from '../services/agent-tasks.js';
import * as dep9 from '../services/cloudflare-panel.service.js';
import * as dep10 from '../services/event.service.js';
import * as dep11 from '../services/globalping.service.js';
import * as dep12 from '../services/live.service.js';
import * as dep13 from '../services/migration.service.js';
import * as dep14 from '../services/notification.service.js';
import * as dep15 from '../services/plugin-runtime.service.js';
import * as dep16 from '../services/provision-queue.js';
import * as dep17 from '../services/secrets.service.js';
import * as dep18 from '../services/server-credentials.js';
import * as dep19 from '../services/server-metrics.service.js';
import * as dep20 from '../services/settings-history.js';
import * as dep21 from '../services/ssh.service.js';
import * as dep22 from '../services/ssl.service.js';
import * as dep23 from '../services/version.service.js';
import * as dep24 from '../utils/cidr.js';
import * as dep25 from '../utils/http.js';
import * as dep26 from '../utils/names.js';
import * as dep27 from '../utils/net.js';
import * as dep28 from '../utils/server-health.js';

export const moduleHost = Object.freeze({
  "db/index": dep0,
  "express": dep1,
  "middleware/auth.middleware": dep2,
  "middleware/migration-guard": dep3,
  "middleware/rate-limit": dep4,
  "qrcode": dep5,
  "routes/server-data": dep6,
  "services/activity": dep7,
  "services/agent-tasks": dep8,
  "services/cloudflare-panel.service": dep9,
  "services/event.service": dep10,
  "services/globalping.service": dep11,
  "services/live.service": dep12,
  "services/migration.service": dep13,
  "services/notification.service": dep14,
  "services/plugin-runtime.service": dep15,
  "services/provision-queue": dep16,
  "services/secrets.service": dep17,
  "services/server-credentials": dep18,
  "services/server-metrics.service": dep19,
  "services/settings-history": dep20,
  "services/ssh.service": dep21,
  "services/ssl.service": dep22,
  "services/version.service": dep23,
  "utils/cidr": dep24,
  "utils/http": dep25,
  "utils/names": dep26,
  "utils/net": dep27,
  "utils/server-health": dep28,
});
