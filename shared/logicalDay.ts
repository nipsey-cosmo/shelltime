// The logical day boundary is 04:00, not midnight: work between 00:00 and 04:00 belongs to the
// previous day, so a late night doesn't book time to a calendar day that's about to start.
export function logicalDayStr(d: Date = new Date()): string {
  const back = d.getHours() < 4 ? 1 : 0;
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
}
