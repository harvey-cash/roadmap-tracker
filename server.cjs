const http = require('node:http');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { createHash } = require('node:crypto');
const github = require('./github.cjs');
const { loadRoadmaps, parseIssueUrl } = require('./roadmaps.cjs');

const cacheLimit = 12;
const refreshLimit = 2;
const maxBytes = 1024 * 1024;
const refreshMs = 59000;
const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/tracker.css', ['tracker.css', 'text/css']],
  ['/tracker.mjs', ['tracker.mjs', 'text/javascript']],
  ['/waves.mjs', ['waves.mjs', 'text/javascript']],
]);

function version(body) {
  return createHash('sha256').update(body).digest('hex');
}

function service({
  roadmaps,
  host,
  read = github.read,
  cacheDir = process.env.TRACKER_CACHE || resolve(__dirname, 'roadmap-cache'),
  refreshInterval = refreshMs,
} = {}) {
  const registry = loadRoadmaps(roadmaps);
  const defaultRoadmap = registry.values().next().value;
  const manifest = JSON.stringify([...registry.keys()]);
  const states = new Map();
  let active = 0;
  const file = (number) => join(cacheDir, version(number) + '.json');

  function getState(number) {
    let state = states.get(number);
    if (state) {
      states.delete(number);
    } else {
      if (states.size === cacheLimit) {
        const victim = [...states].find(([, entry]) => !entry.pending);
        if (!victim) return null;
        states.delete(victim[0]);
      }
      state = { next: 0 };
    }
    states.set(number, state);
    return state;
  }

  async function load(number, state) {
    try {
      const path = file(number);
      if ((await fs.stat(path)).size > maxBytes + 4096) return;
      const { at, roadmap } = JSON.parse(await fs.readFile(path, 'utf8'));
      if (
        roadmap?.path !== registry.get(number).path ||
        !Number.isFinite(Date.parse(at)) ||
        !Array.isArray(roadmap.issues) ||
        !Array.isArray(roadmap.external)
      )
        return;
      const body = JSON.stringify(roadmap);
      state.snapshot = { number, at, body, version: version(body) };
    } catch {
      // A missing or unreadable cache is recoverable on the next successful read.
    }
  }

  async function store(snapshot) {
    await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
    const path = file(snapshot.number);
    const body = '{"at":' + JSON.stringify(snapshot.at) + ',"roadmap":' + snapshot.body + '}';
    await fs.writeFile(path + '.tmp', body, { mode: 0o600 });
    await fs.rename(path + '.tmp', path);
    const names = (await fs.readdir(cacheDir)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
    const entries = await Promise.all(
      names.map(async (name) => {
        const target = join(cacheDir, name);
        return { target, time: (await fs.stat(target).catch(() => null))?.mtimeMs ?? 0 };
      }),
    );
    entries.sort((a, b) => b.time - a.time || a.target.localeCompare(b.target));
    await Promise.all(
      entries.slice(cacheLimit).map(({ target }) => fs.rm(target, { force: true })),
    );
  }

  async function refresh(number, state) {
    try {
      const target = registry.get(number);
      const data = await read(target);
      if (data.path !== target.path || data.number !== target.number)
        throw Error('Unexpected GitHub roadmap');
      const body = JSON.stringify(data);
      if (Buffer.byteLength(body) > maxBytes) throw Error('Roadmap exceeds tracker snapshot limit');
      state.snapshot = { number, body, at: new Date().toISOString(), version: version(body) };
      state.warning = '';
    } catch (error) {
      const message = /exceeds tracker/.test(error.message) ? error.message : '';
      state.warning = message || 'GitHub refresh failed · retrying';
      return;
    }
    await store(state.snapshot).catch(() => {
      state.warning = 'Could not save the offline snapshot';
    });
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'",
    );
    if (!/^localhost:\d+$/.test(req.headers.host || '') &&
        (!host || req.headers.host !== host)) {
      res.writeHead(403);
      return res.end();
    }
    if (req.method !== 'GET' || !req.url?.startsWith('/') || req.url.startsWith('//')) {
      res.writeHead(405);
      return res.end();
    }
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/roadmaps') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(manifest);
      }
      const values = url.searchParams.getAll('roadmap');
      const selected = values.length === 0 ? defaultRoadmap : parseIssueUrl(values[0]);
      const number = selected?.url;
      if (['/', '/snapshot'].includes(url.pathname) &&
          (values.length > 1 || !registry.has(number))) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ warning: 'This roadmap is not configured' }));
      }
      const asset = files.get(url.pathname);
      if (asset) {
        const body = await fs.readFile(join(__dirname, asset[0]));
        res.writeHead(200, { 'Content-Type': asset[1] });
        return res.end(body);
      }
      if (url.pathname !== '/snapshot') {
        res.writeHead(404);
        return res.end();
      }
      if (req.headers['sec-fetch-site'] === 'cross-site') {
        res.writeHead(403);
        return res.end();
      }
      const state = getState(number);
      res.setHeader('Content-Type', 'application/json');
      if (!state) {
        res.writeHead(503);
        return res.end(JSON.stringify({ warning: 'Tracker busy · retrying' }));
      }
      if (!state.pending && Date.now() >= state.next && active < refreshLimit) {
        active++;
        state.loaded ??= load(number, state);
        state.pending = state.loaded
          .then(() => refresh(number, state))
          .finally(() => {
            state.next = Date.now() + refreshInterval;
            state.pending = null;
            active--;
          });
      }
      // The initial disk lookup shares the refresh slot. GitHub reads never hold
      // the request open, even for a first visit without a saved snapshot.
      await state.loaded;
      const snapshot = state.snapshot;
      const refreshing = !!state.pending || Date.now() >= state.next;
      const meta = JSON.stringify({
        at: snapshot?.at,
        version: snapshot?.version,
        warning: state.warning,
        refreshing,
      });
      if (snapshot && url.searchParams.get('version') !== snapshot.version)
        return res.end(meta.slice(0, -1) + ',"roadmap":' + snapshot.body + '}');
      return res.end(meta);
    } catch {
      res.writeHead(503);
      return res.end(JSON.stringify({ warning: 'Tracker unavailable · retrying' }));
    }
  });
  server.maxConnections = 64;
  return server;
}
if (require.main === module) {
  const port = Number(process.env.TRACKER_PORT || 4285);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid tracker port');
  service({
    roadmaps: (process.env.TRACKER_ROADMAPS || '').trim().split(/\s+/).filter(Boolean),
    host: process.env.TRACKER_HOST,
  }).listen(port, 'localhost');
}
module.exports = { service };
