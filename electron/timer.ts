import * as db from './db';
import type { TimerState } from '../shared/types';
import { logicalDayStr } from '../shared/logicalDay';

function todayStr(): string {
  return logicalDayStr();
}

const FLUSH_INTERVAL_MS = 15_000;

export class TimerEngine {
  private status: 'idle' | 'running' | 'paused' = 'idle';
  private activeProjectId: number | null = null;
  private sessionStartedAt: number | null = null;
  private accumulatedSecondsToday = 0;
  private currentDate = todayStr();
  private finishedOn: string | null = db.getFinishedOn();
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private onUpdate: (state: TimerState) => void;
  // The currently-open `sessions` row (informational; see db.ts table comment). Null whenever
  // nothing is running.
  private openSessionId: number | null = null;
  // Logical day the in-flight seconds were committed to by the most recent pause(). Every idle
  // window AttentionMonitor offers to discard ends at a pause, so this is where that window lives
  // even if the timer has rolled over to a new day since (e.g. banked at 03:55, answered at 09:00).
  private lastPauseDate: string | null = null;

  constructor(opts: { onUpdate: (state: TimerState) => void }) {
    this.onUpdate = opts.onUpdate;
    this.clearFinishedIfNewWorkday(); // drop a stale "finished" left over from a previous work day
    this.flushTimer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
  }

  private setFinishedOn(date: string | null) {
    if (this.finishedOn === date) return;
    this.finishedOn = date;
    db.setFinishedOn(date);
  }

  // "Finished for today" survives non-working days (weekend, bank holidays, per workingDays
  // settings) but clears as soon as a working day arrives, so Monday starts unchecked.
  private clearFinishedIfNewWorkday() {
    if (this.finishedOn !== null && this.finishedOn !== this.currentDate && db.isWorkingDay(this.currentDate)) {
      this.setFinishedOn(null);
    }
  }

  private rolloverDayIfNeeded() {
    const today = todayStr();
    if (today !== this.currentDate) {
      this.commitElapsed(); // bank in-flight seconds to the old date and close out its session
      this.currentDate = today;
      this.accumulatedSecondsToday = 0;
      this.clearFinishedIfNewWorkday();
      if (this.status === 'running' && this.activeProjectId !== null) {
        const ts = new Date().toISOString();
        this.openSessionId = db.insertSession(this.currentDate, this.activeProjectId, ts, ts);
      }
      this.emit();
    }
  }

  private liveElapsedSeconds(): number {
    if (this.status !== 'running' || this.sessionStartedAt === null) return 0;
    return (Date.now() - this.sessionStartedAt) / 1000;
  }

  private committedSecondsFor(projectId: number): number {
    const minutes = db.getDailyEntries(this.currentDate).find((e) => e.projectId === projectId)?.durationMinutes ?? 0;
    return minutes * 60;
  }

  /** Re-baseline the running total for a project after its stored time was changed directly (e.g. a manual edit),
   * so the live display doesn't drift from what's actually in the database. */
  resyncProjectTotal(projectId: number) {
    if (this.activeProjectId !== projectId) return;
    this.accumulatedSecondsToday = this.committedSecondsFor(projectId);
    if (this.status === 'running') this.sessionStartedAt = Date.now();
    this.emit();
  }

  /** Public: force-persist the active project's in-flight session time to the DB before an external edit,
   * so a relative delta lands on an up-to-date base instead of a value up to FLUSH_INTERVAL_MS stale. */
  flushActive() {
    this.flush();
  }

  private flush() {
    try {
      this.rolloverDayIfNeeded();
      this.commitElapsed();
    } catch (err) {
      console.error('TimerEngine.flush failed:', err);
    }
  }

  // Persist in-flight session seconds to the DB against currentDate. Separate from flush() so the
  // day rollover can bank against the old date without flush→rollover→flush mutual recursion.
  private commitElapsed() {
    if (this.status === 'running' && this.activeProjectId !== null && this.sessionStartedAt !== null) {
      if (!db.getProject(this.activeProjectId)) {
        // The active project was deleted from under the timer (e.g. in another window) — stop cleanly.
        this.status = 'idle';
        this.activeProjectId = null;
        this.sessionStartedAt = null;
        this.openSessionId = null;
        this.emit();
        return;
      }
      const elapsed = this.liveElapsedSeconds();
      db.addTimeToProject(this.currentDate, this.activeProjectId, elapsed / 60, 'timer');
      this.accumulatedSecondsToday += elapsed;
      this.sessionStartedAt = Date.now();
      if (this.openSessionId !== null) db.touchSessionEnd(this.openSessionId, new Date().toISOString());
    }
  }

  getLastPauseDate(): string | null {
    return this.lastPauseDate;
  }

  /** Remove idle seconds that were banked to a project (e.g. the user was away, not in a meeting).
   * `date` is the logical day the window was banked to; it defaults to the day the last pause
   * committed to (every discarded window ends at a pause), falling back to the current day. */
  discardSeconds(projectId: number, seconds: number, date: string = this.lastPauseDate ?? this.currentDate) {
    db.addTimeToProject(date, projectId, -seconds / 60, 'timer');
    // Never trim the currently-open session — after an escalated-idle pause/resume it's a fresh,
    // still-running row that just happens to be newest, not part of the banked window being discarded.
    db.trimSessionSeconds(date, projectId, seconds, this.openSessionId);
    if (date === this.currentDate && this.activeProjectId === projectId) {
      this.accumulatedSecondsToday = this.committedSecondsFor(projectId);
      this.emit();
    }
  }

  private todayTotalSeconds(): number {
    return db.getDailyTotalMinutes(this.currentDate) * 60 + this.liveElapsedSeconds();
  }

  getState(): TimerState {
    return {
      status: this.status,
      activeProjectId: this.activeProjectId,
      sessionStartedAt: this.sessionStartedAt,
      accumulatedSecondsToday: this.accumulatedSecondsToday,
      todayTotalSeconds: this.todayTotalSeconds(),
      finishedForToday: this.finishedOn !== null,
    };
  }

  private emit() {
    this.onUpdate(this.getState());
  }

  start(projectId: number) {
    if (!db.getProject(projectId)) return;
    this.rolloverDayIfNeeded();
    db.recordDayFirstStartIfNeeded(this.currentDate);
    this.setFinishedOn(null);
    this.activeProjectId = projectId;
    this.status = 'running';
    this.sessionStartedAt = Date.now();
    this.accumulatedSecondsToday = this.committedSecondsFor(projectId);
    const ts = new Date().toISOString();
    this.openSessionId = db.insertSession(this.currentDate, projectId, ts, ts);
    this.emit();
  }

  pause() {
    if (this.status !== 'running') return;
    // Capture before flush(): a rollover inside it banks the in-flight seconds to the old day.
    this.lastPauseDate = this.currentDate;
    this.flush();
    this.status = 'paused';
    this.sessionStartedAt = null;
    this.openSessionId = null;
    this.emit();
  }

  resume() {
    if (this.status !== 'paused' || this.activeProjectId === null) return;
    this.rolloverDayIfNeeded();
    this.status = 'running';
    this.sessionStartedAt = Date.now();
    const ts = new Date().toISOString();
    this.openSessionId = db.insertSession(this.currentDate, this.activeProjectId, ts, ts);
    this.emit();
  }

  /** Clear "finished for today" without starting a timer — the plain inverse of stop(), so the
   * checkbox is a real toggle. Stays idle; the user starts a project when they're ready. */
  unfinish() {
    this.setFinishedOn(null);
    this.emit();
  }

  /** End the work session entirely (not just a pause) — no active project, so idle/resume/break
   * monitoring has nothing to nag about. Starting a new project is how the user "un-stops". */
  stop() {
    this.rolloverDayIfNeeded();
    this.setFinishedOn(this.currentDate);
    if (this.status !== 'idle') {
      this.flush();
      this.status = 'idle';
      this.activeProjectId = null;
      this.sessionStartedAt = null;
      this.openSessionId = null;
    }
    this.emit();
  }

  stopIfActiveProjectMissing() {
    if (this.activeProjectId !== null && !db.getProject(this.activeProjectId)) {
      this.status = 'idle';
      this.activeProjectId = null;
      this.sessionStartedAt = null;
      this.openSessionId = null;
      this.emit();
    }
  }

  switchProject(projectId: number) {
    if (!db.getProject(projectId)) return;
    if (this.status === 'running') this.flush();
    this.rolloverDayIfNeeded();
    db.recordDayFirstStartIfNeeded(this.currentDate);
    this.setFinishedOn(null);
    this.activeProjectId = projectId;
    this.status = 'running';
    this.sessionStartedAt = Date.now();
    this.accumulatedSecondsToday = this.committedSecondsFor(projectId);
    const ts = new Date().toISOString();
    this.openSessionId = db.insertSession(this.currentDate, projectId, ts, ts);
    this.emit();
  }

  dispose() {
    if (this.flushTimer) clearInterval(this.flushTimer);
  }
}
