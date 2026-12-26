import { AsyncLocalStorage } from 'node:async_hooks';
import type { Response, NextFunction } from 'express';

type Context = { actor: string; ip?: string; active: boolean };
const requests = new AsyncLocalStorage<Context>();

// No request, session token, request body or API key is retained by timers.
export function withEventActor(actor: string, ip: string | undefined, res: Response, next: NextFunction) {
  const context = { actor, ip, active: true };
  const end = () => { context.active = false; };
  res.once('finish', end);
  res.once('close', end);
  return requests.run(context, next);
}

export function eventActor() {
  const context = requests.getStore();
  return context?.active ? context : undefined;
}
