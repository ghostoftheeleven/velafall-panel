import { workerProfiles } from '../../extensions/workers';

export function workerProfile(id: string) {
  return Object.hasOwn(workerProfiles, id) ? workerProfiles[id as keyof typeof workerProfiles] : undefined;
}

export const workerManagement = true;
