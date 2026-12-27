#!/usr/bin/env node
// Guard: fail if a built bundle contains a non-empty WARP privateKey.
//
// The default WARP accounts in src/settings/settings.ts must ship with
// empty privateKey values; each deployed panel fetches its own accounts
// into KV at runtime. A stale bundle once shipped real private keys
// (v0.8.15 site/download/worker.js), so CI/release check the artifacts.
//
// Usage: node scripts/check-bundle-secrets.mjs [file ...]
// Defaults to dist/worker.js and site/download/worker.js (existing ones).
// Never prints the matched values.
import { existsSync, readFileSync } from 'node:fs';

const defaults = ['dist/worker.js', 'site/download/worker.js'];
const files = process.argv.slice(2).length ? process.argv.slice(2) : defaults.filter(existsSync);

// Matches minified and unminified shapes:
//   privateKey:"..."  privateKey: "..."  "privateKey":"..."  privateKey='...'
const pattern = /privateKey["']?\s*[:=]\s*["']([^"']*)["']/g;

let failed = false;
for (const file of files) {
    const content = readFileSync(file, 'utf8');
    let total = 0;
    let nonEmpty = 0;
    for (const match of content.matchAll(pattern)) {
        total += 1;
        if (match[1].length > 0) nonEmpty += 1;
    }
    if (nonEmpty > 0) {
        failed = true;
        console.error(`::error::${file}: ${nonEmpty} non-empty privateKey value(s) found in bundle — refusing to publish embedded WARP credentials.`);
    } else {
        console.log(`${file}: OK (${total} privateKey assignment(s), all empty)`);
    }
}

if (files.length === 0) {
    console.error('::error::check-bundle-secrets: no bundle files to check');
    process.exit(1);
}
process.exit(failed ? 1 : 0);
