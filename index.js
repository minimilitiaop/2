// language: JavaScript (Node.js 18+), file: index.js
// Easyporn web backend — made by Jay.
// Cookie jar + Referer + play-endpoint resolution. No third-party API use.

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = path.join(__dirname, 'public');
const SITE = 'https://www.hd-easyporn.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
const API_KEY = process.env.API_KEY || '';

// ---- cookie jar ---------------------------------------------------------

const cookieJar = new Map();

function storeCookies(setCookie) {
  if (!setCookie) return;
  const list = Array.isArray(setCookie) ? setCookie : [setCookie];
  for (const line of list) {
    const [pair] = line.split(';');
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    cookieJar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

function cookieHeader() {
  return [...cookieJar].map(([k, v]) => `${k}=${v}`).join('; ');
}

// ---- fetch with jar -----------------------------------------------------

function fetchText(url, extra = {}, hops = 0) {
  return new Promise((resolve, reject) => {
    if (hops > 3) return reject(new Error('too many redirects'));
    const headers = {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      ...extra,
    };
    if (cookieJar.size) headers['Cookie'] = cookieHeader();

    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    lib.get(u, { headers }, (res) => {
      if (res.headers['set-cookie']) storeCookies(res.headers['set-cookie']);
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const next = new URL(res.headers.location, url).toString();
        res.resume();
        return fetchText(next, extra, hops + 1).then(resolve, reject);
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

// ---- resolve a video page → direct stream URL ---------------------------
// Takes a /videos/... page URL, extracts video_id, hits the event view
// endpoint to warm the cookie, then hits playVideo to get the real source.

async function resolveStream(pageUrl) {
  // 1. Load the page — this also hands us a fresh tb cookie via redirects
  const html = await fetchText(pageUrl, { 'Referer': SITE + '/' });

  // 2. Find video_id from the URL or from the HTML
  let videoId = null;
  const idFromUrl = pageUrl.match(/-(\d+)\/?$/);
  if (idFromUrl) videoId = idFromUrl[1];
  if (!videoId) {
    const idFromHtml = html.match(/video_id[=:"'\s]+(\d+)/);
    if (idFromHtml) videoId = idFromHtml[1];
  }

  // 3. Warm the cookie via /event/?action=view
  if (videoId) {
    try {
      await fetchText(`${SITE}/event/?action=view&video_id=${videoId}`, {
        'Referer': pageUrl,
        'X-Requested-With': 'XMLHttpRequest',
      });
    } catch (e) { /* non-fatal */ }
  }

  // 4. Try playVideo endpoint (what your screenshot shows firing)
  if (videoId) {
    try {
      const playResp = await fetchText(`${SITE}/event/?action=playVideo&vast=1`, {
        'Referer': pageUrl,
        'X-Requested-With': 'XMLHttpRequest',
        'Accept': 'application/json, text/plain, */*',
      });
      // playVideo may return JSON {url:"..."} or plain text with m3u8/mp4
      const jsonMatch = playResp.match(/"url"\s*:\s*"([^"]+)"/);
      if (jsonMatch) return decodeURIComponent(jsonMatch[1].replace(/\\\//g, '/'));
      const mp4 = playResp.match(/https?:\/\/[^"'\s]+\.mp4[^"'\s]*/);
      if (mp4) return mp4[0];
      const m3u8 = playResp.match(/https?:\/\/[^"'\s]+\.m3u8[^"'\s]*/);
      if (m3u8) return m3u8[0];
    } catch (e) { /* fall through */ }
  }

  // 5. Fall back: scan the HTML for any media URL
  const direct = html.match(/(?:source\s+src|file|src)\s*[:=]\s*["']([^"']+\.(?:mp4|m3u8)[^"']*)["']/i);
  if (direct) {
    return direct[1].startsWith('http') ? direct[1] : SITE + direct[1];
  }
  throw new Error('could not resolve stream URL');
}

// ---- parsers ------------------------------------------------------------

function parseCategories(html) {
  const re = /<div class="cat grid_box.*?<a href="(.*?)".*?<img[^>]*?(?:data-original|src)="(.*?)"[^>]*?alt="(.*?)"/gs;
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    out.push({
      url:   m[1].startsWith('http') ? m[1] : SITE + m[1],
      thumb: m[2].startsWith('http') ? m[2] : SITE + m[2],
      name:  m[3],
    });
  }
  return out;
}

function parsePageItems(html) {
  const re = /<div class="grid_box.*?<a href="(.*?)".*?<img[^>]*?(?:data-original|src)="(.*?)"[^>]*?alt="(.*?)"/gs;
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    out.push({
      url:   m[1].startsWith('http') ? m[1] : SITE + m[1],
      thumb: m[2].startsWith('http') ? m[2] : SITE + m[2],
      name:  m[3],
    });
  }
  return out;
}

function parseVideos(html) {
  // list videos on a /videos/ page — no direct source here, front-end will
  // call /api/play to resolve the stream on click
  const re = /<a href="(\/videos\/[^"]+)"[^>]*title="([^"]+)"/gs;
  const out = [];
  const seen = new Set();
  let m;
  while ((m = re.exec(html)) !== null) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push({ url: SITE + m[1], name: m[2] });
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

// ---- binary proxy (images) ----------------------------------------------

function proxyBinary(url, req, res) {
  let u;
  try { u = new URL(url); } catch { return sendJson(res, 400, { error: 'bad url' }); }
  if (!/\.hd-easyporn\.com$/.test(u.hostname)) {
    return sendJson(res, 403, { error: 'host not allowed' });
  }
  const headers = {
    'User-Agent': UA,
    'Referer':    SITE + '/',
    'Accept':     'image/avif,image/webp,image/*,*/*;q=0.8',
  };
  if (cookieJar.size) headers['Cookie'] = cookieHeader();
  if (req.headers['range']) headers['Range'] = req.headers['range'];

  const lib = u.protocol === 'https:' ? https : http;
  lib.get(u, { headers }, (up) => {
    if (up.headers['set-cookie']) storeCookies(up.headers['set-cookie']);
    if (up.statusCode >= 300 && up.statusCode < 400 && up.headers.location) {
      up.resume();
      return proxyBinary(new URL(up.headers.location, url).toString(), req, res);
    }
    if (up.statusCode !== 200 && up.statusCode !== 206) {
      up.resume(); res.writeHead(up.statusCode); return res.end();
    }
    res.writeHead(up.statusCode, {
      'Content-Type': up.headers['content-type'] || 'application/octet-stream',
      'Cache-Control': 'public, max-age=3600',
    });
    up.pipe(res);
  }).on('error', () => { res.writeHead(502); res.end(); });
}

// ---- stream proxy (m3u8 rewrite / mp4 range) ----------------------------

function proxyStream(url, req, res) {
  let u;
  try { u = new URL(url); } catch { return sendJson(res, 400, { error: 'bad url' }); }

  const headers = {
    'User-Agent': UA,
    'Referer':    SITE + '/',
    'Accept':     '*/*',
    'Origin':     SITE,
  };
  if (cookieJar.size) headers['Cookie'] = cookieHeader();
  if (req.headers['range']) headers['Range'] = req.headers['range'];

  const lib = u.protocol === 'https:' ? https : http;
  lib.get(u, { headers }, (up) => {
    if (up.headers['set-cookie']) storeCookies(up.headers['set-cookie']);
    if (up.statusCode >= 300 && up.statusCode < 400 && up.headers.location) {
      up.resume();
      return proxyStream(new URL(up.headers.location, url).toString(), req, res);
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
          if (!t || t.startsWith('#')) {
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

    const passHeaders = { 'Content-Type': ctype || 'application/octet-stream', 'Cache-Control': 'no-store' };
    for (const h of ['content-length', 'content-range', 'accept-ranges']) {
      if (up.headers[h]) passHeaders[h.replace(/(^|-)(\w)/g, (_, a, b) => a + b.toUpperCase())] = up.headers[h];
    }
    res.writeHead(up.statusCode, passHeaders);
    up.pipe(res);
  }).on('error', () => { res.writeHead(502); res.end(); });
}

// ---- CORS + guards ------------------------------------------------------

function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === (req.headers.host || ''); } catch { return false; }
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
    res.setHeader('Access-Control-Allow-Headers', 'X-API-Key, Content-Type');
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

// ---- static -------------------------------------------------------------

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
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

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
    if (req.method !== 'GET') { res.writeHead(405); return res.end('method not allowed'); }
  }

  // images
  if (parsed.pathname === '/api/img') {
    const target = parsed.searchParams.get('url');
    if (!target) return sendJson(res, 400, { error: 'url required' });
    return proxyBinary(target, req, res);
  }

  // stream proxy (segments + playlists — called after /api/play resolves)
  if (parsed.pathname === '/api/stream') {
    const target = parsed.searchParams.get('url');
    if (!target) return sendJson(res, 400, { error: 'url required' });
    return proxyStream(target, req, res);
  }

  // scrape listing pages
  if (parsed.pathname === '/api/scrape') {
    const type   = parsed.searchParams.get('type');
    const target = parsed.searchParams.get('url');
    if (!type || !target) return sendJson(res, 400, { error: 'type and url required' });
    const parser = PARSERS[type];
    if (!parser) return sendJson(res, 400, { error: `unknown type: ${type}` });
    try {
      const html = await fetchText(target, { 'Referer': SITE + '/' });
      return sendJson(res, 200, parser(html));
    } catch (e) {
      return sendJson(res, 502, { error: String(e && e.message || e) });
    }
  }

  // resolve a video page to a direct stream URL
  if (parsed.pathname === '/api/play') {
    const pageUrl = parsed.searchParams.get('url');
    if (!pageUrl) return sendJson(res, 400, { error: 'url required' });
    try {
      const streamUrl = await resolveStream(pageUrl);
      // hand back the proxied URL — browser plays /api/stream?url=...
      return sendJson(res, 200, {
        ok: true,
        stream: `/api/stream?url=${encodeURIComponent(streamUrl)}`,
        direct: streamUrl,
      });
    } catch (e) {
      return sendJson(res, 502, { error: String(e && e.message || e) });
    }
  }

  if (req.method === 'GET') return serveStatic(res, parsed.pathname);
  res.writeHead(405); res.end('method not allowed');
});

server.listen(PORT, () => {
  console.log(`easyporn web — made by Jay — http://localhost:${PORT}`);
  console.log(`static: ${PUBLIC_DIR}`);
  console.log(`allowed origins: ${ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS.join(', ') : 'same-origin only'}`);
  console.log(`api key: ${API_KEY ? 'required for cross-origin' : 'not set'}`);
});
