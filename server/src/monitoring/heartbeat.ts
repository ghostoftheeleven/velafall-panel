// An agent can still be on the previous (up to 60 s) schedule until the revision is acknowledged.
type Heartbeat = {
  last_seen?: unknown;
  interval_seconds?: unknown;
  desired_revision?: unknown;
  applied_revision?: unknown;
};

export function heartbeatOnline(host: Heartbeat, now = Date.now()) {
  const age = now - Date.parse(String(host.last_seen));
  const interval = host.desired_revision === host.applied_revision ? Number(host.interval_seconds) : 60;
  return Number.isFinite(age) && age >= -60_000 && age < (10 + 3 * interval) * 1000;
}
