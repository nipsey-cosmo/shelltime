// Regression tests for the idle / resume / break prompt logic in electron/attentionMonitor.ts and the
// idle-discard path in electron/timer.ts. Each test pins a logic defect found in the v0.7.4 review.
// Run: node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/review-attention-timer.test.mts
// Not part of `npm test`: needs Node >= 22.15 (module.registerHooks).
//
// Tests are independent: failures are collected and all reported, exit code is non-zero if any fail.
// TimerEngine imports ./db (better-sqlite3); a module hook swaps that import for an in-memory fake
// so the real engine runs under plain Node.

// Pin the zone first so local-time maths (logical day, DST) is deterministic on any machine.
process.env.TZ = 'Europe/London';

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import {
  AttentionMonitor,
  type TimerEngineLike,
  type TimerStateLike,
  type PowerMonitorLike,
  type AttentionSettingsLike,
} from '../electron/attentionMonitor.ts';

// ---------------------------------------------------------------- runner

const failures: { name: string; err: unknown }[] = [];
let passed = 0;
async function t(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log('ok  ', name);
  } catch (err) {
    failures.push({ name, err });
    console.error('FAIL', name);
    console.error('     ', err instanceof Error ? err.message.split('\n').join('\n      ') : err);
  }
}

// ---------------------------------------------------------------- fake db for TimerEngine

interface FakeDb {
  minutes(date: string, projectId: number): number;
  [k: string]: any;
}

function makeFakeDb(): FakeDb {
  const entries = new Map<string, Map<number, number>>();
  const projects = new Set([1, 2]);
  let finishedOn: string | null = null;
  let nextSessionId = 1;
  const day = (d: string) => {
    if (!entries.has(d)) entries.set(d, new Map());
    return entries.get(d)!;
  };
  return {
    minutes: (date: string, projectId: number) => entries.get(date)?.get(projectId) ?? 0,
    getFinishedOn: () => finishedOn,
    setFinishedOn: (d: string | null) => {
      finishedOn = d;
    },
    isWorkingDay: () => true,
    getProject: (id: number) => (projects.has(id) ? { id } : null),
    getDailyEntries: (date: string) =>
      [...day(date)].map(([projectId, durationMinutes]) => ({ projectId, durationMinutes })),
    getDailyTotalMinutes: (date: string) => [...day(date).values()].reduce((a, b) => a + b, 0),
    // Mirrors db.addTimeToProject → setDailyEntry: clamps at 0.
    addTimeToProject: (date: string, projectId: number, delta: number) => {
      const v = Math.max(0, (day(date).get(projectId) ?? 0) + delta);
      if (v === 0) day(date).delete(projectId);
      else day(date).set(projectId, v);
    },
    recordDayFirstStartIfNeeded: () => {},
    insertSession: () => nextSessionId++,
    touchSessionEnd: () => {},
    trimSessionSeconds: () => {},
  };
}

(globalThis as any).__reviewFakeDb = makeFakeDb();
const DB_EXPORTS = [
  'getFinishedOn',
  'setFinishedOn',
  'isWorkingDay',
  'getProject',
  'getDailyEntries',
  'getDailyTotalMinutes',
  'addTimeToProject',
  'recordDayFirstStartIfNeeded',
  'insertSession',
  'touchSessionEnd',
  'trimSessionSeconds',
];
const DB_MOCK_URL =
  'data:text/javascript,' +
  encodeURIComponent(DB_EXPORTS.map((n) => `export const ${n} = (...a) => globalThis.__reviewFakeDb.${n}(...a);`).join('\n'));

registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL ?? '';
    if (parent.endsWith('/electron/timer.ts')) {
      if (specifier === './db') return { url: DB_MOCK_URL, shortCircuit: true };
      if (specifier === '../shared/logicalDay') return { url: new URL('../shared/logicalDay.ts', parent).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const { TimerEngine } = await import('../electron/timer.ts');

// Fake wall clock for TimerEngine (it reads Date.now() and new Date()).
const RealDate = Date;
let fakeNow = 0;
class FakeDate extends RealDate {
  constructor(...args: any[]) {
    if (args.length === 0) super(fakeNow);
    else super(...(args as [any]));
  }
  static now() {
    return fakeNow;
  }
}

async function withTimer(fn: (engine: any, db: FakeDb) => void) {
  const db = makeFakeDb();
  (globalThis as any).__reviewFakeDb = db;
  (globalThis as any).Date = FakeDate;
  let engine: any = null;
  try {
    engine = new TimerEngine({ onUpdate: () => {} });
    fn(engine, db);
  } finally {
    engine?.dispose();
    (globalThis as any).Date = RealDate;
  }
}

const local = (y: number, mo: number, d: number, h: number, mi = 0) => new RealDate(y, mo - 1, d, h, mi).getTime();
const MIN = 60 * 1000;

// ---------------------------------------------------------------- AttentionMonitor harness (same fakes as attentionMonitor.test.mts)

class FakeTimer implements TimerEngineLike {
  status: TimerStateLike['status'] = 'running';
  activeProjectId: number | null = 1;
  pauseCalls = 0;
  resumeCalls = 0;
  // Logical day the fake timer is currently booking to; tests flip it to simulate the 04:00 rollover.
  date = '2026-12-03';
  lastPauseDate: string | null = null;
  discarded: { projectId: number; seconds: number; date?: string }[] = [];
  getState(): TimerStateLike {
    return { status: this.status, activeProjectId: this.activeProjectId };
  }
  getLastPauseDate() {
    return this.lastPauseDate;
  }
  pause() {
    this.pauseCalls++;
    if (this.status === 'running') {
      this.status = 'paused';
      this.lastPauseDate = this.date;
    }
  }
  resume() {
    this.resumeCalls++;
    if (this.status === 'paused') this.status = 'running';
  }
  discardSeconds(projectId: number, seconds: number, date?: string) {
    this.discarded.push({ projectId, seconds, date });
  }
}

class FakePowerMonitor implements PowerMonitorLike {
  idleTime = 0;
  private listeners: Record<'suspend' | 'lock-screen', (() => void)[]> = { suspend: [], 'lock-screen': [] };
  getSystemIdleTime() {
    return this.idleTime;
  }
  on(event: 'suspend' | 'lock-screen', cb: () => void) {
    this.listeners[event].push(cb);
  }
  fire(event: 'suspend' | 'lock-screen') {
    for (const cb of this.listeners[event]) cb();
  }
}

class FakeCalendar {
  private block: { startMs: number; endMs: number } | null = null;
  setBusy(block: { startMs: number; endMs: number } | null) {
    this.block = block;
  }
  isBusy(atMs: number) {
    return this.currentBusyBlock(atMs) !== null;
  }
  currentBusyBlock(atMs: number) {
    return this.block && atMs >= this.block.startMs && atMs < this.block.endMs ? this.block : null;
  }
}

function makeHarness(over: Partial<AttentionSettingsLike> = {}, calendar?: FakeCalendar) {
  const timer = new FakeTimer();
  const power = new FakePowerMonitor();
  let clock = 0;
  let open = 0;
  let maxOpen = 0;
  const bump = () => {
    open++;
    maxOpen = Math.max(maxOpen, open);
  };
  const monitor = new AttentionMonitor(
    timer,
    {
      onIdlePrompt: bump,
      onIdleResolved: () => open--,
      onResumePrompt: bump,
      onResumeResolved: () => open--,
      onBreakPrompt: bump,
      onBreakDismissed: () => open--,
      onMeetingPrompt: () => {},
      onMeetingDismissed: () => {},
      onStateChange: () => {},
    },
    {
      getSettings: () => ({ idlePromptMinutes: 10, idleResumeMode: 'prompt', breakIntervalMinutes: 60, grindMode: false, ...over }),
      powerMonitor: power,
      now: () => clock,
      autoStart: false,
      calendar,
    }
  );
  monitor.notifyManualStart();
  return {
    monitor,
    timer,
    power,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    openPrompts: () => open,
    maxOpenPrompts: () => maxOpen,
    // Simulate the user coming back after being away: arm (idle >= 15s), then fresh input.
    returnToKeyboard() {
      power.idleTime = 20;
      monitor.tick();
      power.idleTime = 0;
      monitor.tick();
    },
  };
}

// ================================================================ timer.ts

await t('timer: discarding an idle window banked before the 04:00 rollover removes it from the day it was banked to', () =>
  withTimer((engine, db) => {
    // Late night: logical day 2026-12-03 runs until 04:00 on Dec 4.
    fakeNow = local(2026, 12, 4, 3, 0);
    engine.start(1);
    fakeNow = local(2026, 12, 4, 3, 55); // idle since 03:35, prompt escalated at 03:55 -> pause
    engine.pause();
    assert.equal(Math.round(db.minutes('2026-12-03', 1)), 55);

    fakeNow = local(2026, 12, 4, 9, 0); // back next morning: resume rolls the timer to 2026-12-04
    engine.resume();
    fakeNow = local(2026, 12, 4, 9, 5);
    engine.flushActive(); // 5 real minutes on the new day

    // The banked prompt (03:35-03:55, 1200 s) is answered "Discard" — AttentionMonitor calls:
    engine.discardSeconds(1, 1200);

    assert.equal(
      Math.round(db.minutes('2026-12-03', 1)),
      35,
      `idle 20 min should come off 2026-12-03 (where it was banked); it still has ${db.minutes('2026-12-03', 1).toFixed(1)} min`
    );
    assert.equal(
      Math.round(db.minutes('2026-12-04', 1)),
      5,
      `genuine work on 2026-12-04 must be untouched; it now has ${db.minutes('2026-12-04', 1).toFixed(1)} min`
    );
  })
);

// ================================================================ attentionMonitor.ts

await t('attention: Discard on a resume prompt left open across a lock only removes the seconds that were actually tracked', () => {
  const h = makeHarness({ idleResumeMode: 'prompt' });
  h.power.fire('lock-screen'); // plain away, nothing banked
  h.advance(30 * MIN);
  h.returnToKeyboard(); // timer resumes, resume trial prompt opens
  assert.equal(h.timer.status, 'running');

  h.advance(60 * 1000); // 60 s tracked in the trial
  h.power.fire('lock-screen'); // user locks again without answering -> timer paused
  assert.equal(h.timer.status, 'paused');
  h.advance(60 * MIN); // lunch

  h.monitor.resolveResume(true); // finally clicks Discard on the still-open prompt
  const total = h.timer.discarded.reduce((s, d) => s + d.seconds, 0);
  assert.ok(total <= 61, `only ~60 s were tracked during the trial, but ${total} s were discarded (eats earlier work)`);
});

await t('attention: an idle prompt never opens on top of an unanswered resume prompt', () => {
  const h = makeHarness({ idleResumeMode: 'prompt', idlePromptMinutes: 10 });
  h.power.fire('lock-screen');
  h.advance(30 * MIN);
  h.returnToKeyboard(); // resume prompt open
  assert.equal(h.openPrompts(), 1);

  h.advance(10 * MIN); // user wanders off again without answering
  h.power.idleTime = 600;
  h.monitor.tick();
  assert.ok(h.maxOpenPrompts() <= 1, `expected at most one prompt, saw ${h.maxOpenPrompts()} (resume + idle)`);
});

await t('attention: Discard on a resume prompt after switching project does not charge the old project\'s seconds to the new one', () => {
  const h = makeHarness({ idleResumeMode: 'prompt' });
  h.power.fire('lock-screen');
  h.advance(30 * MIN);
  h.returnToKeyboard(); // trial starts on project 1
  h.advance(120 * 1000); // 120 s on project 1

  // main.ts timer:switch -> timer.switchProject(2); attention.notifySwitch(false)
  h.timer.activeProjectId = 2;
  h.monitor.notifySwitch(false);
  h.advance(10 * 1000); // 10 s on project 2

  h.monitor.resolveResume(true);
  const onP2 = h.timer.discarded.filter((d) => d.projectId === 2).reduce((s, d) => s + d.seconds, 0);
  assert.ok(onP2 <= 11, `project 2 only ran 10 s but ${onP2} s were discarded from it (project 1 keeps its 120 s)`);
});

await t('attention: answering a live idle prompt that opened over a still-open banked prompt leaves the monitor active (not stuck in idle_prompt)', () => {
  const h = makeHarness({ idleResumeMode: 'prompt', idlePromptMinutes: 10 });
  h.power.idleTime = 600;
  h.monitor.tick(); // live prompt
  h.advance(2 * MIN);
  h.power.fire('lock-screen'); // escalate: banked 720 s
  h.advance(60 * MIN);
  h.returnToKeyboard(); // resumed, banked prompt shown (state active)
  assert.equal(h.monitor.getState(), 'active');

  h.advance(10 * MIN); // ignores it, idles again
  h.power.idleTime = 600;
  h.monitor.tick(); // live idle prompt opens over the banked one
  assert.equal(h.monitor.getState(), 'idle_prompt');

  h.monitor.resolveIdle(false); // Keep
  assert.equal(h.monitor.getState(), 'active', 'state machine left in idle_prompt with no prompt open: idle/break detection is dead');
});

await t('attention: Discard on that live idle prompt removes the live idle window, not the older banked one', () => {
  const h = makeHarness({ idleResumeMode: 'prompt', idlePromptMinutes: 10 });
  h.power.idleTime = 600;
  h.monitor.tick();
  h.advance(2 * MIN);
  h.power.fire('lock-screen'); // banked 720 s (the window the user was NOT asked about last)
  h.advance(60 * MIN);
  h.returnToKeyboard();
  h.advance(10 * MIN);
  h.power.idleTime = 600;
  h.monitor.tick(); // live prompt: "idle 600 s"

  h.monitor.resolveIdle(true);
  assert.equal(h.timer.discarded.length, 1);
  assert.ok(
    Math.abs(h.timer.discarded[0].seconds - 600) < 2,
    `user discarded the live 600 s prompt, but ${h.timer.discarded[0].seconds} s (the stale banked window) were removed`
  );
});

await t('attention: an open idle prompt does not escalate to paused_away while the user is back at the keyboard', () => {
  const h = makeHarness({ idlePromptMinutes: 10 });
  h.power.idleTime = 600;
  h.monitor.tick(); // live prompt at t0
  h.advance(2 * MIN);
  h.power.idleTime = 0; // user is back and typing, has not clicked the prompt
  h.monitor.tick();
  h.advance(8 * MIN); // t0 + 10 min, still typing
  h.power.idleTime = 1;
  h.monitor.tick();
  assert.equal(h.timer.status, 'running', 'timer was paused "away" while the user was actively working');
});

await t('attention: an open idle prompt does not escalate (pause) during a calendar busy block', () => {
  const calendar = new FakeCalendar();
  const h = makeHarness({ idlePromptMinutes: 10 }, calendar);
  h.power.idleTime = 600;
  h.monitor.tick(); // prompt opens at t=0, before the meeting
  calendar.setBusy({ startMs: 1 * MIN, endMs: 61 * MIN }); // meeting starts a minute later
  for (let m = 1; m <= 10; m++) {
    h.advance(MIN);
    h.power.idleTime = 600 + m * 60;
    h.monitor.tick();
  }
  assert.equal(h.timer.status, 'running', 'meeting time counts as work, but the timer was paused mid-meeting');
});

await t('attention: stopping the timer dismisses an open break prompt', () => {
  const h = makeHarness({ idlePromptMinutes: 0, breakIntervalMinutes: 1 });
  for (let i = 0; i < 60; i++) h.monitor.tick();
  assert.equal(h.openPrompts(), 1); // break prompt up
  h.timer.status = 'idle';
  h.timer.activeProjectId = null;
  h.monitor.notifyStop();
  assert.equal(h.openPrompts(), 0, 'break prompt left open after Stop (overlay controls stay disabled)');
});

await t('attention: break prompt does not open while the banked idle prompt is still open', () => {
  const h = makeHarness({ idleResumeMode: 'prompt', idlePromptMinutes: 10, breakIntervalMinutes: 60 });
  for (let i = 0; i < 45 * 60; i++) h.monitor.tick(); // 45 min of work
  for (let s = 1; s <= 600; s++) {
    h.power.idleTime = s; // walk away; break clock keeps accruing until the idle prompt opens
    h.monitor.tick();
  }
  assert.equal(h.monitor.getState(), 'idle_prompt');
  h.power.fire('lock-screen'); // banked
  h.advance(60 * 1000); // short (<5 min) so the break clock is not reset
  h.returnToKeyboard(); // banked prompt shown
  for (let i = 0; i < 10 * 60; i++) h.monitor.tick();
  assert.ok(h.maxOpenPrompts() <= 1, `expected at most one prompt, saw ${h.maxOpenPrompts()} (banked idle + break)`);
});

// ---- edge cases introduced by the fixes above (green-phase additions)

await t('attention: Discard on a banked prompt targets the day the window was banked to, even if the timer paused again on the new day', () => {
  const h = makeHarness({ idleResumeMode: 'prompt', idlePromptMinutes: 10 });
  h.power.idleTime = 600;
  h.monitor.tick(); // live prompt on 2026-12-03 (late night)
  h.power.fire('lock-screen'); // escalates: window banked to 2026-12-03
  h.timer.date = '2026-12-04'; // 04:00 rollover while away
  h.advance(5 * 60 * MIN);
  h.returnToKeyboard(); // banked prompt shown on the new day
  h.timer.pause(); // user pauses manually before answering (main.ts: timer.pause(); notifyManualPause())
  h.monitor.notifyManualPause();
  h.monitor.resolveIdle(true);
  assert.equal(h.timer.discarded.length, 1);
  assert.equal(h.timer.discarded[0].date, '2026-12-03');
});

await t('attention: resume-trial Discard counts every tracked segment when the trial is paused and manually resumed', () => {
  const h = makeHarness({ idleResumeMode: 'prompt' });
  h.power.fire('lock-screen');
  h.advance(30 * MIN);
  h.returnToKeyboard(); // trial starts
  h.advance(60 * 1000); // 60 s tracked
  h.timer.pause();
  h.monitor.notifyManualPause();
  h.advance(20 * MIN); // paused, not tracked
  h.timer.resume();
  h.monitor.notifyManualResume();
  h.advance(30 * 1000); // 30 s tracked
  h.monitor.resolveResume(true);
  const total = h.timer.discarded.reduce((s, d) => s + d.seconds, 0);
  assert.ok(Math.abs(total - 90) < 1, `expected the 90 s actually tracked, got ${total}`);
});

await t('attention: an idle prompt that outlived a meeting gets a fresh escalation window after the meeting ends', () => {
  const calendar = new FakeCalendar();
  const h = makeHarness({ idlePromptMinutes: 10 }, calendar);
  h.power.idleTime = 600;
  h.monitor.tick(); // prompt opens at t=0
  calendar.setBusy({ startMs: 1 * MIN, endMs: 31 * MIN });
  let idle = 600;
  const step = () => {
    h.advance(MIN);
    idle += 60;
    h.power.idleTime = idle;
    h.monitor.tick();
  };
  for (let m = 1; m <= 31; m++) step(); // through the meeting; first free tick at t=31 min
  assert.equal(h.timer.status, 'running', 'escalated on the first free tick after the meeting');
  for (let m = 32; m < 40; m++) step();
  assert.equal(h.timer.status, 'running', 'escalated before a full idle-prompt window had passed since the meeting ended');
  step(); // t=40 min: 10 min after the last busy tick (t=30), still idle
  assert.equal(h.monitor.getState(), 'paused_away');
  assert.equal(h.timer.status, 'paused');
});

await t('attention: a live idle prompt stays answerable for a short grace after the user returns, then closes as Keep', () => {
  const h = makeHarness({ idlePromptMinutes: 10 });
  h.power.idleTime = 600;
  h.monitor.tick(); // live prompt
  h.advance(2 * MIN);
  h.power.idleTime = 0; // user moves the mouse towards the overlay
  h.monitor.tick();
  h.advance(3000);
  h.power.idleTime = 2; // reading the prompt
  h.monitor.tick();
  assert.equal(h.openPrompts(), 1, 'prompt closed under the cursor before the user could click Discard');
  h.monitor.resolveIdle(true);
  assert.equal(h.timer.discarded.length, 1);

  const k = makeHarness({ idlePromptMinutes: 10 });
  k.power.idleTime = 600;
  k.monitor.tick();
  k.advance(2 * MIN);
  k.power.idleTime = 0;
  k.monitor.tick(); // back, ignores the prompt and keeps working
  k.advance(2 * MIN);
  k.monitor.tick();
  assert.equal(k.openPrompts(), 0, 'ignored prompt should close as Keep once the user has been back a while');
  assert.equal(k.monitor.getState(), 'active');
  assert.equal(k.timer.discarded.length, 0);
});

// ---------------------------------------------------------------- summary

console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log('  FAIL:', f.name);
if (failures.length) process.exit(1);
