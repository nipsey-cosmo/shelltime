// Change notes shown once per version when the app opens. Newest first.
// Add a new entry (matching package.json's version) whenever there's something worth telling users.
export interface ChangelogEntry {
  version: string;
  highlights: string[];
}

export const CHANGELOG: ChangelogEntry[] = [
  {
    version: '0.7.5',
    highlights: [
      'Shelltime now updates itself: new versions download in the background and install when you restart or quit.',
      'The idle prompt no longer pauses the timer once you are back at the keyboard, or while your calendar shows you as busy.',
      'Discard on the resume prompt removes only the time the timer actually ran, and idle discards come off the correct day.',
      'Cancelled calendar meetings no longer count as busy, and the day still starts at 04:00 when the clocks change.',
      'Reassigning part of a running session no longer grows back or adds extra time.',
    ],
  },
  {
    version: '0.7.4',
    highlights: [
      'The auto-resume prompt now has simpler Keep / Discard buttons in both the modal and the overlay.',
    ],
  },
  {
    version: '0.7.3',
    highlights: [
      'Excel export now has separate Code and Project columns, and number cells no longer have a background fill.',
      'Day-number headers in the Excel export show plain numbers instead of 24:00, 48:00 ...',
      'PDF and print reports use the same Code and Project columns.',
    ],
  },
  {
    version: '0.7.2',
    highlights: [
      'New export setting to choose how times appear in reports and spreadsheets: hours and minutes (7:30), decimal hours (7.5), or comma decimals (7,5) for pasting into EU-locale Excel.',
    ],
  },
  {
    version: '0.7.1',
    highlights: [
      'The finish-for-today celebration is now a firework display, and it fires the instant you click.',
    ],
  },
  {
    version: '0.7.0',
    highlights: [
      'Confetti across the whole screen when you finish for the day — wherever you finish from, including the popout.',
      'Fixed the Today progress bar jumping backwards when you finished the day without pausing the timer first.',
      'Tidier Edit Timings distribution chooser.',
    ],
  },
  {
    version: '0.6.0',
    highlights: [
      'Group projects by category across the Today and Projects tabs, with collapsible sections ranked by hours worked.',
      'New recent-project switch list and a right-click menu on projects.',
      '"Finished for today" is now a proper toggle you can switch back off.',
      'Edit Timings drag uses the same distribution chooser as the snail.',
      'Fixes: post-midnight session reassignment, banked-idle discard no longer deletes the live session, and the calendar feed now follows redirects.',
    ],
  },
];
