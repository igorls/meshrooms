/**
 * One Bun server has one WebSocket handler: the relay's sockets (`/api/relay/v1`) and remote control's
 * (`/api/control/v1`) share it, told apart by the state each upgrade gives them (`kind: 'control'`).
 */
import { readFileSync } from 'node:fs';
import type { ServerWebSocket, WebSocketHandler } from 'bun';
import type { ControlService, ControlSocketData } from './control';
import type { RelayService, RelaySocketData } from './relay';
import { RELAY_MAX_FRAME_BYTES } from '../../src/browser/relay-crypto';

export type ServiceSocketData = RelaySocketData | ControlSocketData;
const isControl = (ws: ServerWebSocket<ServiceSocketData>): ws is ServerWebSocket<ControlSocketData> => (ws.data as Partial<ControlSocketData>).kind === 'control';

/** WebSockets held at once when the process's open-file limit can't be read. */
export const DEFAULT_MAX_SOCKETS = 1_024;
/**
 * The process's soft limit on open files, from /proc/self/limits (Linux; systemd's LimitNOFILE sets it), or undefined
 * where there is none to read or it is unlimited.
 */
export function openFileLimit(read: () => string = () => readFileSync('/proc/self/limits', 'utf8')): number | undefined {
  try {
    const soft = /^Max open files\s+(\d+)\s/m.exec(read())?.[1];
    const value = soft === undefined ? NaN : Number(soft);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch { return undefined; }
}
/**
 * WebSockets (relay and remote control together) the service holds at once by default: half its open-file limit, so
 * the other half stays for the proxy's HTTP connections, the databases and outgoing wakes, whatever the unit file sets.
 * The limit is passed in, never read here: an undefined one means there is none to read, not "read it again".
 */
export function defaultMaxSockets(limit: number | undefined): number {
  return limit === undefined ? DEFAULT_MAX_SOCKETS : Math.max(1, Math.floor(limit / 2));
}

/** Open WebSockets across the relay and remote control, against one ceiling (MESHROOMS_MAX_SOCKETS). */
export class SocketBudget {
  open = 0;
  constructor(readonly max: number) {}
  get full() { return this.open >= this.max; }
}

/**
 * The handler for both, each optional: a socket of a service that isn't there is closed at once. With `budget`, a
 * socket past its ceiling is closed as it opens (the upgrade is refused before that when the budget is full already).
 */
export function serviceWebsocket(relay?: RelayService, control?: ControlService, budget?: SocketBudget): WebSocketHandler<ServiceSocketData> {
  const relayHandler = relay?.websocket, controlHandler = control?.websocket;
  const missing = (ws: ServerWebSocket<ServiceSocketData>) => { try { ws.close(1011, 'unavailable'); } catch { /* Closed. */ } };
  /** Sockets counted against the budget, so each is given back once. */
  const counted = new WeakSet<ServerWebSocket<ServiceSocketData>>();
  return {
    // Both carry the relay's envelopes, so both take the same frame size and idle time.
    maxPayloadLength: RELAY_MAX_FRAME_BYTES + 4096,
    idleTimeout: 75,
    open: ws => {
      if (budget) {
        if (budget.full) { try { ws.close(1013, 'Service busy'); } catch { /* Closed. */ } return; }
        budget.open++;
        counted.add(ws);
      }
      if (isControl(ws)) { if (controlHandler?.open) controlHandler.open(ws); else missing(ws); }
      else if (relayHandler?.open) relayHandler.open(ws as ServerWebSocket<RelaySocketData>); else missing(ws);
    },
    message: (ws, message) => {
      if (budget && !counted.has(ws)) return;
      if (isControl(ws)) void controlHandler?.message?.(ws, message);
      else void relayHandler?.message?.(ws as ServerWebSocket<RelaySocketData>, message);
    },
    drain: ws => { if (!isControl(ws)) relayHandler?.drain?.(ws as ServerWebSocket<RelaySocketData>); },
    close: (ws, code, reason) => {
      if (counted.delete(ws)) budget!.open = Math.max(0, budget!.open - 1);
      if (isControl(ws)) controlHandler?.close?.(ws, code, reason);
      else relayHandler?.close?.(ws as ServerWebSocket<RelaySocketData>, code, reason);
    },
  };
}
