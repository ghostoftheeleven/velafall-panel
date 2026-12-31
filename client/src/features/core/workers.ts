// No local executor profiles are shipped in the core distribution.
const profiles = new Map<string, { installer: string; input: string; protocol?: string }>();
export function workerProfile(id: string) { return profiles.get(id); }

export const workerManagement = false;
