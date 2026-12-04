// DB-backed checks for session reallocation and idle-discard trimming in electron/db.ts.
// Run: node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/review-db-sessions.test.mts
// Not part of `npm test`. Needs node_modules installed, with better-sqlite3 built for plain Node
// (if it has been rebuilt for Electron, `npm rebuild better-sqlite3` first). db.ts has no Electron
// dependency: initDb just takes a directory, so each run uses a fresh temp database.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as db from '../electron/db.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelltime-test-'));
db.initDb(dir);

const failures: string[] = [];
let passed = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    passed++;
  } catch (e) {
    failures.push(name);
    console.error('FAIL:', name);
    console.error('  ', (e as Error).message.split('\n').join('\n   '));
  }
};

let codeSeq = 0;
const newProject = () => db.createProject({ code: `P${++codeSeq}`, name: `Project ${codeSeq}` }).id;
const at = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00.000Z`).toISOString();
const minutesFor = (date: string, projectId: number) =>
  db.getDailyEntries(date).find((e) => e.projectId === projectId)?.durationMinutes ?? 0;
const sessionsFor = (date: string) =>
  db.listSessionsForDate(date).map((s) => ({ projectId: s.projectId, startedAt: s.startedAt, endedAt: s.endedAt }));

t('reallocate moves no more than the old project has (total edited below the session)', () => {
  const date = '2026-01-05';
  const a = newProject();
  const b = newProject();
  const id = db.insertSession(date, a, at(date, '09:00'), at(date, '11:00')); // 120 min
  db.setDailyEntry(date, a, 60, 'manual'); // edited down to 60

  assert.equal(db.reallocateSessionSlice(id, at(date, '09:00'), at(date, '11:00'), b), true);
  assert.equal(minutesFor(date, a), 0);
  assert.equal(minutesFor(date, b), 60);
  assert.equal(db.getDailyTotalMinutes(date), 60); // day total unchanged, no time created
});

t('reallocate moves the full slice when the old project has enough', () => {
  const date = '2026-01-06';
  const a = newProject();
  const b = newProject();
  const id = db.insertSession(date, a, at(date, '09:00'), at(date, '11:00'));
  db.setDailyEntry(date, a, 200, 'timer');

  assert.equal(db.reallocateSessionSlice(id, at(date, '09:30'), at(date, '10:00'), b), true);
  assert.equal(minutesFor(date, a), 170);
  assert.equal(minutesFor(date, b), 30);
  assert.equal(db.getDailyTotalMinutes(date), 200);
});

t('reallocate to the same project splits the rows but leaves totals alone', () => {
  const date = '2026-01-07';
  const a = newProject();
  const id = db.insertSession(date, a, at(date, '09:00'), at(date, '11:00'));
  db.setDailyEntry(date, a, 60, 'timer');

  assert.equal(db.reallocateSessionSlice(id, at(date, '09:30'), at(date, '10:00'), a), true);
  const entry = db.getDailyEntries(date).find((e) => e.projectId === a)!;
  assert.equal(entry.durationMinutes, 60);
  assert.equal(entry.source, 'timer'); // not rewritten as a manual edit
  assert.deepEqual(sessionsFor(date), [
    { projectId: a, startedAt: at(date, '09:00'), endedAt: at(date, '09:30') },
    { projectId: a, startedAt: at(date, '09:30'), endedAt: at(date, '10:00') },
    { projectId: a, startedAt: at(date, '10:00'), endedAt: at(date, '11:00') },
  ]);
});

t('trimSessionSeconds trims the latest-ending session, not the highest id', () => {
  const date = '2026-01-08';
  const a = newProject();
  const b = newProject();
  const morning = db.insertSession(date, a, at(date, '09:00'), at(date, '10:00'));
  db.insertSession(date, a, at(date, '14:00'), at(date, '15:00'));
  db.setDailyEntry(date, a, 120, 'timer');
  // Interior split of the morning session inserts high-id rows carrying 09:xx times.
  db.reallocateSessionSlice(morning, at(date, '09:20'), at(date, '09:40'), b);

  db.trimSessionSeconds(date, a, 10 * 60);
  assert.deepEqual(sessionsFor(date), [
    { projectId: a, startedAt: at(date, '09:00'), endedAt: at(date, '09:20') },
    { projectId: b, startedAt: at(date, '09:20'), endedAt: at(date, '09:40') },
    { projectId: a, startedAt: at(date, '09:40'), endedAt: at(date, '10:00') }, // untouched
    { projectId: a, startedAt: at(date, '14:00'), endedAt: at(date, '14:50') }, // trimmed
  ]);
});

try {
  fs.rmSync(dir, { recursive: true, force: true });
} catch {
  // the DB handle is still open (db.ts has no close); on Windows the temp dir may be locked
}

if (failures.length) {
  console.error(`\n${failures.length} failing, ${passed} passing`);
  process.exit(1);
}
console.log(`ok - ${passed} review-db-sessions tests passed`);
