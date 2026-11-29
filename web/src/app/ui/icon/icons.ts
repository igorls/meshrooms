export interface IconDef {
  readonly paths: readonly string[];
  readonly mirrored?: boolean;
}

export const ICONS = {
  close: { paths: ['M18 6 6 18', 'M6 6l12 12'] },
  'chevron-down': { paths: ['m6 9 6 6 6-6'] },
  'chevron-up': { paths: ['m18 15-6-6-6 6'] },
  'chevron-left': { paths: ['m15 18-6-6 6-6'], mirrored: true },
  'chevron-right': { paths: ['m9 18 6-6-6-6'], mirrored: true },
  'arrow-down': { paths: ['M12 5v14', 'm19 12-7 7-7-7'] },
  'arrow-up': { paths: ['M12 19V5', 'm5 12 7-7 7 7'] },
  check: { paths: ['M20 6 9 17l-5-5'] },
  menu: { paths: ['M4 6h16', 'M4 12h16', 'M4 18h16'] },
  more: { paths: ['M12 12h.01', 'M19 12h.01', 'M5 12h.01'] },
  alert: { paths: ['M12 9v4', 'M12 17h.01', 'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z'] },
  info: { paths: ['M12 16v-4', 'M12 8h.01', 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z'] },
  sun: { paths: ['M12 3v2', 'M12 19v2', 'm4.93 4.93 1.41 1.41', 'm17.66 17.66 1.41 1.41', 'M3 12h2', 'M19 12h2', 'm4.93 19.07 1.41-1.41', 'm17.66 6.34 1.41-1.41', 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0z'] },
  moon: { paths: ['M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z'] },
  globe: { paths: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z', 'M2 12h20', 'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z'] },
  plus: { paths: ['M12 5v14', 'M5 12h14'] },
  search: { paths: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'm21 21-4.35-4.35'] },
  trash: { paths: ['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'] },
  copy: { paths: ['M9 9h11v11H9z', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'] },
  devices: { paths: ['M3 4h18v12H3z', 'M8 20h8', 'M12 16v4'] },
  clock: { paths: ['M12 7v5l3 2', 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z'] },
  attach: { paths: ['M21.44 11.05 12.25 20.24a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48'] },
  reply: { paths: ['M9 17 4 12l5-5', 'M20 18v-2a4 4 0 0 0-4-4H4'], mirrored: true },
  react: { paths: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M8 14s1.5 2 4 2 4-2 4-2', 'M9 9h.01', 'M15 9h.01'] },
  pin: { paths: ['M12 17v5', 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z'] },
  fold: { paths: ['M12 3v6', 'm9 6 3 3 3-3', 'M12 21v-6', 'm9 18 3-3 3 3', 'M4 12h16'] },
  edit: { paths: ['M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z'] },
  download: { paths: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'] },
  'zoom-in': { paths: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'm21 21-4.35-4.35', 'M11 8v6', 'M8 11h6'] },
  'zoom-out': { paths: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'm21 21-4.35-4.35', 'M8 11h6'] },
  send: { paths: ['M22 2 11 13', 'M22 2l-7 20-4-9-9-4Z'], mirrored: true },
  file: { paths: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6'] },
  image: { paths: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5z', 'M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'm21 15-5-5L5 21'] },
  at: { paths: ['M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94'] },
  vote: { paths: ['M9 12l2 2 4-4', 'M5 7c0-1.1.9-2 2-2h10a2 2 0 0 1 2 2v12H5V7z', 'M22 19H2'] },
  'ref-pull': { paths: ['M6 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4z', 'M6 21a2 2 0 1 0 0-4 2 2 0 0 0 0 4z', 'M18 21a2 2 0 1 0 0-4 2 2 0 0 0 0 4z', 'M6 7v10', 'M18 17V9a3 3 0 0 0-3-3h-4', 'm13 3-3 3 3 3'] },
  'ref-issue': { paths: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 12h.01'] },
  'ref-commit': { paths: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M3 12h6', 'M15 12h6'] },
} as const satisfies Record<string, IconDef>;

export type IconName = keyof typeof ICONS;
