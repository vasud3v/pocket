'use strict';

// Minimal Chrome DevTools Protocol driver.
//
// Why this exists: the archive login needs a browser the *user* can type into
// (phone number, SMS code on my.telegram.org), while the agent needs to read the
// resulting page and fill the app form. Headless automation cannot do that, so
// Chrome is launched normally with --remote-debugging-port and this script
// attaches to it.
//
// Deliberately tiny: list targets, evaluate an expression, navigate, click by
// selector, fill a field. Node 24 has a built-in WebSocket, so there is no
// dependency to install.
//
// Usage:
//   node scripts/cdp.js list
//   node scripts/cdp.js text   [--match my.telegram.org]
//   node scripts/cdp.js eval   "<js expression>" [--match ...]
//   node scripts/cdp.js goto   "https://..." [--match ...]
//   node scripts/cdp.js fill   "<css>" "<value>" [--match ...]
//   node scripts/cdp.js click  "<css>" [--match ...]

const PORT = Number(process.env.CDP_PORT || 9222);

function parseArgs(argv) {
  const args = { positional: [], match: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--match') args.match = String(argv[++i] || '');
    else args.positional.push(argv[i]);
  }
  return args;
}

async function targets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  if (!res.ok) throw new Error(`CDP not reachable on ${PORT} (${res.status}). Is Chrome running with --remote-debugging-port?`);
  return res.json();
}

async function pickPage(match) {
  const list = await targets();
  const pages = list.filter(t => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pages.length) throw new Error('no page targets; open a tab first');
  if (!match) return pages[0];
  const found = pages.find(p => String(p.url || '').includes(match)) || pages.find(p => String(p.title || '').includes(match));
  if (!found) throw new Error(`no page matching "${match}". Open tabs: ${pages.map(p => p.url).join(', ')}`);
  return found;
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map();
    let nextId = 1;
    const timeout = setTimeout(() => reject(new Error('CDP connect timeout')), 10_000);
    ws.addEventListener('open', () => {
      clearTimeout(timeout);
      resolve({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
            setTimeout(() => { if (pending.delete(id)) rej(new Error(`${method} timed out`)); }, 30_000);
          });
        },
        close: () => ws.close(),
      });
    });
    ws.addEventListener('message', event => {
      const data = JSON.parse(event.data);
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      if (data.error) entry.rej(new Error(data.error.message));
      else entry.res(data.result);
    });
    ws.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('CDP socket error')); });
  });
}

async function evaluate(expression) {
  const args = parseArgs(process.argv.slice(3));
  const page = await pickPage(args.match);
  const client = await connect(page.webSocketDebuggerUrl);
  try {
    const result = await client.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true, userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception && result.exceptionDetails.exception.description || 'evaluation failed');
    }
    return result.result && result.result.value;
  } finally {
    client.close();
  }
}

const HELPERS = `
  window.__cdpFill = (selector, value) => {
    const el = document.querySelector(selector);
    if (!el) return 'missing:' + selector;
    const setter = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value');
    if (setter && setter.set) setter.set.call(el, value); else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  };
  window.__cdpClick = selector => {
    const el = document.querySelector(selector);
    if (!el) return 'missing:' + selector;
    el.click();
    return 'ok';
  };
`;

async function main() {
  const command = process.argv[2] || 'list';
  const args = parseArgs(process.argv.slice(3));

  if (command === 'list') {
    const list = await targets();
    for (const target of list) {
      if (target.type !== 'page') continue;
      console.log(`${String(target.title || '').slice(0, 60).padEnd(60)} ${target.url}`);
    }
    return;
  }

  if (command === 'text') {
    const text = await evaluate('document.body ? document.body.innerText.slice(0, 4000) : ""');
    console.log(text);
    return;
  }

  if (command === 'eval') {
    const value = await evaluate(args.positional[0] || 'document.title');
    console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    return;
  }

  if (command === 'goto') {
    const page = await pickPage(args.match);
    const client = await connect(page.webSocketDebuggerUrl);
    try {
      await client.send('Page.enable');
      await client.send('Page.navigate', { url: args.positional[0] });
      console.log(`navigated ${page.url} -> ${args.positional[0]}`);
    } finally {
      client.close();
    }
    return;
  }

  if (command === 'fill') {
    const value = await evaluate(`${HELPERS} window.__cdpFill(${JSON.stringify(args.positional[0] || '')}, ${JSON.stringify(args.positional[1] || '')})`);
    console.log(value);
    return;
  }

  if (command === 'click') {
    const value = await evaluate(`${HELPERS} window.__cdpClick(${JSON.stringify(args.positional[0] || '')})`);
    console.log(value);
    return;
  }

  console.error(`unknown command "${command}"`);
  process.exitCode = 1;
}

main().catch(error => {
  console.error(`cdp: ${error.message}`);
  process.exitCode = 1;
});

module.exports = { targets, pickPage, connect, evaluate, PORT };
