/**
 * How the bridge CLI reads its arguments. One parser for the CLI itself and for every check that must read a command
 * line exactly as the CLI will (the Antigravity wake hook), so the two can never pair a flag with a different value.
 *
 * - A word in the boolean list (some only for one command) is a flag set to 'true'.
 * - Any other word starting with `--` takes the next word as its value, whatever that word is (even one starting with
 *   `--`); a later occurrence of a flag replaces an earlier one in `values`. There is no `--flag=value` form: such a
 *   word is a flag of that whole name.
 * - `--allow-tools`, `--attach` and `ask`'s `--option` collect every occurrence.
 * - Anything else is positional.
 * `pairs` lists every flag with the value it got, in order, repeats included.
 */
export function parseCliArgs(argv: string[]) {
  const [command = 'help', ...rest] = argv; const values: Record<string, string> = {}; const positional: string[] = []; const attach: string[] = []; const options: string[] = [];
  const pairs: [string, string][] = [];
  for (let i = 0; i < rest.length; i++) {
    if (['--clear', '--all', '--withdraw', '--outcome', '--needs-human', '--from-start', '--peek', '--last', '--json', '--until-addressed', '--check', '--anyway', '--approvals', '--ping', '--relay-once', '--release', '--reap', '--include-deleted', '--include-archived', '--include-messages', '--include-proofs', '--force', '--create-only', '--no-vfs', '--vfs', '--no-canvas', '--no-session-check', '--harnesses', '--on', '--off', '--dry-run', '--group', '--unconfined-reads', '--unsandboxed-desktop', '--snapshot'].includes(rest[i])) { values[rest[i]] = 'true'; pairs.push([rest[i], 'true']); }
    else if (rest[i] === '--canvas' && !command.startsWith('canvas-')) { values['--canvas'] = 'true'; pairs.push(['--canvas', 'true']); }
    else if (rest[i] === '--summary' && command === 'canvas-read') { values['--summary'] = 'true'; pairs.push(['--summary', 'true']); }
    else if (rest[i] === '--multi' && command === 'ask') { values['--multi'] = 'true'; pairs.push(['--multi', 'true']); }
    else if (rest[i] === '--needs-owner' && (command === 'watch' || command === 'bind')) { values['--needs-owner'] = 'true'; pairs.push(['--needs-owner', 'true']); }
    else if ((rest[i] === '--allow-reply' || rest[i] === '--no-wait' || rest[i] === '--wait') && command === 'ask-operator') { values[rest[i]] = 'true'; pairs.push([rest[i], 'true']); }
    else if (rest[i] === '--allow-tools') { if (rest[i + 1] === undefined) throw new Error('Give a tool rule for --allow-tools.'); pairs.push([rest[i], rest[i + 1]]); options.push(rest[++i]); }
    else if (rest[i] === '--attach') { if (rest[i + 1] === undefined) throw new Error('Give a file path for --attach.'); pairs.push([rest[i], rest[i + 1]]); attach.push(rest[++i]); }
    else if (rest[i] === '--option' && command === 'ask') { if (rest[i + 1] === undefined) throw new Error('Give a label for --option.'); pairs.push([rest[i], rest[i + 1]]); options.push(rest[++i]); }
    else if (rest[i].startsWith('--')) { if (rest[i + 1] === undefined) throw new Error(`Give a value for ${rest[i]}.`); pairs.push([rest[i], rest[i + 1]]); values[rest[i]] = rest[++i]; }
    else positional.push(rest[i]);
  }
  return { command, values, positional, attach, options, pairs };
}
