import contract from '../../../../server/src/features/worker-contract.json';

const profiles: Record<string, { installer: string; input: string; protocol?: string }> = contract.profiles;

export function workerProfile(id: string) {
  return Object.hasOwn(profiles, id) ? profiles[id] : undefined;
}
export const workerManagement = true;
