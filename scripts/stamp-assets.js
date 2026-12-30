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
  const hashCache = new Map();
  const resolvedRoot = path.resolve(root);

  function contentHash(filePath) {
    const key = path.resolve(filePath);
    if (hashCache.has(key)) return hashCache.get(key);
    const digest = crypto.createHash('sha256').update(fs.readFileSync(key)).digest('hex').slice(0, 12);
    hashCache.set(key, digest);
    return digest;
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

  function stampAll() {
    const files = walk(resolvedRoot);
    // CSS first: its own content can change when an image/font URL is
    // stamped, and the HTML that points at the CSS must hash the final bytes.
    const cssFiles = files.filter(file => file.toLowerCase().endsWith('.css'));
    const htmlFiles = files.filter(file => file.toLowerCase().endsWith('.html'));
    const changed = [];
    for (const file of [...cssFiles, ...htmlFiles]) {
      const before = fs.readFileSync(file, 'utf8');
      const after = file.toLowerCase().endsWith('.css') ? stampCss(before) : stampHtml(before);
      if (after !== before) {
        fs.writeFileSync(file, after);
        changed.push(path.relative(resolvedRoot, file));
      }
    }
    return changed;
  }

  return { stampAll, stampUrl, stampHtml, stampCss };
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
