import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Scheduler } from '../src/services/scheduler.js';
import { hasActivity } from '../src/services/activity.js';

describe('Планировщик панели', () => {
  let paused: boolean;
  let scheduler: Scheduler;

  beforeEach(() => {
    vi.useFakeTimers();
    paused = false;
    scheduler = new Scheduler(() => paused);
  });

  afterEach(() => {
    scheduler.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('отсчитывает задержку от завершения, переживает паузу и ошибку', async () => {
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {});
    let finish!: () => void;
    const slow = new Promise<void>(resolve => { finish = resolve; });
    const task = vi.fn<() => Promise<void>>().mockReturnValueOnce(slow).mockRejectedValueOnce(new Error('тест')).mockResolvedValue(undefined);
    scheduler.loop(10, 20, 'опрос', task);
    await vi.advanceTimersByTimeAsync(100);
    expect(task).toHaveBeenCalledTimes(1);
    expect(hasActivity()).toBe(true);
    finish();
    await vi.advanceTimersByTimeAsync(19);
    expect(hasActivity()).toBe(false);
    expect(task).toHaveBeenCalledTimes(1);
    paused = true;
    await vi.advanceTimersByTimeAsync(1);
    expect(task).toHaveBeenCalledTimes(1);
    paused = false;
    await vi.advanceTimersByTimeAsync(40);
    expect(task).toHaveBeenCalledTimes(3);
    expect(failed).toHaveBeenCalledWith('опрос', expect.any(Error));
  });

  it('фиксированный период отсчитывается от старта, первый запуск не сдвигает его', async () => {
    const work = vi.fn(async () => {});
    scheduler.every(50, 'обновление', work, 10);
    await vi.advanceTimersByTimeAsync(49);
    expect(work).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(work).toHaveBeenCalledTimes(2);
    paused = true;
    await vi.advanceTimersByTimeAsync(50);
    expect(work).toHaveBeenCalledTimes(2);
    paused = false;
    await vi.advanceTimersByTimeAsync(50);
    expect(work).toHaveBeenCalledTimes(3);
  });

  it('сохраняет источник ошибки и при первом запуске, и по расписанию', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    scheduler.every(20, '[IP]', async () => { throw new Error('test'); }, 5);
    await vi.advanceTimersByTimeAsync(20);
    expect(log.mock.calls.map(([label]) => label)).toEqual(['[IP]', '[IP]']);
  });

  it('после stop не оставляет таймеров и не перезапускает завершившуюся задачу', async () => {
    let release!: () => void;
    const work = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    scheduler.loop(5, 10, 'цикл', work);
    scheduler.every(10, 'период', work, 8);
    scheduler.after(work, 9);
    await vi.advanceTimersByTimeAsync(5);
    scheduler.stop();
    expect(hasActivity()).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(20);
    expect(hasActivity()).toBe(false);
    expect(work).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
