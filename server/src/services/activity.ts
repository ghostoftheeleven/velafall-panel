// Перенос ждёт записи, включая промежутки между двумя вызовами SSH.
// Остановка дополнительно ждёт ответы HTTP и чтения, даже если клиент уже отключился.
type Scope = 'write' | 'shutdown';
const active = { write: 0, shutdown: 0 };
export function beginActivity(scope: Scope = 'write'): () => void {
  active[scope]++;
  let done = false;
  return () => {
    if (!done) active[scope]--;
    done = true;
  };
}

export async function trackActivity<T>(work: () => Promise<T>, scope: Scope = 'write'): Promise<T> {
  const release = beginActivity(scope);
  try {
    return await work();
  } finally {
    release();
  }
}

export function hasActivity(scope: Scope = 'write'): boolean {
  return active.write > 0 || (scope === 'shutdown' && active.shutdown > 0);
}
