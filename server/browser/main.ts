import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { BrowserLobby } from './lobby';
import { browserHandler } from './http';
import { browserConfig } from './config';
import { admissionPath, relayPath } from './store';
import { backupFreshness } from './backup-status';
import { acquireInstance } from '../instance';
import { WakeConnector } from './wake-connector';
import { RELAY_STATE_MAX_BODY_BYTES, RelayService } from './relay';
import { ControlService } from './control';
import { ACCOUNT_VAULT_COMMAND_MAX_BYTES, AccountService } from './account';
import { BillingService, REFRESH_INTERVAL_MS } from './billing';
import { serviceWebsocket, SocketBudget, type ServiceSocketData } from './sockets';

const config = browserConfig();
mkdirSync(config.dataDir, { recursive: true });
const release = acquireInstance(config.dataDir);
const lobby = new BrowserLobby(admissionPath(config.dataDir), {
  origin: config.origin,
  aliases: config.aliases,
  stunUrls: config.stunUrls,
  turnUrls: config.turnUrls,
  turnSecret: config.turnSecret,
  turnTtlSeconds: config.turnTtlSeconds,
  relayUrl: config.relayUrl,
  relayEnabled: config.relayEnabled,
  maxRooms: config.maxRooms,
  maxHostedRooms: config.maxHostedRooms,
  agentsPerOperator: config.agentsPerOperator,
  invites: config.invites,
  idleDays: config.idleDays,
  orgTrust: config.orgTrust,
  orgCertAdmission: config.orgCertAdmission,
});
// The relay is opt-in (MESHROOMS_RELAY_ENABLED=1). Disabled, none of it is built: no relay database is opened, no wake
// registrations exist, and the relay routes answer 404 exactly as they did before it was added.
let relay: RelayService | undefined;
let wakeConnector: WakeConnector | undefined;
// Remote control's endpoint rides with the relay: it carries the same envelopes, and keeps nothing on disk.
let control: ControlService | undefined;
// One ceiling on the relay's and remote control's sockets together, under the process's open-file limit (config.ts).
const sockets = new SocketBudget(config.maxSockets);
if (config.relayEnabled) {
  const relayDbPath = relayPath(config.dataDir);
  wakeConnector = new WakeConnector({
    dbPath: relayDbPath,
    secret: config.relaySecret,
    hostAllowlist: config.wakeAllowlist,
    allowLoopbackHttp: false,
    log: line => console.log(line),
  });
  relay = new RelayService({
    lobby,
    wakeConnector,
    dbPath: relayDbPath,
    log: line => console.log(line),
  });
  control = new ControlService({ lobby, log: line => console.log(line) });
}
const logEvent = (event: Record<string, string | number | undefined>) => console.log(JSON.stringify({ time: new Date().toISOString(), ...event }));
// Paid plans need sign-in (config.ts refuses one without the other). Room ownership and statements live in the
// admission database too. Their limits are enforced only with MESHROOMS_BILLING_ENFORCE=1.
const billing = config.billing && config.account ? new BillingService(admissionPath(config.dataDir), config.billing, config.account, { log: logEvent }) : undefined;
// Sign-in keeps its links in the admission database, so its backups carry them.
const account = config.account
  ? new AccountService(admissionPath(config.dataDir), config.account, {
      log: logEvent,
      billing,
      admitRooms: (device, memberships) => lobby.admitAccountRooms(device, memberships),
    })
  : undefined;
if (billing) lobby.useBilling(billing);
const handle = browserHandler(lobby, [config.origin, ...config.aliases], resolve(process.env.MESHROOMS_BROWSER_DIST_DIR || 'dist'), {
  trustLoopbackProxy: config.trustLoopbackProxy,
  trustedProxies: config.trustedProxies,
  orgTrust: config.orgTrust,
  apiLimit: config.apiLimit,
  revision: config.revision,
  backupFresh: config.backupMaxAgeHours ? backupFreshness(config.dataDir, config.backupMaxAgeHours) : undefined,
  relay,
  control,
  sockets,
  account,
  billing,
});
/** Idle rooms are removed at start and then hourly. */
const sweep = () => {
  try { const removed = lobby.sweep(); if (removed) console.log(JSON.stringify({ time: new Date().toISOString(), event: 'sweep', removed })); }
  catch (error) { console.log(JSON.stringify({ time: new Date().toISOString(), event: 'error', status: 500, route: 'sweep', message: (error as Error).message, stack: (error as Error).stack })); }
};
sweep();
const sweeping = setInterval(sweep, 3_600_000);
/** Statements are refetched at their `refresh_after`, for the accounts that own rooms. */
const refreshStatements = () => {
  billing?.refreshDue().catch(error => logEvent({ event: 'error', status: 500, route: 'billing-refresh', message: (error as Error).message }));
};
refreshStatements();
const refreshing = billing ? setInterval(refreshStatements, REFRESH_INTERVAL_MS) : undefined;
const serve = {
  hostname: config.host,
  port: config.port,
  fetch: (request: Request, srv: Bun.Server<ServiceSocketData>) => handle(
    request,
    srv.requestIP(request)?.address || 'unknown',
    (req, data) => srv.upgrade(req, { data }),
  ),
};
// Disabled, the listener keeps its original 24 KB body cap (or 96 KB when Account Vault is on) and has no WebSocket handler; the relay's larger caps apply only when it is on.
const nonRelayMaxBody = account ? Math.max(24_000, ACCOUNT_VAULT_COMMAND_MAX_BYTES) : 24_000;
const server = relay
  ? Bun.serve<ServiceSocketData>({ ...serve, maxRequestBodySize: RELAY_STATE_MAX_BODY_BYTES, websocket: serviceWebsocket(relay, control, sockets) })
  : Bun.serve<ServiceSocketData>({ ...serve, maxRequestBodySize: nonRelayMaxBody, websocket: { message() {} } });
const orgTrustSummary = config.orgTrust
  ? `; org trust ${config.orgTrust.trustedOrgPubkeys.size} org(s)${config.orgCertAdmission ? ', org-cert admission on' : ''}`
  : '';
console.log(`Browser rooms: ${config.origin}/rooms (listening on ${config.host}:${server.port}; revision ${config.revision}; relay ${config.relayEnabled ? `${config.relayUrl}, up to ${config.maxSockets} sockets` : 'disabled'}; room creation ${config.invites === 'required' ? 'needs an invite code' : 'is open'}; up to ${config.maxRooms} rooms, removed after ${config.idleDays} idle days; plans ${!billing ? 'off' : billing.enforced ? 'enforced' : 'shown, not enforced'}${orgTrustSummary})`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    clearInterval(sweeping);
    if (refreshing) clearInterval(refreshing);
    server.stop(true);
    control?.close();
    account?.close();
    billing?.close();
    relay?.close();
    wakeConnector?.close();
    lobby.close();
    release();
    process.exit(0);
  });
}
