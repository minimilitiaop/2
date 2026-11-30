// language: JavaScript (Node.js 18+), file: index.js
// Easyporn web backend — made by Jay.
// Serves ./public and exposes:
//   GET /api/scrape?type=<top|categories|category|page|videos>&url=<encoded>
//   GET /api/img?url=<encoded>       — image proxy (sets Referer)
//   GET /api/stream?url=<encoded>    — HLS/mp4 proxy (rewrites playlists)
//   GET /api/play?stream=<encoded>   — Enigma2 hand-off (stub)
// Scraping mirrors the Enigma2 plugin's regex screens.
// API locked to same-origin, or explicit ALLOWED_ORIGINS (+ X-API-Key).
// Proxy routes are host-locked to *.hd-easyporn.com.

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = path.join(__dirname, 'public');
const SITE = 'https://www.hd-easyporn.com';
const SITE_HOST_RE = /(^|\.)hd-easyporn\.com$/i;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
const API_KEY = process.env.API_KEY || '';

// ---- CORS + guards ------------------------------------------------------

function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host || '';
  try { return new URL(origin).host === host; }
  catch { return false; }
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (isSameOrigin(req)) {
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
    return true;
  }
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'X-API-Key, Content-Type, Range');
    res.setHeader('Vary', 'Origin');
    return true;
  }
  return false;
}

function rejectForbidden(res) {
  const body = 'forbidden';
  res.writeHead(403, { 'Content-Type': 'text/plain', 'Content-Length': body.length });
  res.end(body);
}

function hostAllowed(urlStr) {
  try { return SITE_HOST_RE.test(new URL(urlStr).hostname); }
  catch { return false; }
}

// ---- static -------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif':  'image/gif',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.mp4':  'video/mp4',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts':   'video/mp2t',
};

function serveStatic(res, urlPath) {
  const safe = path.normalize(urlPath).replace(/^(\.\.[\/\\])+/, '');
  const file = path.join(PUBLIC_DIR, safe === '/' || safe === '\\' ? 'index.html' : safe);
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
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
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode} for ${url}`)); }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    }).on('error', reject);
  });
}

// ---- parsers ------------------------------------------------------------

function parseCategories(html) {
  const re = /<div class="cat grid_box.*?<a href="(.*?)".*?<img[^>]*?(?:data-original|src)="(.*?)"[^>]*?alt="(.*?)"/gs;
  const out = []; let m;
  while ((m = re.exec(html)) !== null) {
    out.push({
      url: SITE + m[1],
      thumb: m[2].startsWith('http') ? m[2] : SITE + m[2],
      name: m[3],
    });
  }
  return out;
}

function parsePageItems(html) {
  const re = /<div class="grid_box.*?<a href="(.*?)".*?<img[^>]*?(?:data-original|src)="(.*?)"[^>]*?alt="(.*?)"/gs;
  const out = []; let m;
  while ((m = re.exec(html)) !== null) {
    out.push({
      url: SITE + m[1],
      thumb: m[2].startsWith('http') ? m[2] : SITE + m[2],
      name: m[3],
    });
  }
  return out;
}

function parseVideos(html) {
  const reSrc    = /source src="(.*?)".*?data-label="(.*?)"/gs;
  const rePoster = /<video[^>]*?poster="(.*?)"/s;
  const poster   = (html.match(rePoster) || [])[1] || '';
  const out = []; let m;
  while ((m = reSrc.exec(html)) !== null) {
    out.push({
      url: m[1].startsWith('http') ? m[1] : SITE + m[1],
      poster: poster ? (poster.startsWith('http') ? poster : SITE + poster) : '',
      name: m[2],
    });
  }
  return out;
}

const PARSERS = {
  categories: parseCategories,
  top:        parsePageItems,
  category:   parsePageItems,
  page:       parsePageItems,
  videos:     parseVideos,
};

// ---- helpers ------------------------------------------------------------

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

// ---- image proxy --------------------------------------------------------

function proxyBinary(url, res, extraHeaders = {}) {
  let u;
  try { u = new URL(url); } catch { return sendJson(res, 400, { error: 'bad url' }); }
  const lib = u.protocol === 'https:' ? https : http;
  lib.get(u, { headers: { 'User-Agent': UA, 'Referer': SITE + '/', ...extraHeaders } }, (up) => {
    if (up.statusCode >= 300 && up.statusCode < 400 && up.headers.location) {
      up.resume();
      const next = new URL(up.headers.location, url).toString();
      return proxyBinary(next, res, extraHeaders);
    }
    if (up.statusCode !== 200) { up.resume(); res.writeHead(up.statusCode); return res.end(); }
    res.writeHead(200, {
      'Content-Type': up.headers['content-type'] || 'application/octet-stream',
      'Cache-Control': 'public, max-age=3600',
    });
    up.pipe(res);
  }).on('error', () => { res.writeHead(502); res.end(); });
}

// ---- stream proxy (HLS / mp4) -------------------------------------------

function proxyStream(url, req, res, hops = 0) {
  if (hops > 3) { res.writeHead(502); return res.end('too many redirects'); }
  let u;
  try { u = new URL(url); } catch { return sendJson(res, 400, { error: 'bad url' }); }
  const lib = u.protocol === 'https:' ? https : http;

  const headers = {
    'User-Agent': UA,
    'Referer':    SITE + '/',
    'Origin':     SITE,
    'Accept':     '*/*',
  };
  if (req.headers.range) headers['Range'] = req.headers.range;

  lib.get(u, { headers }, (up) => {
    if (up.statusCode >= 300 && up.statusCode < 400 && up.headers.location) {
      up.resume();
      const next = new URL(up.headers.location, url).toString();
      return proxyStream(next, req, res, hops + 1);
    }
    if (up.statusCode !== 200 && up.statusCode !== 206) {
      up.resume(); res.writeHead(up.statusCode); return res.end();
    }

    const ctype = up.headers['content-type'] || '';
    const isPlaylist = /mpegurl/i.test(ctype) || /\.m3u8(\?|$)/i.test(url);

    if (isPlaylist) {
      const chunks = [];
      up.on('data', c => chunks.push(c));
      up.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const baseDir = url.slice(0, url.lastIndexOf('/') + 1);
        const rewritten = text.split('\n').map(line => {
          const t = line.trim();
          if (!t) return line;
          if (t.startsWith('#')) {
            return line.replace(/URI="([^"]+)"/g, (_, uri) => {
              const abs = uri.startsWith('http') ? uri : new URL(uri, baseDir).toString();
              return `URI="/api/stream?url=${encodeURIComponent(abs)}"`;
            });
          }
          const abs = t.startsWith('http') ? t : new URL(t, baseDir).toString();
          return `/api/stream?url=${encodeURIComponent(abs)}`;
        }).join('\n');
        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Cache-Control': 'no-store',
        });
        res.end(rewritten);
      });
      return;
    }

    const passHeaders = {
      'Content-Type': ctype || 'application/octet-stream',
      'Cache-Control': 'no-store',
    };
    if (up.headers['content-length']) passHeaders['Content-Length'] = up.headers['content-length'];
    if (up.headers['content-range'])  passHeaders['Content-Range']  = up.headers['content-range'];
    if (up.headers['accept-ranges'])  passHeaders['Accept-Ranges']  = up.headers['accept-ranges'];
    res.writeHead(up.statusCode, passHeaders);
    up.pipe(res);
  }).on('error', () => { res.writeHead(502); res.end(); });
}

// ---- server -------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const isApi  = parsed.pathname.startsWith('/api/');

  if (req.method === 'OPTIONS') {
    if (!applyCors(req, res)) return rejectForbidden(res);
    res.writeHead(204); return res.end();
  }

  if (isApi) {
    if (!applyCors(req, res)) return rejectForbidden(res);
    if (!isSameOrigin(req)) {
      const key = req.headers['x-api-key'];
      if (!API_KEY || key !== API_KEY) return rejectForbidden(res);
    }
    if (req.method !== 'GET') {
      res.writeHead(405); return res.end('method not allowed');
    }
  }

  // ---- /api/scrape ----
  if (parsed.pathname === '/api/scrape') {
    const type   = parsed.searchParams.get('type');
    const target = parsed.searchParams.get('url');
    if (!type || !target) return sendJson(res, 400, { error: 'type and url required' });
    const parser = PARSERS[type];
    if (!parser) return sendJson(res, 400, { error: `unknown type: ${type}` });
    if (!hostAllowed(target)) return sendJson(res, 403, { error: 'host not allowed' });
    try {
      const html = await fetchText(target);
      return sendJson(res, 200, parser(html));
    } catch (e) {
      return sendJson(res, 502, { error: String(e && e.message || e) });
    }
  }

  // ---- /api/img ----
  if (parsed.pathname === '/api/img') {
    const target = parsed.searchParams.get('url');
    if (!target) return sendJson(res, 400, { error: 'url required' });
    if (!hostAllowed(target)) return sendJson(res, 403, { error: 'host not allowed' });
    return proxyBinary(target, res, { 'Referer': SITE + '/' });
  }

  // ---- /api/stream ----
  if (parsed.pathname === '/api/stream') {
    const target = parsed.searchParams.get('url');
    if (!target) return sendJson(res, 400, { error: 'url required' });
    if (!hostAllowed(target)) return sendJson(res, 403, { error: 'host not allowed' });
    return proxyStream(target, req, res);
  }

  // ---- /api/play (Enigma2 stub) ----
  if (parsed.pathname === '/api/play') {
    const stream = parsed.searchParams.get('stream');
    if (!stream) return sendJson(res, 400, { error: 'stream required' });
    console.log(`[play] ${stream}`);
    return sendJson(res, 200, { ok: true, stream });
  }

  // ---- static ----
  if (req.method === 'GET') return serveStatic(res, parsed.pathname);

  res.writeHead(405); res.end('method not allowed');
});

server.listen(PORT, () => {
  console.log(`easyporn web — made by Jay — http://localhost:${PORT}`);
  console.log(`static: ${PUBLIC_DIR}`);
  console.log(`allowed origins: ${ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS.join(', ') : 'same-origin only'}`);
  console.log(`api key: ${API_KEY ? 'required for cross-origin' : 'not set'}`);
  console.log(`proxy host lock: *.hd-easyporn.com`);
});
