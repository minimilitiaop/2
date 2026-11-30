// language: JavaScript (Node.js 18+), file: index.js
// Easyporn web backend — made by Jay.
// Serves ./public and exposes:
//   GET /api/scrape?type=<top|categories|category|page|videos>&url=<encoded>
//   GET /api/play?stream=<encoded>
// Scraping mirrors the Enigma2 plugin's regex screens.

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = path.join(__dirname, 'public');
const SITE = 'https://www.hd-easyporn.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

// ---- static --------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
};

function serveStatic(res, urlPath) {
  const safe = path.normalize(urlPath).replace(/^(\.\.[\/\\])+/, '');
  const file = path.join(PUBLIC_DIR, safe === '/' || safe === '\\' ? 'index.html' : safe);
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); return res.end('forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---- fetch ---------------------------------------------------------------

function fetchText(url, hops = 0) {
  return new Promise((resolve, reject) => {
    if (hops > 3) return reject(new Error('too many redirects'));
    https.get(url, { headers: { 'User-Agent': UA, 'Accept': 'text/html' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const next = new URL(res.headers.location, url).toString();
        res.resume();
        return fetchText(next, hops + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    }).on('error', reject);
  });
}

// ---- parsers (ported from the Python plugin) -----------------------------

function parseCategories(html) {
  const re = /<div class="cat grid_box.*?<a href="(.*?)".*?alt="(.*?)"/gs;
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) out.push({ url: SITE + m[1], name: m[2] });
  return out;
}

function parsePageItems(html) {
  const re = /<div class="grid_box.*?a href="(.*?)".*?alt="(.*?)"/gs;
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) out.push({ url: SITE + m[1], name: m[2] });
  return out;
}

function parseVideos(html) {
  const re = /source src="(.*?)".*?data-label="(.*?)"/gs;
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) out.push({ url: SITE + m[1], name: m[2] });
  return out;
}

const PARSERS = {
  categories: parseCategories,
  top:        parsePageItems,
  category:   parsePageItems,
  page:       parsePageItems,
  videos:     parseVideos,
};

// ---- helpers -------------------------------------------------------------

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

// ---- server --------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (parsed.pathname === '/api/scrape') {
    const type   = parsed.searchParams.get('type');
    const target = parsed.searchParams.get('url');
    if (!type || !target) return sendJson(res, 400, { error: 'type and url required' });
    const parser = PARSERS[type];
    if (!parser) return sendJson(res, 400, { error: `unknown type: ${type}` });
    try {
      const html = await fetchText(target);
      return sendJson(res, 200, parser(html));
    } catch (e) {
      return sendJson(res, 502, { error: String(e && e.message || e) });
    }
  }

  if (parsed.pathname === '/api/play') {
    const stream = parsed.searchParams.get('stream');
    if (!stream) return sendJson(res, 400, { error: 'stream required' });
    // Hook into Enigma2 here. Three paths, pick one per deployment:
    //   1) drop an .m3u into /tmp and signal the receiver
    //   2) POST to OpenWebif  /web/zap?sRef=<service-ref>
    //   3) socket into the plugin's Playstream1 session
    console.log(`[play] ${stream}`);
    return sendJson(res, 200, { ok: true, stream });
  }

  if (req.method === 'GET') return serveStatic(res, parsed.pathname);

  res.writeHead(405); res.end('method not allowed');
});

server.listen(PORT, () => {
  console.log(`easyporn web — made by Jay — http://localhost:${PORT}`);
  console.log(`static: ${PUBLIC_DIR}`);
});
