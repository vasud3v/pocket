'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function pickRoot() {
  const configured = (
    process.env.MEWPOCKET_TMPDIR ||
    process.env.CATBOX_TMPDIR ||
    process.env.SUBTITLE_TMPDIR ||
    process.env.VAULT_TEMP_DIR ||
    process.env.RUNNER_TEMP ||
    ''
  ).trim();
  if (configured) return configured;
  // GitHub Actions Windows runners expose a large D: data disk; prefer it for temp work.
  if (process.platform === 'win32') {
    const dRoot = 'D:\\mewpocket-tmp';
    try {
      if (fs.existsSync('D:\\')) {
        fs.mkdirSync(dRoot, { recursive: true });
        return dRoot;
      }
    } catch {
      // fall through to os.tmpdir()
    }
  }
  return os.tmpdir();
}

function tmpRoot() {
  const root = pickRoot();
  try { fs.mkdirSync(root, { recursive: true }); } catch {}
  return root;
}

function mkdtempSync(prefix) {
  return fs.mkdtempSync(path.join(tmpRoot(), prefix));
}

async function mkdtemp(prefix) {
  return fs.promises.mkdtemp(path.join(tmpRoot(), prefix));
}

module.exports = { tmpRoot, mkdtemp, mkdtempSync };
