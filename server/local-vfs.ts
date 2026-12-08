/**
 * The room documents (Room VFS) of the person's own page in the desktop app: the local API's
 * `/api/local/rooms/:id/vfs/<call>` routes (server/local-api.ts). Each is one VFS RPC to the person device's runner,
 * which owns the room's document engine (vfsRpcCall, as the CLI's `vfs-*` commands), so this process never opens the
 * documents itself. The page (src/browser/local-source.ts) turns them into the session's RoomSessionVfs, and the
 * Documents panel works as in a browser: writes, deletes and restores are the page ops (`vfs-upsert`, `vfs-remove`,
 * `vfs-restore`), the engine calls a browser's panel makes; list, history, diff, revert and changes are the CLI's.
 *
 *   GET  .../vfs/state                          {roomId, epoch, cursor, epochState}: the active key epoch, the change cursor and why documents wait
 *   GET  .../vfs/list?deleted=1                 {docs}
 *   GET  .../vfs/doc?target=&rev=               one whole document (deleted ones too), or an earlier revision
 *   GET  .../vfs/history?target=&limit=         {entries}, newest first
 *   GET  .../vfs/diff?target=&from=&to=         from `from` to `to` (default: the head)
 *   GET  .../vfs/changes?after=<cursor>         {events, cursor, resynced?}: what changed since the cursor
 *   POST .../vfs/write {target, text, baseRev?, createOnly?, message?, requestId?}
 *   POST .../vfs/revert {target, commitId, baseRev?, message?, requestId?}
 *   POST .../vfs/remove {target, message?, requestId?}
 *   POST .../vfs/restore {target, message?, requestId?}
 *
 * A failure answers the runner's own code (a VfsErrorCode such as VFS_CONFLICT, which the panel words itself), with a
 * message for a person where the runner's is written for the CLI. A change's `requestId` makes a retry safe: the
 * runner answers a repeat with what it did the first time.
 */
import { VFS_DOC_HARD_LIMIT_BYTES } from '../src/browser/vfs/constants';
import { vfsRpcCall, type BrowserAgent } from './browser-agent';
import {
  VFS_RPC_MAX_DIFF_BYTES,
  VFS_RPC_MAX_HISTORY_LIMIT,
  VFS_RPC_MAX_MESSAGE_CHARS,
  VFS_RPC_MAX_TARGET_CHARS,
  VFS_RPC_UUID_RE,
  type VfsDocReplyData,
  type VfsHistoryReplyData,
  type VfsListReplyData,
} from './vfs-rpc';

export const VFS_CALLS = ['state', 'list', 'doc', 'history', 'diff', 'changes', 'write', 'revert', 'remove', 'restore'] as const;
export type VfsCall = (typeof VFS_CALLS)[number];
/** The calls that change nothing, answered to GET; the others are POSTs. */
export const VFS_READS: ReadonlySet<VfsCall> = new Set(['state', 'list', 'doc', 'history', 'diff', 'changes']);
/** A write's body: a document's whole text at its largest, JSON-escaped, with room to spare. */
export const VFS_WRITE_BODY_LIMIT = 4 * VFS_DOC_HARD_LIMIT_BYTES;

/** A refusal with the code the page acts on. */
export class LocalVfsError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const invalid = (message: string): never => { throw new LocalVfsError(400, 'VFS_INVALID_REQUEST', message); };

/** The runner's failures that read as CLI advice, in the page's words. */
const PERSON_WORDS: Record<string, string> = {
  'runner-stopped': 'Meshrooms on this computer isn’t connected to this room right now. Try again in a moment.',
  VFS_TIMEOUT: 'Meshrooms on this computer took too long to answer. Try again in a moment.',
  VFS_DISABLED: 'Shared documents are turned off on this computer (MESHROOMS_VFS=0 where Meshrooms runs).',
  VFS_STORAGE_CLOSED: 'Meshrooms on this computer couldn’t open this room’s documents. Try again in a moment.',
  VFS_REQUEST_EXPIRED: 'Meshrooms on this computer was too busy to make this change in time, so it wasn’t made. Try again.',
};
/** What a person is told of the runner's own failure (a 500): its message is for the logs. */
const FAILED_WORDS = 'Meshrooms on this computer couldn’t do that with this room’s documents.';
/** Codes passed on as they are: the engine's and the RPC's (VFS_*), the room's, and the runner's own. */
const PASSED_CODE = /^(?:VFS_[A-Z0-9_]{1,40}|ROOM_CLOSED|runner-stopped)$/;

const target = (value: unknown, name = 'target') =>
  typeof value === 'string' && value.trim() !== '' && value.length <= VFS_RPC_MAX_TARGET_CHARS ? value : invalid(`Give ${name}: a document's id or path.`);
const optionalText = (value: unknown, name: string, max: number) =>
  value === undefined || value === null ? undefined : typeof value === 'string' && value.length <= max ? value : invalid(`${name} must be text of up to ${max} characters.`);
const optionalRev = (value: unknown, name: string) =>
  value === undefined || value === null ? undefined : typeof value === 'string' && value.trim() !== '' && value.length <= 128 ? value : invalid(`${name} must be a revision.`);
const requestId = (value: unknown) =>
  value === undefined || value === null ? crypto.randomUUID() : typeof value === 'string' && VFS_RPC_UUID_RE.test(value) ? value : invalid('requestId must be a lowercase UUID.');

export type VfsRpc = typeof vfsRpcCall;

/** Answers one call for `agent`, the person device in that room. `body` reads the request's JSON (writes only). */
export async function localVfs(agent: BrowserAgent, call: VfsCall, query: URLSearchParams, body: () => Promise<Record<string, unknown>>,
  rpc: VfsRpc = vfsRpcCall): Promise<unknown> {
  try {
    switch (call) {
      case 'state':
        return await rpc(agent, { op: 'vfs-state' });
      case 'list':
        return { docs: (await rpc<VfsListReplyData>(agent, { op: 'vfs-list', includeDeleted: query.get('deleted') === '1' })).docs };
      case 'doc': {
        const rev = optionalRev(query.get('rev'), 'rev');
        return await rpc<VfsDocReplyData>(agent, { op: 'vfs-doc', nodeIdOrPath: target(query.get('target')), ...(rev ? { rev } : {}) });
      }
      case 'history': {
        const raw = query.get('limit'), limit = raw === null ? VFS_RPC_MAX_HISTORY_LIMIT : Number(raw);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > VFS_RPC_MAX_HISTORY_LIMIT) invalid(`Use limit between 1 and ${VFS_RPC_MAX_HISTORY_LIMIT}.`);
        return { entries: (await rpc<VfsHistoryReplyData>(agent, { op: 'vfs-history', nodeIdOrPath: target(query.get('target')), limit })).entries };
      }
      case 'diff': {
        const fromRev = optionalRev(query.get('from'), 'from') ?? invalid('Give from: the revision to compare from.');
        const toRev = optionalRev(query.get('to'), 'to');
        // As much of the difference as the runner gives (a document is at most 1 MiB).
        return await rpc(agent, { op: 'vfs-diff', nodeIdOrPath: target(query.get('target')), fromRev, ...(toRev ? { toRev } : {}), maxBytes: VFS_RPC_MAX_DIFF_BYTES });
      }
      case 'changes': {
        const afterCursor = Number(query.get('after') ?? 0);
        if (!Number.isSafeInteger(afterCursor) || afterCursor < 0) invalid('Use after with the cursor from an earlier answer.');
        return await rpc(agent, { op: 'vfs-changes', afterCursor });
      }
      case 'write': {
        const input = await body();
        if (typeof input.text !== 'string') invalid('Give text: the document\'s whole text.');
        if (input.createOnly !== undefined && typeof input.createOnly !== 'boolean') invalid('createOnly must be true or false.');
        const baseRev = optionalRev(input.baseRev, 'baseRev'), summary = optionalText(input.message, 'message', VFS_RPC_MAX_MESSAGE_CHARS);
        return await rpc(agent, {
          op: 'vfs-upsert', id: requestId(input.requestId), nodeIdOrPath: target(input.target), content: input.text as string,
          ...(baseRev ? { baseRev } : {}), ...(input.createOnly === true ? { createOnly: true } : {}), ...(summary !== undefined ? { summary } : {}),
        });
      }
      case 'revert': {
        const input = await body(), nodeIdOrPath = target(input.target), toRev = optionalRev(input.commitId, 'commitId') ?? invalid('Give commitId: the version to go back to.');
        const summary = optionalText(input.message, 'message', VFS_RPC_MAX_MESSAGE_CHARS), id = requestId(input.requestId);
        // As a browser's revert: never of a deleted document (the CLI's revert restores one first). The CLI's always
        // names the head it saw; without one, as a browser's panel may revert, it is the head now.
        const head = await rpc<VfsDocReplyData>(agent, { op: 'vfs-doc', nodeIdOrPath });
        if (head.deleted) throw new LocalVfsError(404, 'VFS_NOT_FOUND', 'That document was deleted. Restore it first.');
        const baseRev = optionalRev(input.baseRev, 'baseRev') ?? head.rev;
        return await rpc(agent, { op: 'vfs-revert', id, nodeIdOrPath, toRev, baseRev, ...(summary !== undefined ? { summary } : {}) });
      }
      case 'remove':
      case 'restore': {
        const input = await body(), summary = optionalText(input.message, 'message', VFS_RPC_MAX_MESSAGE_CHARS);
        return await rpc(agent, { op: call === 'remove' ? 'vfs-remove' : 'vfs-restore', id: requestId(input.requestId), nodeIdOrPath: target(input.target),
          ...(summary !== undefined ? { summary } : {}) });
      }
    }
  } catch (error) {
    if (error instanceof LocalVfsError) throw error;
    const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
    if (typeof code === 'string' && PASSED_CODE.test(code)) {
      const answer = typeof status === 'number' && status >= 400 && status < 600 ? status : code === 'VFS_TIMEOUT' ? 504 : 500;
      // The runner's own failure: the page says so plainly, and its message goes to the daemon's log.
      if (answer === 500 && !(code in PERSON_WORDS)) console.error(`local API: room documents ${call}: ${code}: ${(error as Error).message}`);
      throw new LocalVfsError(answer, code, PERSON_WORDS[code] ?? (answer === 500 ? FAILED_WORDS : (error as Error).message));
    }
    throw error;
  }
}
