#!/usr/bin/env node
/** Run with the installed Electron in Node mode. The bundle and evidence stay under tmp. */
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

const childIndex = process.argv.indexOf('--child');
if (childIndex === -1) {
  const temp = await mkdtemp(join(tmpdir(), 'dsh-swarm-runner-prompt-'));
  const requireRepo = createRequire(join(repo, 'package.json'));
  console.log(JSON.stringify({ hostVersion, node: process.versions.node, artifacts: temp }));
  await requireRepo('esbuild').build({
    entryPoints: [join(repo, 'scripts/host-runner-prompt-entry.ts')],
    outfile: join(temp, 'entry.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node24',
    plugins: [{ name: 'installed-host-singletons', setup(build) {
      build.onResolve({ filter: /^@deepseek-ai\// }, ({ path }) => ({
        path: pathToFileURL(requireHost.resolve(path)).href, external: true,
      }));
    } }],
  });
  // Pass only the environment needed for a local child, never profile or provider credentials.
  const result = spawnSync(process.execPath, [script, '--child', temp, ...process.argv.slice(2)], {
    env: {
      PATH: process.env.PATH, TMPDIR: temp, HOME: join(temp, 'home'),
      DSH_HOME: join(temp, 'home'), DSH_SMOKE_HOST: host, DSH_SMOKE_HOST_VERSION: hostVersion,
      ELECTRON_RUN_AS_NODE: '1',
    },
    stdio: 'inherit', timeout: 45_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `Host smoke exit=${result.status}; artifacts=${temp}`);
} else {
  const temp = process.argv[childIndex + 1];
  const { run } = await import(pathToFileURL(join(temp, 'entry.mjs')).href);
  await run({ repo, host, temp, roles: process.argv.slice(childIndex + 2) });
}
