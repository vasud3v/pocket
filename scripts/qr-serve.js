'use strict';

// Serve the rotating login QR on a local page that refreshes itself.
//
// Telegram invalidates a login QR every ~30 seconds and hands the client a new
// token. A saved PNG goes stale, so the operator would have to reopen the file
// constantly. This serves the current .tg-qr.png behind a page that reloads the
// image every 2 s and the page every 10 s, from 127.0.0.1 only.
//
// Run:  node scripts/qr-serve.js [port]
// Then open http://127.0.0.1:3999 and scan with the target account's Telegram
// app: Settings > Devices > Link Desktop Device.

const fs = require('fs');
const http = require('http');
const path = require('path');

const PORT = Number(process.argv[2] || process.env.QR_PORT || 3999);
const PNG = path.resolve('.tg-qr.png');

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Telegram archive login</title>
<style>
 body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1115;color:#e6e6e6;
      font:14px/1.5 system-ui,sans-serif}
 .wrap{text-align:center;padding:24px}
 h1{font-size:16px;font-weight:600;margin:0 0 4px}
 p{margin:0 0 16px;color:#9aa4b2;font-size:13px}
 img{width:min(70vw,420px);height:auto;background:#fff;padding:12px;border-radius:12px}
 .hint{margin-top:14px;color:#6b7280;font-size:12px}
</style></head>
<body><div class="wrap">
 <h1>Scan to log in the archive account</h1>
 <p>Telegram &rsaquo; Settings &rsaquo; Devices &rsaquo; Link Desktop Device</p>
 <img id="qr" src="/qr.png" alt="login QR">
 <div class="hint" id="st">waiting for the first QR…</div>
</div>
<script>
 let n = 0;
 async function tick(){
   try{
     const res = await fetch('/state', {cache:'no-store'});
     const state = await res.json();
     if (state.mtime !== n) { n = state.mtime; document.getElementById('qr').src = '/qr.png?t=' + n; }
     document.getElementById('st').textContent = state.done
       ? 'LOGIN COMPLETE — you can close this tab'
       : 'QR refreshes itself every ~30 s. Keep this tab open.';
   }catch(e){ document.getElementById('st').textContent = 'server stopped'; }
 }
 tick(); setInterval(tick, 2000);
</script></body></html>`;

function mtimeMs() {
  try { return Math.floor(fs.statSync(PNG).mtimeMs); } catch { return 0; }
}

const server = http.createServer((req, res) => {
  const url = String(req.url || '/').split('?')[0];
  if (url === '/state') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ mtime: mtimeMs(), done: fs.existsSync(path.resolve('.tg-session')) }));
    return;
  }
  if (url === '/qr.png') {
    try {
      const body = fs.readFileSync(PNG);
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'content-length': body.length });
      res.end(body);
    } catch {
      res.writeHead(404, { 'cache-control': 'no-store' });
      res.end('no qr yet');
    }
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(PAGE);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`QR page: http://127.0.0.1:${PORT}`);
});
