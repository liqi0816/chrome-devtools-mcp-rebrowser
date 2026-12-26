#!/usr/bin/env node

/**
 * Pre-publish smoke test — packs the current source into a tarball and installs
 * it into clean temp directories, the way `npx @latest` would. This catches
 * issue-#4-class bugs (deps that break the patches) before users ever see them.
 * Hooked via `prepublishOnly` in package.json.
 *
 * npm >= 12 does not run a dependency's install scripts unless the user allows
 * them, so a plain `npm install` of the tarball may or may not run our
 * postinstall depending on the npm version and its configuration. To test the
 * same thing everywhere, the tarball is always installed with --ignore-scripts
 * and the two ways the patches get applied are exercised explicitly:
 *
 *   1. "launcher":    nothing ran at install time (npm >= 12 default) and the
 *                     bin applies the patches on first start;
 *   2. "postinstall": the install script ran (older npm, or allowed by the user).
 *
 * In both, the patches are then checked to be really in place and the server
 * has to start and answer an MCP request — exiting 0 is not enough, an
 * unpatched install does that too.
 */

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PKG = '@liqi0816/chrome-devtools-mcp-rebrowser';
const ADAPTER_MARKER = '/*rebrowser-patches:DevToolsConnectionAdapter*/';

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
const capture = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function assert(condition, message) {
  if (!condition) throw new Error(`smoke-test: ${message}`);
}

/** Install the tarball into a fresh consumer project without running any install script. */
function installConsumer(tmp, name, tarball) {
  const consumer = join(tmp, name);
  mkdirSync(consumer);
  run('npm', ['init', '-y'], consumer);
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', tarball], consumer);
  return {
    consumer,
    pkgDir: join(consumer, 'node_modules', ...PKG.split('/')),
    bin: join(consumer, 'node_modules', '.bin', 'chrome-devtools-mcp-rebrowser'),
  };
}

/**
 * Markers that only exist once the patches are applied, one per patch source:
 * rebrowser's own set, this repo's overrides (patches/puppeteer-core/<version>/),
 * and the DevToolsConnectionAdapter guard in chrome-devtools-mcp.
 * @returns {string[]} the markers that are missing
 */
function missingPatches(consumer) {
  const read = (...p) => readFileSync(join(consumer, 'node_modules', ...p), 'utf8');
  const cdp = file => read('puppeteer-core', 'lib', 'puppeteer', 'cdp', file);
  const checks = {
    'cdp/ExecutionContext.js (rebrowser-patches)': cdp('ExecutionContext.js').includes('acquireContextId'),
    'cdp/FrameManager.js (rebrowser-patches)': cdp('FrameManager.js').includes('rebrowser-patches'),
    'cdp/IsolatedWorld.js (local override)': cdp('IsolatedWorld.js').includes('rebrowser-patches'),
    'cdp/WebWorker.js (local override)': cdp('WebWorker.js').includes('rebrowser-patches'),
    'cdp/utils.js (local override)': cdp('utils.js').includes('rebrowser-patches'),
    'cdp/Page.js (console messages)': cdp('Page.js').includes('Console.messageAdded'),
    'third_party/browser.js (DevToolsConnectionAdapter)':
      read('chrome-devtools-mcp', 'out', 'Default', 'gen', 'src', 'third_party', 'browser.js').includes(ADAPTER_MARKER),
  };
  return Object.keys(checks).filter(name => !checks[name]);
}

/** The patches are in place, and the patcher itself agrees there is nothing left to do. */
function assertPatched({ consumer, pkgDir }, stage) {
  const missing = missingPatches(consumer);
  assert(missing.length === 0, `[${stage}] patches missing:\n  ${missing.join('\n  ')}`);
  const out = capture(process.execPath, ['postinstall.mjs'], pkgDir);
  const counts = [...out.matchAll(/✔ (\d+) applied, (\d+) skipped/g)];
  assert(counts.length === 2 && counts.every(m => m[1] === '0'),
    `[${stage}] patcher still found something to apply:\n${out}`);
}

/**
 * Start the server and list its tools over stdio. No browser is needed for
 * this, but every patched module is loaded, and stdout has to carry nothing
 * but MCP messages.
 * @returns {Promise<string>} what the server wrote to stderr
 */
function mcpHandshake(bin, cwd, stage) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['--usage-statistics=false'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const fail = why => {
      clearTimeout(timer);
      child.kill();
      reject(new Error(`smoke-test: [${stage}] ${why}\n--- stdout\n${stdout}\n--- stderr\n${stderr}`));
    };
    const timer = setTimeout(() => fail('no tools/list response within 60s'), 60_000);
    child.stderr.on('data', d => { stderr += d; });
    child.stdout.on('data', d => {
      stdout += d;
      const lines = stdout.split('\n');
      for (const line of lines.slice(0, -1)) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { return fail(`non-JSON output on stdout: ${line.slice(0, 200)}`); }
        if (msg.id === 2) {
          if (!msg.result?.tools?.length) return fail('tools/list returned no tools');
          clearTimeout(timer);
          child.kill();
          return resolve(stderr);
        }
      }
    });
    child.on('error', err => fail(`could not start the bin: ${err.message}`));
    child.on('exit', code => fail(`server exited early with code ${code}`));
    const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke-test', version: '0' } } });
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/list' });
  });
}

const tmp = mkdtempSync(join(tmpdir(), 'cdmr-smoke-'));
try {
  const tarball = join(tmp, execFileSync('npm', ['pack', '--silent', '--pack-destination', tmp], { encoding: 'utf8' }).trim());

  // 1. Install scripts blocked: the launcher has to apply the patches itself.
  {
    const stage = 'launcher';
    const c = installConsumer(tmp, stage, tarball);
    assert(missingPatches(c.consumer).length > 0, `[${stage}] a fresh --ignore-scripts install is already patched; the checks prove nothing`);
    // --help exits 0 without a browser, proving the bin is wired up.
    run(c.bin, ['--help'], c.consumer);
    assertPatched(c, stage);
    const stderr = await mcpHandshake(c.bin, c.consumer, stage);
    assert(!stderr.includes('applied'), `[${stage}] patches were applied again on the second start:\n${stderr}`);
  }

  // 2. Install scripts allowed: what npm runs as our postinstall.
  {
    const stage = 'postinstall';
    const c = installConsumer(tmp, stage, tarball);
    run(process.execPath, ['postinstall.mjs'], c.pkgDir);
    assertPatched(c, stage);
    const stderr = await mcpHandshake(c.bin, c.consumer, stage);
    assert(!stderr.includes('applied'), `[${stage}] the launcher re-applied patches after postinstall:\n${stderr}`);
  }

  console.log('\n✅ smoke-test passed');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
