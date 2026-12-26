#!/usr/bin/env node

import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// Step 0: Make sure the patches are applied
// ---------------------------------------------------------------------------
// The patches are normally applied by the postinstall script, but npm >= 12
// does not run a dependency's install scripts unless the user allows them
// (`--allow-scripts` / `allowScripts`), which is the usual case under `npx`.
// Running unpatched would silently give up the anti-detection this package
// exists for, so apply whatever is missing now, before the patched modules
// are imported, and refuse to start if that is not possible.
// stdout is the MCP transport: everything here goes to stderr.
import { applyPatches } from './postinstall.mjs';

const patchLog = [];
try {
    const { applied } = await applyPatches({ log: line => patchLog.push(line) });
    if (applied > 0) {
        process.stderr.write(`[rebrowser-patch] Install scripts did not run; applied ${applied} patch target(s) on startup\n`);
    }
} catch (err) {
    const lines = [...patchLog, '', `[rebrowser-patch] Could not apply the patches: ${err.message || err}`];
    if (['EACCES', 'EPERM', 'EROFS'].includes(err.code)) {
        lines.push(
            '',
            'The install scripts of this package did not run (npm >= 12 blocks them by',
            'default) and the install directory is not writable, so the patches cannot',
            'be applied on startup either. Reinstall with the install script allowed:',
            '  npm install -g --allow-scripts=@liqi0816/chrome-devtools-mcp-rebrowser @liqi0816/chrome-devtools-mcp-rebrowser',
            'or apply the patches once with write access:',
            `  node ${fileURLToPath(new URL('./postinstall.mjs', import.meta.url))}`,
        );
    }
    process.stderr.write(lines.join('\n') + '\n');
    process.exit(1);
}

// ---------------------------------------------------------------------------
// Step 1: Import the patched puppeteer-core
// ---------------------------------------------------------------------------
// This is puppeteer-core (pinned in package.json — currently 26.3.0) with
// rebrowser-patches applied in-place (see Step 0).
// The patches disable Runtime.Enable (the primary CDP detection vector),
// change sourceURL from pptr:... to app.js, and rename the utility world.
// Dynamic import: a static one would be evaluated before Step 0.
const { default: puppeteerCore } = await import('puppeteer-core');

// ---------------------------------------------------------------------------
// Step 2: Import the bundled puppeteer from chrome-devtools-mcp
// ---------------------------------------------------------------------------
// ESM modules are cached by resolved URL, so this gives us a reference to the
// SAME puppeteer object that browser.js will use when it calls connect()/launch().
const { puppeteer: bundledPuppeteer } = await import('chrome-devtools-mcp/out/Default/gen/src/third_party/browser.js');

bundledPuppeteer.connect = function connect() {
    process.stderr.write('[rebrowser-patch] Redirecting puppeteer.connect() through patched puppeteer-core\n');
    return puppeteerCore.connect.apply(puppeteerCore, arguments);
};

bundledPuppeteer.launch = function launch() {
    process.stderr.write('[rebrowser-patch] Redirecting puppeteer.launch() through patched puppeteer-core\n');
    return puppeteerCore.launch.apply(puppeteerCore, arguments);
};

// ---------------------------------------------------------------------------
// Step 3: Hand off to chrome-devtools-mcp
// ---------------------------------------------------------------------------
// This imports and runs chrome-devtools-mcp's main entry point. When it
// eventually calls puppeteer.connect() or puppeteer.launch() via
// BrowserManager.js → loadBrowser() → third_party/browser.js, it will hit our patched methods above.
await import('chrome-devtools-mcp/out/Default/gen/src/bin/chrome-devtools-mcp.js');
