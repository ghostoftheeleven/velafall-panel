// Adapter used only by the TypeScript integration tests. Production loads checked ESM assets.
import '../../src/features/official.js';
import { features } from '../../src/features/index.js';
import { create } from '../../src/extensions/vpn/module.js';

Object.assign(features, create());
