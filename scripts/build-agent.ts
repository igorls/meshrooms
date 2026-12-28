/**
 * Bundle the standalone agent bridge into one Bun script the browser runtime can serve and the npm package ships.
 * `ui`: the manifest of the built UI shipped beside it (see server/local-ui.ts), compiled in so the daemon serves only
 * those files with those hashes. Without it (the room service's copy) the bundle serves no local page.
 * The light listen client (server/listen-client.ts) is built first and compiled in as text: the bundle installs it beside
 * itself (agent-install.ts installBridge), and the launcher runs it for `listen --until-addressed`.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** The light listen client, built on its own: a few kilobytes that never load the bridge. */
export async function buildListenClient(): Promise<string> {
  const result = await Bun.build({ entrypoints: [resolve(import.meta.dir, '../server/listen-client.ts')], target: 'bun', format: 'esm', minify: true });
  if (!result.success || result.outputs.length !== 1) { for (const log of result.logs) console.error(log); throw new Error('The listen client did not build.'); }
  return await result.outputs[0].text();
}

export async function buildAgent(out: string, options: { ui?: Record<string, string>; desktopVersion?: string } = {}) {
  mkdirSync(out, { recursive: true });
  const listenClient = await buildListenClient();
  const result = await Bun.build({ entrypoints: [resolve(import.meta.dir, '../server/agent-cli.ts')], target: 'bun', minify: true, outdir: out, naming: 'meshrooms-agent.js', metafile: true,
    define: {
      ...(options.ui ? { __MESHROOMS_UI__: JSON.stringify(JSON.stringify(options.ui)) } : {}),
      ...(options.desktopVersion ? { __MESHROOMS_DESKTOP_BRIDGE__: JSON.stringify(options.desktopVersion) } : {}),
      __MESHROOMS_LISTEN_CLIENT__: JSON.stringify(listenClient),
    } });
  if (!result.success) { for (const log of result.logs) console.error(log); throw new Error('The agent bridge did not build.'); }
  const file = join(out, 'meshrooms-agent.js');
  const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
  writeFileSync(join(out, 'meshrooms-agent.js.sha256'), `${sha256}  meshrooms-agent.js\n`);
  return { file, bytes: readFileSync(file).length, sha256, inputs: Object.keys(result.metafile?.inputs ?? {}), listenClient };
}

if (import.meta.main) {
  try { const { inputs, listenClient: _listenClient, ...built } = await buildAgent(resolve(process.argv[2] || 'dist-agent')); console.log(JSON.stringify(built)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); }
}
