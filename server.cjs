const http = require('node:http');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { createHash } = require('node:crypto');
const github = require('./github.cjs');
const { retainReleasedAttributions } = require('./release-attribution.cjs');
const { loadRegistrations, loadRoadmaps, parseIssueUrl, parseRepositoryUrl } = require('./roadmaps.cjs');
const { openSettings } = require('./settings.cjs');
const { openRoadmapChat } = require('./roadmap-chat.cjs');
const { openCodexLauncher, readLauncherConfig } = require('./codex-launcher.cjs');
const { createTailscaleIngress } = require('./tailscale-ingress.cjs');
const { definitions, isCodexDefaults, isSettingValue, maxIssuesPerWave } = require('./settings.mjs');
const { schedule } = require('./waves.mjs');
const { authConfig, createGitHubAuth } = require('./github-auth.cjs');
const { createPullRequestMerger, parseMergeRequest } = require('./pull-request-merge.cjs');

const defaultCache = () => process.env.TRACKER_CACHE || resolve(__dirname, 'roadmap-cache');
const cacheLimit = 12;
const refreshLimit = 2;
const maxBytes = 1024 * 1024;
// Budget descriptions separately so board metadata and releases keep their existing allowance.
const descriptionBytes = 16 * maxBytes;
const refreshMs = 59000;
const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/tracker.css', ['tracker.css', 'text/css']],
  ['/shell.css', ['shell.css', 'text/css']],
  ['/tabs.mjs', ['tabs.mjs', 'text/javascript']],
  ['/snapshots.mjs', ['snapshots.mjs', 'text/javascript']],
  ['/attention.mjs', ['attention.mjs', 'text/javascript']],
  ['/dependencies.mjs', ['dependencies.mjs', 'text/javascript']],
  ['/markdown-it.mjs', ['node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', 'text/javascript']],
  ['/sheet.mjs', ['sheet.mjs', 'text/javascript']],
  ['/roadmap-chat.mjs', ['roadmap-chat.mjs', 'text/javascript']],
  ['/roadmap-chat.css', ['roadmap-chat.css', 'text/css']],
  ['/actions.mjs', ['actions.mjs', 'text/javascript']],
  ['/tracker.mjs', ['tracker.mjs', 'text/javascript']],
  ['/merge-card.mjs', ['merge-card.mjs', 'text/javascript']],
  ['/codex-settings.mjs', ['codex-settings.mjs', 'text/javascript']],
  ['/codex-card.mjs', ['codex-card.mjs', 'text/javascript']],
  ['/waves.mjs', ['waves.mjs', 'text/javascript']],
  ['/settings.mjs', ['settings.mjs', 'text/javascript']],
]);

// Capture at startup so a later checkout cannot change the reported build.
function runningBuild() {
  if (process.env.TRACKER_BUILD_SHA) return process.env.TRACKER_BUILD_SHA;
  // git archive expands this placeholder only when packaging a commit.
  const archived = '$Format:%H$';
  if (/^[a-f0-9]{40}$/.test(archived)) return archived;
  try {
    if (require('node:fs').existsSync(join(__dirname, '.git')))
      return require('node:child_process').execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
        cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
      }).trim();
  } catch {
    // Archives and minimal deployments can run without Git.
  }
}

const build = runningBuild();

function version(body) {
  return createHash('sha256').update(body).digest('hex');
}

async function readSavedJson(path, limit) {
  try {
    if ((await fs.stat(path)).size <= limit) return JSON.parse(await fs.readFile(path, 'utf8'));
  } catch {
    // An unavailable cache is recoverable on the next successful read.
  }
}

function validWaveHistory(waves) {
  if (!Array.isArray(waves)) return false;
  let previous = 0;
  const seen = new Set();
  for (const row of waves) {
    if (!Array.isArray(row) || row.length !== 2) return false;
    const [wave, ids] = row;
    if (!Number.isSafeInteger(wave) || wave <= previous || !Array.isArray(ids) || !ids.length)
      return false;
    for (const id of ids) {
      if (typeof id !== 'string' || !id || seen.has(id)) return false;
      seen.add(id);
    }
    previous = wave;
  }
  return true;
}

function waveHistory(roadmap, limit, previous) {
  return schedule(roadmap.issues, roadmap.external, limit, previous).waves.map((row) => [
    row[0].wave, row.map(({ id }) => id),
  ]);
}

function sameOrigin(req) {
  const { host, origin, 'sec-fetch-site': fetchSite } = req.headers;
  return ['http://' + host, 'https://' + host].includes(origin) &&
    (!fetchSite || fetchSite === 'same-origin');
}

async function readJson(req, limit = 2048) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) return [413];
    chunks.push(chunk);
  }
  try {
    return [200, JSON.parse(Buffer.concat(chunks).toString('utf8'))];
  } catch {
    return [400];
  }
}

function service({
  roadmaps,
  buildSha = build,
  host,
  githubAuth,
  mergePullRequests = false,
  githubMergeFetch,
  read = github.read,
  lookupIssue = github.lookupIssue,
  listRepositoryIssues = github.listRepositoryIssues,
  codex,
  codexRuntime,
  allowedRepositories = [],
  cacheDir = defaultCache(),
  refreshInterval = refreshMs,
} = {}) {
  const registry = loadRoadmaps(roadmaps);
  const defaultRoadmap = registry.values().next().value;
  const configured = new Set(registry.keys());
  const allowed = new Set([...registry.values()].map(({ repository }) => repository));
  for (const value of allowedRepositories) {
    const repo = parseRepositoryUrl('https://github.com/' + value);
    if (!repo) throw Error('Use OWNER/REPO names in TRACKER_ALLOWED_REPOSITORIES');
    allowed.add(repo.repository);
  }
  const canShare = (repo) =>
    repo?.visibility === 'PUBLIC' || allowed.has(repo?.nameWithOwner?.toLowerCase());
  const canShareRequestedRepository = (repo, requested) =>
    repo?.nameWithOwner?.toLowerCase() === requested.repository && canShare(repo);
  const settings = openSettings(join(cacheDir, 'settings.json'));
  const mergeMethod = () => settings.get('mergeMethod').trackerDefault;
  const merger = mergePullRequests && githubAuth ? createPullRequestMerger(githubAuth, githubMergeFetch, mergeMethod) : null;
  const launcher = openCodexLauncher(codex, {
    lookupIssue, cacheDir, ...codexRuntime, getLaunchSettings: (url) => settings.getCodexSettings(url).effective,
  });
  const chat = launcher && openRoadmapChat({
    cacheDir, connect: launcher.planningClient, auth: githubAuth, request: githubMergeFetch,
    getSettings: settings.getCodexDefaults,
  });
  const tailscale = codex && createTailscaleIngress(codex.tailscale ?? {}, host, handleRequest);
  const registryFile = join(cacheDir, 'roadmaps.json');
  const registrations = loadRegistrations(registryFile);
  for (const [url, roadmap] of registrations)
    if (!registry.has(url) && (!roadmap.restricted || allowed.has(roadmap.repository)))
      registry.set(url, roadmap);

  let registration;
  const states = new Map();
  let active = 0;
  const sharePolicy = JSON.stringify([...allowed].sort());
  const file = (number) => join(
    cacheDir,
    version(configured.has(number) ? number : JSON.stringify([number, sharePolicy])) + '.json',
  );
  // Wave placements are installation state and outlive evicted offline snapshots.
  const historyFile = (number) => file(number) + '.waves';

  async function register(roadmap) {
    const repo = await lookupIssue(roadmap).catch(() => null);
    if (!canShareRequestedRepository(repo, roadmap))
      return [404, { error: 'Issue unavailable. Check the URL and ask your operator to verify repository access for the tracker and its GitHub account.' }];
    if (repo.issueOrPullRequest?.__typename === 'PullRequest')
      return [400, { error: 'This number belongs to a pull request. Paste a GitHub issue URL.' }];
    if (repo.issueOrPullRequest?.__typename !== 'Issue')
      return [404, { error: 'Issue unavailable. Check that the issue exists and the tracker’s GitHub account can read it.' }];

    const entry = { ...roadmap, restricted: repo.visibility !== 'PUBLIC' };
    const saved = [...registrations.values()].filter(({ url }) => url !== entry.url);
    saved.push(entry);
    try {
      await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        registryFile + '.tmp',
        JSON.stringify(saved.map(({ url, restricted }) => ({ url, restricted }))) + '\n',
        { mode: 0o600 },
      );
      await fs.rename(registryFile + '.tmp', registryFile);
    } catch {
      return [503, { error: 'Could not save the roadmap. Ask your operator to check the tracker’s storage, then try again.' }];
    }
    registrations.set(entry.url, entry);
    registry.set(entry.url, entry);
    return [201, { url: entry.url }];
  }

  async function registrationResponse(req) {
    if (!sameOrigin(req))
      return [403, { error: 'Open the tracker directly to add a roadmap.' }];
    if (req.headers['content-type'] !== 'application/json')
      return [415, { error: 'Send the roadmap URL as JSON.' }];
    const [status, data] = await readJson(req);
    if (status === 413) return [413, { error: 'The roadmap submission is too long.' }];
    if (status === 400) return [400, { error: 'Send a valid roadmap URL in the JSON request.' }];
    const value = data?.url;
    const input = typeof value === 'string' ? value.trim().split(/[?#]/, 1)[0] : '';
    if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\//i.test(input))
      return [400, { error: 'Paste a GitHub issue URL instead of a pull request URL.' }];
    const roadmap = parseIssueUrl(input);
    if (!roadmap) return [400, { error: 'Paste a GitHub issue URL such as https://github.com/OWNER/REPO/issues/123.' }];
    if (registry.has(roadmap.url)) return [200, { url: roadmap.url }];
    if (registration?.url === roadmap.url) return registration.result;
    if (registration || active >= refreshLimit)
      return [503, { error: 'The tracker is busy checking GitHub. Try again in a moment.' }];
    active++;
    registration = {
      url: roadmap.url,
      result: register(roadmap).finally(() => {
        registration = null;
        active--;
      }),
    };
    return registration.result;
  }

  async function repositoryIssuesResponse(req, params) {
    if (req.headers['sec-fetch-site'] === 'cross-site')
      return [403, { error: 'Open the tracker directly to browse repository issues.' }];
    const urls = params.getAll('repository');
    const cursors = params.getAll('cursor');
    const requested = urls.length === 1 && parseRepositoryUrl(urls[0].trim().split(/[?#]/, 1)[0]);
    if (!requested)
      return [400, { error: 'Paste a GitHub repository URL such as https://github.com/OWNER/REPO.' }];
    const [cursor = ''] = cursors;
    if (cursors.length > 1 || cursor.length > 512)
      return [400, { error: 'The repository issues page is invalid. Browse the repository again.' }];
    if (active >= refreshLimit)
      return [503, { error: 'The tracker is busy checking GitHub. Try again in a moment.' }];

    active++;
    try {
      const repo = await listRepositoryIssues(requested, cursor);
      if (canShareRequestedRepository(repo, requested)) {
        const { nodes, pageInfo } = repo.issues;
        const next = pageInfo.hasNextPage ? pageInfo.endCursor : null;
        if (!Array.isArray(nodes) || typeof pageInfo.hasNextPage !== 'boolean' ||
            (pageInfo.hasNextPage && (typeof next !== 'string' || !next || next === cursor || next.length > 512)))
          throw Error('Incomplete GitHub issue list');
        const issues = nodes.map(({ number, title, state }) => {
          const issue = parseIssueUrl(requested.url + '/issues/' + number);
          if (!Number.isInteger(number) || !issue || typeof title !== 'string' || !['OPEN', 'CLOSED'].includes(state))
            throw Error('Incomplete GitHub issue');
          return { number, title, state, url: issue.url };
        });
        return [200, { issues, next }];
      }
    } catch {
      // Report missing and inaccessible repositories without disclosing visibility.
    } finally {
      active--;
    }
    return [404, { error: 'Repository unavailable. Check the URL and ask your operator to verify repository access for the tracker and its GitHub account.' }];
  }

  function codexBoardIssue(params, issue) {
    const roads = params.getAll('roadmap');
    const roadmap = roads.length === 1 && parseIssueUrl(roads[0]);
    if (!launcher.supports(issue.repository) || !registry.has(roadmap?.url)) return false;
    const state = states.get(roadmap.url);
    if (!state?.snapshot) return false;
    return JSON.parse(state.snapshot.body).issues.some((card) =>
      typeof card.path === 'string' && card.path.toLowerCase() === issue.path &&
      !card.closed && !card.cancelled) && state;
  }

  async function codexResponse(req, { pathname, searchParams }, tailscaleAuthorized) {
    if (!launcher) return [404, { error: 'Codex launching is disabled.' }];
    if (['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']))
      return [403, { error: 'Codex launching requires operator authorization.' }];
    if (req.method === 'GET' && pathname === '/codex-runs') {
      const issues = searchParams.getAll('issue');
      const issue = issues.length === 1 && parseIssueUrl(issues[0]);
      const state = tailscaleAuthorized && issue && codexBoardIssue(searchParams, issue);
      if (!state) return [200, { available: false }];
      return [200, { available: true, authMode: 'tailscale', run: await launcher.forIssue(issue.url, state) ?? null }];
    }
    if (!tailscaleAuthorized) return [403, { error: 'Codex launching requires operator authorization.' }];
    if (req.method === 'GET' && pathname.startsWith('/codex-runs/')) {
      const run = await launcher.get(pathname.slice('/codex-runs/'.length));
      return run ? [200, run] : [404, { error: 'Codex run unavailable.' }];
    }
    const stop = pathname === '/codex-runs/stop';
    if (req.method !== 'POST' || (!stop && pathname !== '/codex-runs'))
      return [405, { error: 'Unsupported Codex launcher request.' }];
    if (!sameOrigin(req) || req.headers.origin !== 'https://' + host)
      return [403, { error: 'Send Codex requests from the tracker origin.' }];
    if (req.headers['content-type'] !== 'application/json')
      return [415, { error: 'Send the issue URL as JSON.' }];
    const [status, data] = await readJson(req);
    if (status === 413) return [413, { error: 'The Codex submission is too long.' }];
    const fields = stop ? ['issue', 'id', 'threadId', 'turnId'] : ['issue'];
    if (!data || Object.keys(data).length !== fields.length ||
        !fields.every((key) => typeof data[key] === 'string' && data[key]))
      return [400, { error: 'Invalid Codex request.' }];
    const issue = parseIssueUrl(data.issue.trim());
    if (!issue) return [400, { error: 'Send a GitHub issue URL.' }];
    if (!codexBoardIssue(searchParams, issue))
      return [404, { error: 'Codex is unavailable for this roadmap issue.' }];
    if (stop) return launcher.stop(issue.url, data);
    return launcher.start(issue, canShareRequestedRepository, req.headers['x-codex-settings']);
  }

  async function chatResponse(req, params, authorized) {
    if (!authorized || !chat || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']))
      return [403, { error: 'Roadmap chat requires operator access.' }];
    const targets = params.getAll('roadmap');
    const roadmap = targets.length === 1 && registry.get(parseIssueUrl(targets[0])?.url);
    if (!roadmap || !launcher.supports(roadmap.repository))
      return [404, { error: 'Configure Codex for this roadmap repository to use chat.' }];
    let action;
    const state = states.get(roadmap.url);
    if (req.method === 'POST') {
      if (!sameOrigin(req) || req.headers.origin !== 'https://' + host)
        return [403, { error: 'Use the tracker origin for roadmap chat.' }];
      if (req.headers['content-type'] !== 'application/json') return [415, { error: 'Send JSON.' }];
      const [status, data] = await readJson(req, 24576);
      if (status !== 200 || !Number.isSafeInteger(data?.version))
        return [400, { error: 'Invalid chat action.' }];
      if (!state?.snapshot) return [409, { error: 'Refresh this roadmap before continuing.' }];
      action = data;
    } else if (req.method !== 'GET') return [405, { error: 'Unsupported chat request.' }];
    const response = await chat({
      req, operator: req.headers['tailscale-user-login'], roadmap, action,
      board: action && JSON.parse(state.snapshot.body),
    });
    if (action?.approve && state) {
      state.next = 0;
      if (state.pending) state.refreshAgain = true;
    }
    return response;
  }

  async function codexSettingsResponse(req, { pathname, searchParams }, tailscaleAuthorized) {
    if (!launcher) return [404, { error: 'Codex launching is disabled.' }];
    if (!tailscaleAuthorized || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']))
      return [403, { error: 'Codex settings require operator authorization.' }];
    if (pathname === '/codex-models') {
      if (req.method !== 'GET') return [405, { error: 'Unsupported Codex model request.' }];
      try {
        return [200, { models: await launcher.listModels() }];
      } catch {
        return [503, { error: 'Could not load Codex models.' }];
      }
    }
    let issue;
    if (pathname === '/codex-issue-settings') {
      const issues = searchParams.getAll('issue');
      issue = issues.length === 1 && parseIssueUrl(issues[0]);
      if (!issue || !codexBoardIssue(searchParams, issue))
        return [404, { error: 'Codex is unavailable for this roadmap issue.' }];
    }
    const current = () => issue ? settings.getCodexSettings(issue.url) : settings.getCodexDefaults();
    if (req.method === 'GET') return [200, current()];
    if (req.method !== 'POST') return [405, { error: 'Unsupported Codex settings request.' }];
    if (req.headers.origin !== 'https://' + host)
      return [403, { error: 'Change Codex settings from the tracker origin.' }];
    if (req.headers['content-type'] !== 'application/json')
      return [415, { error: 'Send the Codex settings as JSON.' }];
    const [status, values] = await readJson(req);
    if (status === 413) return [413, { error: 'The settings submission is too long.' }];
    if (!isCodexDefaults(values))
      return [400, { error: 'Enter a valid model ID and reasoning effort, or inherit.' }];
    try {
      await settings.saveCodexSettings(values, issue?.url);
    } catch {
      return [503, { error: 'Could not save Codex settings. Check tracker storage and try again.' }];
    }
    return [200, current()];
  }

  async function mergeResponse(req, preview, retry, tailscaleAuthorized) {
    if (!merger) return [404, { code: 'disabled', error: 'Pull request merging is disabled.' }];
    if (req.method !== 'POST') return [405, { code: 'method_not_allowed', error: 'Send a POST request.' }];
    if (!sameOrigin(req)) return [403, { code: 'unauthorized', error: 'Submit merges from the tracker origin.' }];
    if (req.headers['content-type'] !== 'application/json')
      return [415, { code: 'invalid_request', error: 'Send the merge request as JSON.' }];
    const [status, body] = await readJson(req);
    if (status === 413) return [413, { code: 'invalid_request', error: 'The merge request is too long.' }];
    const local = tailscaleAuthorized && launcher;
    if (retry) return merger.retry(req, body, local);
    const targets = parseMergeRequest(body);
    if (!targets)
      return [400, { code: 'invalid_request', error: 'Send a roadmap URL, issue URL, pull request URL, and expected head SHA.' }];
    if (!registry.has(targets.roadmap.url))
      return [404, { code: 'not_linked', error: 'This roadmap is not configured.' }];
    const result = await merger.merge(req, targets, configured.has(targets.roadmap.url) ? undefined : canShare, preview, local);
    const changed = result[0] === 200 || [
      'stale_head', 'stale_base', 'not_ready', 'checks_not_green', 'merge_blocked', 'merge_outcome_unknown', 'unsupported_base',
      'github_merge_forbidden',
    ].includes(result[1].code);
    if (!preview && changed) {
      const state = states.get(targets.roadmap.url);
      if (state) {
        state.next = 0;
        // A read already underway may still describe the board before the merge.
        if (state.pending) state.refreshAgain = true;
      }
    }
    return result;
  }

  const roadmapSettings = (url) => ({
    roadmap: url,
    mergeMethod: mergeMethod(),
    cleanupAfterMerge: settings.get('cleanupAfterMerge').trackerDefault,
    maxIssuesPerWave: settings.get('maxIssuesPerWave', 'roadmap', url),
  });

  async function settingsResponse(req, url) {
    if (req.method === 'GET') {
      if (req.headers['sec-fetch-site'] === 'cross-site') return [403, {}];
      return [200, roadmapSettings(url)];
    }
    if (!sameOrigin(req)) return [403, { error: 'Open the tracker directly to change settings.' }];
    if (req.headers['content-type'] !== 'application/json')
      return [415, { error: 'Send the setting as JSON.' }];
    const [status, data] = await readJson(req);
    if (status === 413) return [413, { error: 'The settings submission is too long.' }];
    const { name, scope, value } = data ?? {};
    const definition = definitions.get(name);
    const override = scope === 'roadmap';
    if (!definition || (override ? definition.issueScope !== scope : scope !== 'tracker'))
      return [400, { error: 'Choose a supported setting and scope.' }];
    if (!(override && value === null) && !isSettingValue(definition, value))
      return [400, { error: name === 'mergeMethod' ? 'Choose a supported merge method.' :
        name === 'cleanupAfterMerge' ? 'Choose true or false.' :
        `Enter a whole number from ${definition.min} to ${definition.max}.` }];
    try {
      await settings.save(name, value, override ? url : undefined);
    } catch {
      return [503, { error: 'Could not save settings. Ask your operator to check the tracker’s storage, then try again.' }];
    }
    return [200, roadmapSettings(url)];
  }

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
    const [saved, history] = await Promise.all([
      readSavedJson(file(number), maxBytes + descriptionBytes + 4096),
      readSavedJson(historyFile(number), maxBytes),
    ]);
    if (history && Number.isFinite(Date.parse(history.at)) &&
        isSettingValue(maxIssuesPerWave, history.limit) && validWaveHistory(history.waves)) {
      state.history = history;
    }
    const { at, roadmap } = saved ?? {};
    if (
      roadmap?.path !== registry.get(number).path ||
      !Number.isFinite(Date.parse(at)) ||
      !Array.isArray(roadmap.issues) ||
      !Array.isArray(roadmap.external)
    )
      return;
    const limit = isSettingValue(maxIssuesPerWave, saved.waveLimit)
      ? saved.waveLimit
      : roadmapSettings(number).maxIssuesPerWave.effective;
    // Older snapshots predate saved placements. Capture the last known board before refreshing.
    if (!validWaveHistory(roadmap.waveHistory)) {
      try {
        roadmap.waveHistory = waveHistory(roadmap, limit);
      } catch {
        return;
      }
    }
    if (!state.history || Date.parse(at) > Date.parse(state.history.at))
      state.history = { at, limit, waves: roadmap.waveHistory };
    const body = JSON.stringify(roadmap);
    state.snapshot = { number, at, limit, body, version: version(body) };
  }

  async function writeSavedJson(path, body) {
    await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path + '.tmp', body, { mode: 0o600 });
    await fs.rename(path + '.tmp', path);
  }

  async function store(snapshot) {
    const body =
      '{"at":' + JSON.stringify(snapshot.at) + ',"waveLimit":' + snapshot.limit +
      ',"roadmap":' + snapshot.body + '}';
    await writeSavedJson(file(snapshot.number), body);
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
      const observed = Date.now();
      const pulls = launcher ? new Map() : undefined;
      const data = await read(target, undefined, configured.has(number) ? undefined : canShare, pulls);
      if (data.path !== target.path || data.number !== target.number)
        throw Error('Unexpected GitHub roadmap');
      const limit = roadmapSettings(number).maxIssuesPerWave.effective;
      let previous = state.history?.waves;
      const saved = state.snapshot ? JSON.parse(state.snapshot.body) : null;
      if (state.snapshot && state.snapshot.at === state.history?.at && state.history.limit !== limit)
        previous = waveHistory(saved, limit, previous);
      const waves = waveHistory(data, limit, previous);
      const releaseAttributions = retainReleasedAttributions(data.releaseAttributions, saved?.releaseAttributions);
      const board = { ...data, releaseAttributions, waveHistory: waves };
      const issues = data.issues.map(({ body, ...card }) => card);
      const boardSize = () => Buffer.byteLength(JSON.stringify({ ...board, issues }));
      if (boardSize() > maxBytes) {
        delete board.releaseAttributions;
        if (boardSize() > maxBytes) throw Error('Roadmap exceeds tracker snapshot limit');
      }
      let remaining = descriptionBytes;
      for (const [index, { body }] of data.issues.entries()) {
        if (typeof body !== 'string') continue;
        const bytes = Buffer.byteLength(JSON.stringify(body)) + 8; // ,"body":
        if (bytes > remaining) continue;
        issues[index].body = body;
        remaining -= bytes;
      }
      const body = JSON.stringify({ ...board, issues });
      const at = new Date().toISOString();
      state.history = { at, limit, waves };
      state.snapshot = { number, body, at, limit, version: version(body), observed, pulls };
      state.warning = '';
    } catch (error) {
      const message = /exceeds tracker/.test(error.message) ? error.message : '';
      state.warning = message || 'GitHub refresh failed · retrying';
      return;
    }
    const [history, offline] = await Promise.allSettled([
      writeSavedJson(historyFile(number), JSON.stringify(state.history)),
      store(state.snapshot),
    ]);
    if (history.status === 'rejected') state.warning = 'Could not save wave placements';
    if (offline.status === 'rejected') {
      const warning = 'Could not save the offline snapshot';
      state.warning = state.warning ? state.warning + ' · ' + warning : warning;
    }
  }

  async function handleRequest(req, res, tailscaleAuthorized = false) {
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
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) {
      res.writeHead(405);
      return res.end();
    }
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/roadmap-chat') {
        const [status, body] = await chatResponse(req, url.searchParams, tailscaleAuthorized);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(body));
      }
      if (url.pathname === '/codex-settings' || url.pathname === '/codex-issue-settings' || url.pathname === '/codex-models') {
        const [status, body] = await codexSettingsResponse(req, url, tailscaleAuthorized);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(body));
      }
      if (url.pathname.startsWith('/github-auth/')) {
        const values = url.searchParams.getAll('roadmap');
        const selected = values.length ? parseIssueUrl(values[0]) : defaultRoadmap;
        const roadmap = values.length <= 1 && registry.get(selected?.url);
        if (githubAuth && await githubAuth.handle(req, res, url, roadmap)) return;
        if (!githubAuth && req.method === 'GET' && url.pathname === '/github-auth/status') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ available: false, login: null, authorized: false }));
        }
        res.writeHead(404);
        return res.end();
      }
      const mergePreview = url.pathname === '/pull-request-merges/preview';
      const retryCleanup = url.pathname === '/pull-request-merges/cleanup';
      if (url.pathname === '/pull-request-merges' || mergePreview || retryCleanup) {
        const [status, body] = await mergeResponse(req, mergePreview, retryCleanup, tailscaleAuthorized);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(body));
      }
      if (url.pathname === '/codex-runs' || url.pathname.startsWith('/codex-runs/')) {
        const [status, body] = await codexResponse(req, url, tailscaleAuthorized);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(body));
      }
      if (req.method === 'POST' && url.pathname === '/roadmaps') {
        const [status, body] = await registrationResponse(req);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(body));
      }
      if (req.method !== 'GET' && !(req.method === 'POST' && url.pathname === '/settings')) {
        res.writeHead(405);
        return res.end();
      }
      if (url.pathname === '/roadmaps') {
        res.setHeader('Content-Type', 'application/json');
        if (typeof buildSha === 'string' && /^[a-f0-9]{7,40}$/i.test(buildSha)) res.setHeader('X-Tracker-Build', buildSha.slice(0, 7));
        return res.end(JSON.stringify([...registry.keys()]));
      }
      if (url.pathname === '/repository-issues') {
        const [status, body] = await repositoryIssuesResponse(req, url.searchParams);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(body));
      }
      const values = url.searchParams.getAll('roadmap');
      const selected = values.length === 0 ? defaultRoadmap : parseIssueUrl(values[0]);
      const number = selected?.url;
      if (['/', '/snapshot', '/settings'].includes(url.pathname) &&
          (values.length > 1 || !registry.has(number))) {
        if (url.pathname === '/' && req.headers.accept?.includes('text/html')) {
          res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end('<!doctype html><title>Roadmap unavailable</title><link rel="stylesheet" href="/tracker.css">' +
            '<h1>Roadmap unavailable</h1><p>This roadmap is not configured.</p><a href="/">Open workspace</a>');
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        const key = url.pathname === '/settings' ? 'error' : 'warning';
        return res.end(JSON.stringify({ [key]: 'This roadmap is not configured' }));
      }
      if (url.pathname === '/settings') {
        const [status, body] = await settingsResponse(req, number);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(body));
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
      // Reserve a slot for foreground traffic even with several browser windows.
      const background = url.searchParams.has('background');
      const limit = background ? refreshLimit - 1 : refreshLimit;
      // Leave a requested read due for the next poll if both slots are busy.
      // An existing read already satisfies the request, including a background read.
      if (!background && !state.pending && req.headers['x-tracker-refresh'] === '1')
        state.next = 0;
      if (!state.pending && Date.now() >= state.next && active < limit) {
        active++;
        state.loaded ??= load(number, state);
        state.pending = state.loaded
          .then(() => refresh(number, state))
          .finally(() => {
            state.next = state.refreshAgain ? 0 : Date.now() + refreshInterval;
            state.refreshAgain = false;
            state.pending = null;
            active--;
          });
      }
      // The initial disk lookup shares the refresh slot. GitHub reads never hold
      // the request open, even for a first visit without a saved snapshot.
      await state.loaded;
      const snapshot = state.snapshot;
      const refreshing = !!state.pending || Date.now() >= state.next;
      // Private, opt-in metadata only. Never written to disk or hashed into
      // the public snapshot version. Reuse the bounded tab refresh queue.
      const runs = snapshot && tailscaleAuthorized && req.headers['x-tracker-runs'] === '1' &&
        req.headers['sec-fetch-site'] !== 'same-site'
        ? await launcher.summaries(snapshot, state.warning) : undefined;
      const meta = JSON.stringify({
        runs,
        chatAvailable: Array.isArray(runs) && launcher.supports(registry.get(number).repository),
        at: snapshot?.at,
        version: snapshot?.version,
        warning: state.warning,
        refreshing,
        waveLimit: settings.get('maxIssuesPerWave', 'roadmap', number).effective,
      });
      if (snapshot && url.searchParams.get('version') !== snapshot.version)
        return res.end(meta.slice(0, -1) + ',"roadmap":' + snapshot.body + '}');
      return res.end(meta);
    } catch {
      res.writeHead(503);
      return res.end(JSON.stringify({ warning: 'Tracker unavailable · retrying' }));
    }
  }
  const server = http.createServer((req, res) => handleRequest(req, res));
  if (tailscale) {
    server.listenTailscale = tailscale.listen;
    server.once('close', () => tailscale.close());
  }
  if (launcher) server.once('close', () => launcher.close());
  server.maxConnections = 64;
  return server;
}
if (require.main === module) {
  const port = Number(process.env.TRACKER_PORT || 4285);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid tracker port');
  const config = authConfig(process.env);
  const server = service({
    roadmaps: (process.env.TRACKER_ROADMAPS || '').trim().split(/\s+/).filter(Boolean),
    allowedRepositories: (process.env.TRACKER_ALLOWED_REPOSITORIES || '').trim().split(/\s+/).filter(Boolean),
    codex: readLauncherConfig(),
    host: process.env.TRACKER_HOST,
    githubAuth: config ? createGitHubAuth(config, { sessionDir: defaultCache() }) : undefined,
    mergePullRequests: process.env.TRACKER_GITHUB_MERGE_ENABLED === '1',
  });
  Promise.resolve(server.listenTailscale?.()).then(() => server.listen(port, 'localhost')).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { service };
