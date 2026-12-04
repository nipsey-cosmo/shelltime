// Review (red phase): failing tests for logic bugs found while reviewing electron/db.ts and its
// shared helpers. Run: node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/review-logical-day.test.mts
// Only DB-free logic is exercised here: better-sqlite3 is built for Electron (and db.ts also pulls
// in date-holidays), so db.ts itself can't be imported under plain node.
//
// The logical-day boundary is 04:00 *local wall-clock*. Pin the zone to the app's default region so
// the DST transitions below are deterministic. Inputs are built from UTC instants so only
// logicalDayStr's own local-time getters depend on TZ.
process.env.TZ = 'Europe/London';

import assert from 'node:assert/strict';
import { logicalDayStr } from '../shared/logicalDay.ts';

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

// Precondition: TZ must actually be applied, otherwise the DST tests prove nothing.
const tzApplied = new Date('2026-07-10T12:00:00Z').getHours() === 13 && new Date('2026-01-10T12:00:00Z').getHours() === 12;
if (!tzApplied) {
  console.error('SKIP: process.env.TZ=Europe/London was not honoured by this runtime; DST tests not meaningful.');
  process.exit(2);
}

// UK clocks go forward 2026-03-29 01:00 GMT -> 02:00 BST. 04:30 BST that morning is past the 04:00
// boundary, so it belongs to the 29th. logicalDayStr subtracts 4 *absolute* hours, landing on
// 23:30 GMT on the 28th, so the whole 04:00-05:00 local hour is booked to the previous day.
t('logicalDayStr: 04:30 local on the spring-forward day is the new logical day', () => {
  const d = new Date('2026-03-29T03:30:00Z'); // 04:30 BST
  assert.equal(d.getHours(), 4); // sanity: really 04:30 local
  assert.equal(logicalDayStr(d), '2026-03-29');
});

// UK clocks go back 2026-10-25 02:00 BST -> 01:00 GMT. 03:30 GMT that morning is before 04:00, so it
// still belongs to the 24th. Subtracting 4 absolute hours lands on 00:30 BST on the 25th, so the
// 03:00-04:00 local hour rolls the logical day an hour early.
t('logicalDayStr: 03:30 local on the fall-back day is still the previous logical day', () => {
  const d = new Date('2026-10-25T03:30:00Z'); // 03:30 GMT
  assert.equal(d.getHours(), 3); // sanity: really 03:30 local
  assert.equal(logicalDayStr(d), '2026-10-24');
});

if (failures.length) {
  console.error(`\n${failures.length} failing, ${passed} passing`);
  process.exit(1);
}
console.log(`ok - ${passed} review-db tests passed`);
