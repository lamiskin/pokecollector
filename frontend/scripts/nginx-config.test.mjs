import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const conf = fs.readFileSync(path.join(root, 'nginx.conf'), 'utf8').replace(/\r\n/g, '\n');
const snippet = fs.readFileSync(path.join(root, 'nginx-security-headers.conf'), 'utf8');
const INCLUDE = /include\s+\/etc\/nginx\/snippets\/pc-security-headers\.conf;/;

// Split the server block into its top-level location blocks. Braces are counted
// rather than matched with a regex because `/detector/` nests a `types` block;
// a `[^}]*` body would stop at that inner brace and silently hide the location's
// own headers from the checks below.
function locations() {
  const found = [];
  const lines = conf.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^\s{4}location\s+([^{]+?)\s*\{/.exec(lines[index]);
    if (!match) continue;

    const body = [];
    let depth = 0;
    let lineIndex = index;
    let cursor = lines[lineIndex].indexOf('{');
    for (;;) {
      const line = lines[lineIndex] ?? '';
      for (let i = cursor; i < line.length; i += 1) {
        if (line[i] === '{') depth += 1;
        else if (line[i] === '}') depth -= 1;
      }
      if (depth === 0 || lineIndex + 1 >= lines.length) break;
      lineIndex += 1;
      cursor = 0;
      body.push(lines[lineIndex]);
    }
    found.push({ name: match[1], body: body.join('\n') });
    index = lineIndex;
  }
  return found;
}

test('security header snippet carries the CSP with script-src self', () => {
  assert.match(snippet, /add_header Content-Security-Policy "[^"]*script-src 'self'[^"]*" always;/);
  for (const header of ['X-Frame-Options', 'X-Content-Type-Options', 'Referrer-Policy', 'Permissions-Policy']) {
    assert.ok(snippet.includes(header), `${header} missing from snippet`);
  }
});

test('nginx.conf includes the snippet at server level and moved the inline headers', () => {
  const serverLevel = conf.split(/^\s{4}location\s/m)[0];
  assert.match(serverLevel, INCLUDE);
  assert.doesNotMatch(conf, /add_header\s+Content-Security-Policy\s/, 'CSP must live only in the snippet');
});

test('every location that sets add_header also includes the snippet', () => {
  const withHeaders = locations().filter((loc) => /^\s*add_header\s/m.test(loc.body));
  assert.ok(withHeaders.length >= 4);
  for (const loc of withHeaders) {
    assert.match(loc.body, INCLUDE, `location ${loc.name} must include the security headers`);
  }
});

test('HTML shell, manifest and SPA fallback revalidate; hashed assets stay immutable', () => {
  const byName = Object.fromEntries(locations().map((loc) => [loc.name, loc.body]));
  for (const name of ['= /index.html', '= /manifest.json', '/']) {
    assert.ok(byName[name], `location ${name} missing`);
    assert.match(byName[name], /Cache-Control "no-cache" always;/);
  }
  const assets = locations().find((loc) => loc.name.startsWith('~*'));
  assert.match(assets.body, /public, immutable/);
});

test('detector assets carry the shared headers and no isolation experiment', () => {
  // The detector is single-threaded; the cross-origin isolation experiment for
  // threaded WASM was dropped on 2026-12-02, so no COOP/COEP is served anywhere.
  const detector = locations().find((loc) => loc.name.includes('/detector/'));
  assert.ok(detector, 'location ^~ /detector/ missing');
  assert.match(detector.body, INCLUDE, 'location /detector/ must include the security headers');
  assert.doesNotMatch(conf, /add_header\s+Cross-Origin-(Opener|Embedder)-Policy/);
});

test('a full backup with card photos fits through the restore route', () => {
  const restore = locations().find((loc) => loc.name === '= /api/backup/restore');
  assert.ok(restore, 'location = /api/backup/restore missing');
  assert.match(restore.body, /client_max_body_size 2G;/);
  assert.match(restore.body, /proxy_request_buffering off;/);
});
