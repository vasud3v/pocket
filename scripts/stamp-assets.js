'use strict';

// Deploy-time cache busting for the static frontend.
//
// The edge Worker and Express both serve `?v=...` assets as immutable for a
// year. That is only safe when the `v` value follows the file's contents:
// a hand-maintained version (app.js?v=mewpocket-57) stays the same across
// commits, so browsers keep the old JS for up to a year while index.html is
// fresh. This script rewrites every local asset reference in CSS and HTML to
// include a short SHA-256 content hash, so any changed asset gets a brand-new
// URL on every deploy, even if nobody remembered to bump a version string.
//
// It is deliberately stdlib-only: the deploy workflows run it before
// `wrangler deploy` on both the Ubuntu and Windows runners.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_ROOT = path.resolve(__dirname, '..', 'public');
const SKIP_DIRS = new Set(['vendor', 'assets', '.git', 'node_modules']);
const STAMPABLE_EXT = /\.(?:css|mjs|js|json|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|mp3|mp4|webm|wasm)$/i;

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return out; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function makeStamper(root) {
  const resolvedRoot = path.resolve(root);

  function contentHash(filePath) {
    // No cache across passes: JS/CSS are rewritten during the run and HTML
    // must hash their final bytes, not the pre-stamp version.
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, 12);
  }

  function stampUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    // Only same-origin root-relative asset URLs are ours to rewrite. Leave
    // absolute URLs, protocol-relative URLs, data:, fragments and API routes
    // (which do not exist as files under public/) untouched.
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) return null;
    let pathname = rawUrl;
    let search = '';
    let hash = '';
    const hashAt = pathname.indexOf('#');
    if (hashAt !== -1) { hash = pathname.slice(hashAt); pathname = pathname.slice(0, hashAt); }
    const queryAt = pathname.indexOf('?');
    if (queryAt !== -1) { search = pathname.slice(queryAt + 1); pathname = pathname.slice(0, queryAt); }
    if (!STAMPABLE_EXT.test(pathname)) return null;
    let relative;
    try { relative = decodeURIComponent(pathname.slice(1)); } catch { return null; }
    if (relative.includes('..')) return null;
    const full = path.resolve(resolvedRoot, relative);
    if (!full.startsWith(resolvedRoot + path.sep)) return null;
    let stat;
    try { stat = fs.statSync(full); } catch { return null; }
    if (!stat.isFile()) return null;

    const version = contentHash(full);
    const params = search.split('&').filter(Boolean).filter(part => part.split('=')[0] !== 'v');
    params.push(`v=${version}`);
    return `${pathname}?${params.join('&')}${hash}`;
  }

  function stampHtml(text) {
    return text.replace(/(\b(?:src|href)\s*=\s*)(["'])([^"']+)\2/gi, (match, prefix, quote, value) => {
      const stamped = stampUrl(value);
      return stamped ? `${prefix}${quote}${stamped}${quote}` : match;
    });
  }

  function stampCss(text) {
    return text.replace(/url\(\s*(["']?)([^)"']+)\1\s*\)/gi, (match, quote, value) => {
      const stamped = stampUrl(value.trim());
      if (!stamped) return match;
      return `url(${quote}${stamped}${quote})`;
    });
  }

  function stampJs(text) {
    // Rewrite original asset string literals (e.g. /sw.js, /assets/logo.svg)
    // only when the path resolves to a real file under public/. API routes and
    // page links do not exist there and are left untouched.
    return text.replace(/(["'])(\/[^"'\\\s?#]+)(\?[^"'\\\s#]*)?(#[^"'\\\s]*)?\1/g, (match, quote, pathname, search = '', hash = '') => {
      const candidate = `${pathname}${search}${hash}`;
      const stamped = stampUrl(candidate);
      if (!stamped) return match;
      return `${quote}${stamped}${quote}`;
    });
  }

  function stampAll() {
    const files = walk(resolvedRoot);
    // JS first (it can reference sw.js/assets and change its own bytes), then
    // CSS (url(...) references), then HTML so each layer hashes final bytes.
    const jsFiles = files.filter(file => /\.m?js$/i.test(file));
    const cssFiles = files.filter(file => file.toLowerCase().endsWith('.css'));
    const htmlFiles = files.filter(file => file.toLowerCase().endsWith('.html'));
    const changed = new Set();
    const runPass = list => {
      for (const file of list) {
        const before = fs.readFileSync(file, 'utf8');
        const lower = file.toLowerCase();
        const after = lower.endsWith('.css') ? stampCss(before) : lower.endsWith('.html') ? stampHtml(before) : stampJs(before);
        if (after !== before) {
          fs.writeFileSync(file, after);
          changed.add(path.relative(resolvedRoot, file));
        }
      }
    };
    // Two passes let a JS -> asset -> JS chain settle (e.g. app.js -> sw.js).
    runPass([...jsFiles, ...cssFiles, ...htmlFiles]);
    runPass([...jsFiles, ...cssFiles, ...htmlFiles]);
    return [...changed];
  }

  return { stampAll, stampUrl, stampHtml, stampCss, stampJs };
}

if (require.main === module) {
  const root = path.resolve(process.argv[2] || DEFAULT_ROOT);
  const changed = makeStamper(root).stampAll();
  if (changed.length) {
    console.log(`[stamp-assets] updated ${changed.length} file(s): ${changed.join(', ')}`);
  } else {
    console.log('[stamp-assets] static asset versions already fresh');
  }
}

module.exports = { makeStamper, DEFAULT_ROOT };
