import { readFileSync } from 'node:fs';

/** The development app finishes each record with a newline. A simultaneous read can end mid-record. */
export function readCompleteLines(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const lines = text.split(/\r?\n/);
  lines.pop();
  return lines.filter(Boolean);
}

/** The native log also records withdrawals, which have no notification target. */
export function readPostedNotices(path) {
  return readCompleteLines(path).map(line => JSON.parse(line)).filter(record => !record.withdraw);
}
