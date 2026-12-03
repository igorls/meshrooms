import { existsSync } from 'node:fs';
import { adminApiTokenHashes, adminHandler } from './admin';
import { admissionPath, dataDirectory, openAdmission } from './store';

const path = admissionPath(dataDirectory());
if (!existsSync(path)) throw new Error('No admission database. Start the coordinator first.');
const port = Number(process.env.MESHROOMS_ADMIN_PORT || 4330);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Use an admin port between 1024 and 65535.');
const db = openAdmission(path);
const handle = adminHandler(db, { origin: process.env.MESHROOMS_ADMIN_ORIGIN || '', apiTokenHashes: adminApiTokenHashes(process.env.MESHROOMS_ADMIN_API_TOKEN_SHA256), log: event => console.log(JSON.stringify(event)) });
const server = Bun.serve({ hostname: '127.0.0.1', port, maxRequestBodySize: 4096,
  fetch: (request, server) => handle(request, server.requestIP(request)?.address || 'unknown') });
console.log(`Meshrooms admin API listening on loopback port ${server.port}; publish only with Tailscale Serve. Manage beta access in the BentoKit control plane.`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { server.stop(true); db.close(); process.exit(0); });
