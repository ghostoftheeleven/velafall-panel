import { trackActivity } from './activity.js';

type Work = () => Promise<unknown>;

/** Таймеры принадлежат одному запуску панели. Работа в процессе учитывается до завершения. */
export class Scheduler {
  private readonly timeouts = new Set<NodeJS.Timeout>();
  private readonly intervals = new Set<NodeJS.Timeout>();
  private closed = false;

  constructor(private readonly paused: () => boolean) {}

  get stopped() {
    return this.closed;
  }

  stop() {
    this.closed = true;
    for (const timer of this.timeouts) clearTimeout(timer);
    for (const timer of this.intervals) clearInterval(timer);
    this.timeouts.clear();
    this.intervals.clear();
  }

  // Расширения сами переносят следующий запуск в finally, даже пока панель на паузе.
  readonly after = (work: Work, delay: number, label = '[BACKGROUND]') => {
    if (this.closed) return;
    const timer = setTimeout(() => {
      this.timeouts.delete(timer);
      if (!this.closed) void trackActivity(work).catch(err => console.error(label, err));
    }, delay);
    this.timeouts.add(timer);
  };

  /** Следующий запуск через period после завершения предыдущего, без пересечений. */
  loop(first: number, period: number, label: string, work: Work) {
    const tick = async () => {
      try {
        if (!this.paused()) await work();
      } catch (err) {
        console.error(label, err);
      } finally {
        this.after(tick, period);
      }
    };
    this.after(tick, first, label);
  }

  /** Отсчёт от старта панели, независимо от длительности работы. */
  every(period: number, label: string, work: Work, first?: number) {
    if (this.closed) return;
    const tick = async () => {
      if (!this.paused()) await work();
    };
    if (first !== undefined) this.after(tick, first, label);
    this.intervals.add(setInterval(() => {
      if (!this.closed) void trackActivity(tick).catch(err => console.error(label, err));
    }, period));
  }
}
