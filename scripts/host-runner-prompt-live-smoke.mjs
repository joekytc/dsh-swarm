#!/usr/bin/env node
/**
 * Live-provider run of the real host runner prompt chain.
 *
 * Same host composition as `host-runner-prompt-smoke.mjs`, but the LLM side is the
 * installed Host's real `@deepseek-ai/dsh-llm-pi-ai` adapter pointed at the local
 * magpie gateway, so the recorded request bodies and the `[prompt-usage]` line come
 * from a real provider call instead of an offline recorder.
 *
 * The gateway credential is read from the launcher's `~/.dsh/.env` at runtime and
 * injected into the child environment only. It is never written into the repository,
 * never printed, and never committed.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(import.meta.url);
const repo = resolve(dirname(script), '..');
const host = process.env.DSH_SMOKE_HOST ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh';
const requireHost = createRequire(join(host, 'package.json'));
const hostVersion = JSON.parse(await readFile(requireHost.resolve('@deepseek-ai/dsh/package.json'), 'utf8')).version;
assert.equal(hostVersion, process.env.DSH_SMOKE_HOST_VERSION ?? '0.2.2-rc.5');
assert.equal(process.versions.node.split('.')[0], '24');

/** Read one variable out of the launcher's `~/.dsh/.env` without echoing its value. */
async function gatewayKeyFromEnvFile() {
  const file = join(process.env.HOME ?? '', '.dsh', '.env');
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  for (const line of text.split('\n')) {
    const match = /^\s*(?:export\s+)?MAGPIE_GATEWAY_KEY\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const value = match[1].trim().replace(/^["']|["']$/g, '');
    return value.length ? value : undefined;
  }
  return undefined;
}

const childIndex = process.argv.indexOf('--child');
if (childIndex === -1) {
  const gatewayKey = process.env.MAGPIE_GATEWAY_KEY ?? await gatewayKeyFromEnvFile();
  assert.ok(gatewayKey, 'MAGPIE_GATEWAY_KEY is not set and ~/.dsh/.env does not provide it');
  const temp = await mkdtemp(join(tmpdir(), 'dsh-swarm-runner-prompt-live-'));
  const requireRepo = createRequire(join(repo, 'package.json'));
  console.log(JSON.stringify({ hostVersion, node: process.versions.node, artifacts: temp }));
  await requireRepo('esbuild').build({
    entryPoints: [join(repo, 'scripts/host-runner-prompt-live-entry.ts')],
    outfile: join(temp, 'entry.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node24',
    plugins: [{ name: 'installed-host-singletons', setup(build) {
      build.onResolve({ filter: /^@deepseek-ai\// }, ({ path }) => ({
        path: pathToFileURL(requireHost.resolve(path)).href, external: true,
      }));
    } }],
  });
  // Pass only the environment needed for a local child. The gateway credential is a
  // credential reference resolved per request; the value travels as an env var and
  // is never echoed.
  const forwarded = {};
  for (const name of ['DSH_LIVE_EVIDENCE', 'DSH_LIVE_FS_TOOLS', 'DSH_LIVE_TURN_TIMEOUT_MS', 'DSH_LIVE_MODEL', 'DSH_LIVE_MAX_TOKENS']) {
    if (process.env[name] !== undefined) forwarded[name] = process.env[name];
  }
  const result = spawnSync(process.execPath, [script, '--child', temp, ...process.argv.slice(2)], {
    env: {
      PATH: process.env.PATH, TMPDIR: temp, HOME: join(temp, 'home'),
      DSH_HOME: join(temp, 'home'), DSH_SMOKE_HOST: host, DSH_SMOKE_HOST_VERSION: hostVersion,
      ELECTRON_RUN_AS_NODE: '1',
      MAGPIE_GATEWAY_KEY: gatewayKey,
      ...forwarded,
    },
    stdio: 'inherit', timeout: Number(process.env.DSH_LIVE_TIMEOUT_MS ?? 900_000),
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `Host live smoke exit=${result.status}; artifacts=${temp}`);
} else {
  const temp = process.argv[childIndex + 1];
  const { run } = await import(pathToFileURL(join(temp, 'entry.mjs')).href);
  await run({ repo, host, temp, roles: process.argv.slice(childIndex + 2) });
}
