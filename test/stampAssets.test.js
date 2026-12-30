'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'stamp-assets.js');

test('stamp-assets rewrites HTML and CSS asset versions from content hashes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-assets-'));
  try {
    fs.writeFileSync(path.join(dir, 'sw.js'), 'self.addEventListener("fetch",()=>{});\n');
    fs.writeFileSync(path.join(dir, 'app.js'), 'navigator.serviceWorker.register("/sw.js");\n');
    fs.writeFileSync(path.join(dir, 'styles.css'), 'body{background:url("/img.svg?v=1")}\n');
    fs.writeFileSync(path.join(dir, 'img.svg'), '<svg></svg>\n');
    fs.writeFileSync(path.join(dir, 'index.html'), '<link rel="stylesheet" href="/styles.css?v=old"><script src="/app.js?v=old"></script>');

    execFileSync(process.execPath, [SCRIPT, dir], { stdio: 'pipe' });

    const hash = rel => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex').slice(0, 12);
    const css = fs.readFileSync(path.join(dir, 'styles.css'), 'utf8');
    const js = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
    const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
    assert.match(css, new RegExp(`/img\\.svg\\?v=${hash('img.svg')}`));
    assert.match(js, new RegExp(`/sw\\.js\\?v=${hash('sw.js')}`));
    assert.match(html, new RegExp(`/styles\\.css\\?v=${hash('styles.css')}`));
    assert.match(html, new RegExp(`/app\\.js\\?v=${hash('app.js')}`));

    // A second run must be stable (no endless version churn).
    const before = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
    const out = execFileSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });
    assert.match(out, /already fresh/);
    assert.equal(fs.readFileSync(path.join(dir, 'index.html'), 'utf8'), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
