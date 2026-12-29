const { createHash, randomBytes } = require('node:crypto');
const { parseRepositoryUrl } = require('./roadmaps.cjs');

const { openSessions } = require('./github-sessions.cjs');

const github = 'https://github.com';
const api = 'https://api.github.com';
const paths = Object.freeze({
  status: '/github-auth/status',
  start: '/github-auth/start',
  callback: '/github-auth/callback',
  signOut: '/github-auth/sign-out',
});
const flowCookie = '__Host-tracker-github-flow';
const sessionCookie = '__Host-tracker-github-session';
const flowLifetime = 300;
const sessionLifetime = 48 * 60 * 60;
const maxEntries = 64;

function repositoryName(value) {
  if (typeof value !== 'string') return null;
  return parseRepositoryUrl(github + '/' + value)?.repository ?? null;
}

function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function authConfig(env) {
  const {
    TRACKER_GITHUB_AUTH_CLIENT_ID: clientId,
    TRACKER_GITHUB_AUTH_CLIENT_SECRET: clientSecret,
    TRACKER_GITHUB_AUTH_ORIGIN: origin,
    TRACKER_GITHUB_AUTH_OPERATORS: rawOperators,
  } = env;
  if (![clientId, clientSecret, origin, rawOperators].some(Boolean)) return null;
  if (!clientId || !clientSecret || !origin || !rawOperators)
    throw Error('Configure all TRACKER_GITHUB_AUTH settings to enable GitHub sign-in');
  const url = URL.parse(origin);
  if (!url || url.protocol !== 'https:' || url.origin !== origin)
    throw Error('Use an exact HTTPS origin in TRACKER_GITHUB_AUTH_ORIGIN');

  const operators = new Map();
  try {
    const parsed = JSON.parse(rawOperators);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error();
    for (const [name, users] of Object.entries(parsed)) {
      const repository = repositoryName(name);
      if (!repository || operators.has(repository) || !Array.isArray(users) ||
          !users.length || !users.every(positiveId)) throw Error();
      operators.set(repository, new Set(users));
    }
    if (!operators.size) throw Error();
  } catch {
    throw Error('Use a JSON object mapping OWNER/REPO to GitHub account IDs in TRACKER_GITHUB_AUTH_OPERATORS');
  }
  return { clientId, clientSecret, origin, operators };
}

function nonce() {
  return randomBytes(32).toString('base64url');
}

function cookie(name, value, seconds) {
  return name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + seconds;
}

function cookieValue(req, name) {
  const prefix = name + '=';
  const values = (req.headers.cookie || '').split(';').map((item) => item.trim())
    .filter((item) => item.startsWith(prefix)).map((item) => item.slice(prefix.length));
  return values.length === 1 && /^[\w-]{43}$/.test(values[0]) ? values[0] : '';
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function createGitHubAuth(config, { fetch: request = fetch, now = Date.now, sessionDir } = {}) {
  const { origin, clientId, clientSecret, operators } = config;
  const host = new URL(origin).host;
  const redirectUri = origin + paths.callback;
  const flows = new Map();
  const { sessions, save } = openSessions(sessionDir, config);
  const refreshing = new Map();

  function revoke(id) {
    if (sessions.delete(id)) save();
  }

  function sameOrigin(req) {
    return req.headers.host === host && req.headers.origin === origin &&
      (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin');
  }

  function prune() {
    const size = sessions.size;
    const current = now();
    for (const entries of [flows, sessions])
      for (const [id, entry] of entries)
        if (entry.expiresAt <= current) entries.delete(id);
    if (sessions.size !== size) save();
  }
  prune();

  function set(entries, id, entry) {
    if (entries.size >= maxEntries) entries.delete(entries.keys().next().value);
    entries.set(id, entry);
  }

  async function githubJson(url, options) {
    const response = await request(url, { redirect: 'error', ...options });
    if (!response.ok) {
      const error = Error('GitHub authorization request failed');
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  function get(path, token, signal) {
    return githubJson(api + path, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + token,
        'X-GitHub-Api-Version': '2026-03-10',
      },
      signal,
    });
  }

  async function find(path, property, token, signal, matches) {
    for (let page = 1; page <= 5; page++) {
      const data = await get(path + '?per_page=100&page=' + page, token, signal);
      const items = data?.[property];
      if (!Array.isArray(items)) throw Error('Invalid GitHub authorization response');
      const match = items.find(matches);
      if (match || items.length < 100) return match;
    }
  }

  function credentials(result, deadline = Infinity) {
    if (typeof result?.access_token !== 'string' || !/^ghu_[A-Za-z0-9_]+$/.test(result.access_token) ||
        result.token_type !== 'bearer' || !positiveId(result.expires_in))
      throw Error('Expected an expiring GitHub App user access token');
    const start = now();
    const tokenExpiresAt = start + result.expires_in * 1000;
    const refreshToken = typeof result.refresh_token === 'string' &&
      /^ghr_[A-Za-z0-9_]+$/.test(result.refresh_token) && positiveId(result.refresh_token_expires_in)
      ? result.refresh_token : undefined;
    const expiresAt = Math.min(deadline, start + sessionLifetime * 1000,
      refreshToken ? start + result.refresh_token_expires_in * 1000 : tokenExpiresAt);
    return { token: result.access_token, tokenExpiresAt, refreshToken, expiresAt };
  }

  async function rotate(id, session) {
    const result = await githubJson(github + '/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret,
        grant_type: 'refresh_token', refresh_token: session.refreshToken,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (sessions.get(id) !== session || session.expiresAt <= now()) return;
    if (result?.error === 'bad_refresh_token') return revoke(id);
    Object.assign(session, credentials(result, session.expiresAt));
    save();
  }

  // GitHub rotates both tokens together. Parallel previews and status
  // requests must share the same exchange for a given browser session.
  function ensureToken(id, session) {
    if (!session.refreshToken || session.tokenExpiresAt > now() + 60000) return;
    if (!refreshing.has(id))
      refreshing.set(id, rotate(id, session).finally(() => refreshing.delete(id)));
    return refreshing.get(id);
  }

  async function permission(req, repository) {
    prune();
    const sessionId = cookieValue(req, sessionCookie);
    const session = sessions.get(sessionId);
    if (!session) return { session: null, allowed: false, unavailable: false };
    let allowed = false;
    let unavailable = false;
    if (operators.get(repository)?.has(session.id)) {
      let token;
      try {
        await ensureToken(sessionId, session);
        if (sessions.get(sessionId) !== session || session.expiresAt <= now())
          return { session: null, allowed: false, unavailable: false };
        token = session.token;
        const [owner] = repository.split('/');
        const signal = AbortSignal.timeout(8000);
        const installation = await find('/user/installations', 'installations', session.token, signal,
          (item) => positiveId(item?.id) && item.account?.login?.toLowerCase() === owner &&
            item.permissions?.contents === 'write' && item.suspended_at === null);
        if (installation) allowed = Boolean(await find('/user/installations/' + installation.id + '/repositories',
          'repositories', session.token, signal, (item) => item?.full_name?.toLowerCase() === repository &&
            item.permissions?.push === true && item.archived === false));
      } catch (error) {
        if (error.status === 401 && session.token === token) revoke(sessionId);
        else unavailable = true;
      }
    }
    // Authorization can expire or be revoked locally while GitHub is responding.
    const current = session.expiresAt > now() && sessions.get(sessionId) === session ? session : null;
    return { session: current, allowed: allowed && Boolean(current), unavailable };
  }

  // Server-only hook for the future merge action. The caller supplies the canonical target
  // repository after resolving the PR and keeps the returned access token on the server.
  async function authorizeMerge(req, target) {
    if (req.method !== 'POST' || !sameOrigin(req)) return null;
    const { session, allowed } = await permission(req, repositoryName(target));
    return allowed ? { userId: session.id, login: session.login, token: session.token } : null;
  }

  function isCurrentMergeSession(req, authorization) {
    const session = sessions.get(cookieValue(req, sessionCookie));
    return Boolean(session && session.id === authorization.userId &&
      session.token === authorization.token && session.tokenExpiresAt > now() && session.expiresAt > now());
  }

  async function forkAccess(req, target, authorization) {
    if (req.method !== 'POST' || !sameOrigin(req)) return 'denied';
    const { allowed, unavailable } = await permission(req, repositoryName(target));
    if (unavailable || !isCurrentMergeSession(req, authorization)) return 'unavailable';
    return allowed ? 'allowed' : 'denied';
  }

  async function handle(req, res, url, roadmap) {
    const path = url.pathname;
    if (!Object.values(paths).includes(path)) return false;
    res.setHeader('Referrer-Policy', 'no-referrer');
    const method = path === paths.start || path === paths.signOut ? 'POST' : 'GET';
    if (req.method !== method) {
      res.setHeader('Allow', method);
      json(res, 405, {});
    } else if (req.headers.host !== host || (method === 'POST' && !sameOrigin(req)) ||
        (path === paths.status && ((req.headers.origin && req.headers.origin !== origin) ||
          (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')))) {
      json(res, 403, {});
    } else if (path === paths.callback) {
      await callback(req, res, url);
    } else if (path === paths.signOut) {
      revoke(cookieValue(req, sessionCookie));
      flows.delete(cookieValue(req, flowCookie));
      res.setHeader('Set-Cookie', [cookie(sessionCookie, '', 0), cookie(flowCookie, '', 0)]);
      json(res, 200, {});
    } else if (path === paths.status) {
      const available = operators.has(roadmap?.repository);
      const { session, allowed, unavailable } = await permission(req, roadmap?.repository);
      if (!session && cookieValue(req, sessionCookie)) res.setHeader('Set-Cookie', cookie(sessionCookie, '', 0));
      const expiresIn = session ? Math.ceil((session.expiresAt - now()) / 1000) : undefined;
      json(res, 200, { available, login: session?.login ?? null, authorized: allowed, unavailable, expiresIn });
    } else if (!operators.has(roadmap?.repository)) {
      json(res, 403, {});
    } else {
      prune();
      const id = nonce();
      const state = nonce();
      const verifier = nonce();
      flows.delete(cookieValue(req, flowCookie));
      set(flows, id, { roadmap, state, verifier, expiresAt: now() + flowLifetime * 1000 });
      const options = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        state,
        scope: 'offline_access',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      });
      res.setHeader('Set-Cookie', cookie(flowCookie, id, flowLifetime));
      json(res, 200, { authorize: github + '/login/oauth/authorize?' + options });
    }
    return true;
  }

  async function callback(req, res, url) {
    prune();
    const id = cookieValue(req, flowCookie);
    const flow = flows.get(id);
    const cookies = [];
    const query = new URLSearchParams();
    if (flow) query.set('roadmap', flow.roadmap.url);
    const codes = url.searchParams.getAll('code');
    const states = url.searchParams.getAll('state');
    const claimed = flow && !flow.claimed && states.length === 1 && states[0] === flow.state &&
      codes.length === 1 && codes[0] && codes[0].length <= 512 && !url.searchParams.has('error');
    if (claimed) flow.claimed = true;
    try {
      if (!claimed) throw Error('Invalid GitHub callback');
      const signal = AbortSignal.timeout(8000);
      const result = await githubJson(github + '/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          code: codes[0],
          redirect_uri: redirectUri,
          code_verifier: flow.verifier,
        }),
        signal,
      });
      const tokens = credentials(result);
      const { token, expiresAt } = tokens;
      const user = await get('/user', token, signal);
      if (!operators.get(flow.roadmap.repository)?.has(user?.id) ||
          typeof user.login !== 'string' || !user.login)
        throw Error('GitHub account is not enabled for this repository');
      const current = now();
      if (flows.get(id) !== flow || flow.expiresAt <= current)
        throw Error('GitHub sign-in was canceled or expired');
      const seconds = Math.floor((expiresAt - current) / 1000);
      if (seconds < 1) throw Error('GitHub user access token expired');
      const sessionId = nonce();
      sessions.delete(cookieValue(req, sessionCookie));
      set(sessions, sessionId, { id: user.id, login: user.login, ...tokens });
      save();
      cookies.push(cookie(sessionCookie, sessionId, seconds));
    } catch {
      query.set('github-auth', 'failed');
    } finally {
      // The browser flow cookie expires on its own. A late response must not clear a newer cookie.
      if (claimed && flows.get(id) === flow) flows.delete(id);
    }
    res.writeHead(303, { Location: '/?' + query, ...(cookies.length ? { 'Set-Cookie': cookies } : {}) });
    res.end();
  }

  return { authorizeMerge, isCurrentMergeSession, forkAccess, handle };
}

module.exports = { authConfig, createGitHubAuth };
