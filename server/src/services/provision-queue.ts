// Все операции с одной нодой выполняются последовательно (с мостом — по ключу `bridge:<id>`)
const chains = new Map<number | string, Promise<unknown>>();
const pending = new Map<number | string, number>();

export function hasQueuedOperations(): boolean {
  return pending.size > 0;
}

/** Есть ли активная или ожидающая операция с этой нодой/мостом */
export function isExclusiveBusy(serverId: number | string): boolean {
  return (pending.get(serverId) ?? 0) > 0;
}

// A waiter must not occupy the chain: the active operation may itself need the agent.
export function afterExclusive(key: number | string, resume: () => void) {
  void chains.get(key)?.then(resume);
}

export function runExclusive<T>(serverId: number | string, fn: () => Promise<T>): Promise<T> {
  pending.set(serverId, (pending.get(serverId) ?? 0) + 1);
  const previous = chains.get(serverId) || Promise.resolve();
  const next = previous.catch(() => {}).then(fn);
  const tail = next.catch(() => {});
  chains.set(serverId, tail);
  const release = () => {
    const left = (pending.get(serverId) ?? 1) - 1;
    if (left > 0) pending.set(serverId, left);
    else pending.delete(serverId);
  };
  next.then(release, release);
  tail.then(() => {
    if (chains.get(serverId) === tail) chains.delete(serverId);
  });
  return next;
}

/**
 * Ожидает завершения активных операций в очереди нод и мостов (с ограничением по времени для graceful shutdown).
 */
export async function waitForActiveOperations(timeoutMs = 15000): Promise<void> {
  if (chains.size === 0) return;
  const active = Promise.allSettled(chains.values());
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      active,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Операции установки/обновления/удаления одного плагина выполняются последовательно */
export function runPluginExclusive<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
  return runExclusive(`plugin:${pluginId}`, fn);
}
