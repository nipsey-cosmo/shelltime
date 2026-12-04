// Regression tests for electron/calendarMonitor.ts: cancelled events / occurrences are not busy, and a
// slow or failing fetch can't leave another feed's blocks behind. Each pins a defect found in the v0.7.4 review.
// Run: node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/review-calendar.test.mts

import assert from 'node:assert/strict';

const RealDate = Date;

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

// ================================================================ calendarMonitor.ts

let cal: typeof import('../electron/calendarMonitor.ts') | null = null;
try {
  cal = await import('../electron/calendarMonitor.ts');
} catch (err) {
  failures.push({ name: 'calendarMonitor could not be loaded (npm install node-ical?)', err });
}

if (cal) {
  const { computeBusyIntervals, CalendarMonitor } = cal;
  const ISO = (s: string) => new RealDate(s).getTime();
  const busyAt = (ivs: { startMs: number; endMs: number }[], at: number) => ivs.some((b) => at >= b.startMs && at < b.endMs);

  await t('calendar: a STATUS:CANCELLED event is not busy', () => {
    const ics = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test//EN
BEGIN:VEVENT
UID:cancelled@test
DTSTAMP:20260701T000000Z
DTSTART:20260710T100000Z
DTEND:20260710T110000Z
STATUS:CANCELLED
SUMMARY:Cancelled meeting
END:VEVENT
END:VCALENDAR`;
    const ivs = computeBusyIntervals(ics, ISO('2026-07-09T00:00:00Z'), ISO('2026-07-11T00:00:00Z'));
    assert.equal(busyAt(ivs, ISO('2026-07-10T10:30:00Z')), false);
  });

  await t('calendar: a cancelled occurrence of a recurring meeting (RECURRENCE-ID + STATUS:CANCELLED) is not busy', () => {
    const ics = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test//EN
BEGIN:VEVENT
UID:daily@test
DTSTAMP:20260701T000000Z
DTSTART:20260706T090000Z
DTEND:20260706T093000Z
RRULE:FREQ=DAILY;COUNT=10
SUMMARY:Daily standup
END:VEVENT
BEGIN:VEVENT
UID:daily@test
RECURRENCE-ID:20260708T090000Z
DTSTAMP:20260701T000000Z
DTSTART:20260708T090000Z
DTEND:20260708T093000Z
STATUS:CANCELLED
SUMMARY:Daily standup
END:VEVENT
END:VCALENDAR`;
    const ivs = computeBusyIntervals(ics, ISO('2026-07-07T00:00:00Z'), ISO('2026-07-09T00:00:00Z'));
    assert.equal(busyAt(ivs, ISO('2026-07-07T09:15:00Z')), true, 'sanity: an uncancelled occurrence is busy');
    assert.equal(busyAt(ivs, ISO('2026-07-08T09:15:00Z')), false, 'cancelled occurrence still reported busy');
  });

  await t('calendar: a slow fetch that finishes after the URL was cleared does not resurrect busy blocks', async () => {
    const ics = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test//EN
BEGIN:VEVENT
UID:m@test
DTSTAMP:20260701T000000Z
DTSTART:20260710T100000Z
DTEND:20260710T110000Z
SUMMARY:Meeting
END:VEVENT
END:VCALENDAR`;
    let url = 'https://example.test/a.ics';
    let release: () => void = () => {};
    const monitor = new CalendarMonitor(() => url, {
      fetchIcs: () => new Promise<string>((r) => (release = () => r(ics))),
      now: () => ISO('2026-07-10T10:30:00Z'),
    });
    const inFlight = monitor.refresh(); // periodic refresh, slow network
    url = ''; // user turns the calendar feature off -> settings:update calls refresh()
    await monitor.refresh();
    assert.equal(monitor.isBusy(ISO('2026-07-10T10:30:00Z')), false);
    release();
    await inFlight;
    assert.equal(monitor.isBusy(ISO('2026-07-10T10:30:00Z')), false, 'stale fetch from the old URL overwrote the cleared state');
  });

  await t('calendar: switching to a different URL whose fetch fails drops the old calendar\'s busy blocks', async () => {
    const ics = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test//EN
BEGIN:VEVENT
UID:m@test
DTSTAMP:20260701T000000Z
DTSTART:20260710T100000Z
DTEND:20260710T110000Z
SUMMARY:Meeting
END:VEVENT
END:VCALENDAR`;
    let url = 'https://example.test/a.ics';
    const monitor = new CalendarMonitor(() => url, {
      fetchIcs: async (u: string) => {
        if (u.endsWith('a.ics')) return ics;
        throw new Error('boom');
      },
      now: () => ISO('2026-07-10T10:30:00Z'),
      onFetchError: () => {},
    });
    await monitor.refresh();
    assert.equal(monitor.isBusy(ISO('2026-07-10T10:30:00Z')), true, 'sanity: old feed is busy');
    url = 'https://example.test/b.ics';
    await monitor.refresh();
    assert.equal(monitor.isBusy(ISO('2026-07-10T10:30:00Z')), false, 'old calendar blocks kept after switching to a failing feed');
  });
}

// ---------------------------------------------------------------- summary

console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log('  FAIL:', f.name);
if (failures.length) process.exit(1);
