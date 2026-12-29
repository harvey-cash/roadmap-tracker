const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { service } = require('./server.cjs');
const { openCodexLauncher, readLauncherConfig } = require('./codex-launcher.cjs');
const { appServerFixture } = require('./codex-app-server-fixture.cjs');
const { parseIssueUrl, parseRepositoryUrl } = require('./roadmaps.cjs');
const { listRepositoryIssues, read, status } = require('./github.cjs');

const repo = { nameWithOwner: 'example/demo' };
const issue = (number, after = [], extra = {}) => ({
  id: String(number),
  number,
  title: 'Issue ' + number,
  status: 'todo',
  path: '/' + repo.nameWithOwner + '/issues/' + number,
  labels: [],
  open: [],
  after: after.map(String),
  ...extra,
});
const pull = (state, isDraft = false) => ({
  number: 4,
  state,
  isDraft,
  repository: repo,
  headRefOid: 'a'.repeat(40),
  commits: { nodes: [{ commit: { oid: 'a'.repeat(40), statusCheckRollup: { state: 'SUCCESS' } } }] },
});
const rawIssue = (number) => ({ ...issue(number), state: 'OPEN', repository: repo });
const page = (nodes, totalCount = nodes.length, endCursor = null) => ({
  nodes,
  totalCount,
  pageInfo: { hasNextPage: !!endCursor, endCursor },
});

const roadmapUrl = (number) => 'https://github.com/' +
  (number === 282 ? 'example/other' : 'example/demo') + '/issues/' +
  (number === 282 ? 285 : number);
const selected = (number) => parseIssueUrl(roadmapUrl(number));
const query = (number) => '?roadmap=' + encodeURIComponent(roadmapUrl(number));

function snapshot({ number, path }, issues = [], external = []) {
  return { number, path, title: 'Roadmap fixture ' + number, issues, external };
}

async function start(t, options) {
  const server = service({ roadmaps: [285, 282, 123, 999].map(roadmapUrl), ...options });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://localhost:' + server.address().port;
}

async function waitForSnapshot(origin, number, predicate) {
  for (let i = 0; i < 80; i++) {
    const data = await (await fetch(origin + '/snapshot' + query(number))).json();
    if (predicate(data)) return data;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw Error('Snapshot did not settle');
}

async function waitForRun(read, status) {
  for (let i = 0; i < 200; i++) {
    const run = await read();
    if (run?.status === status) return run;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('Run did not reach ' + status);
}

function codexRequest(path, { via, headers, method = 'GET', body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...via, path, headers, method, agent: false }, async (response) => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: response.statusCode }));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('Codex starts require authorized issue identity and converge on one active run', async (t) => {
  const dir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'tracker-codex-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const socketPath = join(dir, 'serve.sock');
  const host = 'tracker.example:9447';
  const login = 'operator@example.com';
  let threadAttempts = 0;
  let rejectStop = true;
  const app = await appServerFixture(t, dir, {
    turnInterrupted({ reject }) {
      if (rejectStop) {
        rejectStop = false;
        reject();
        return false;
      }
    },
    threadStarted(_result, _params, reject) {
      if (++threadAttempts === 2) {
        reject();
        return false;
      }
    },
  });
  const commands = [];
  let lookupCount = 0;
  const entered = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const server = service({
    cacheDir: dir, host, roadmaps: [285, 282].map(roadmapUrl),
    read: async (roadmap) => snapshot(roadmap, roadmap.number === 285 && roadmap.repository === 'example/demo'
      ? [11, 12, 13, 14, 15].map(rawIssue).concat({ ...rawIssue(16), closed: true })
      : []),
    codex: {
      tailscale: { socketPath, users: [login] }, appServerSocket: app.socketPath,
      repositories: { 'example/demo': { checkout: dir, base: 'main' } },
    },
    lookupIssue: async ({ repository, number }) => {
      if (++lookupCount === 1) {
        entered.resolve();
        await unblock.promise;
      }
      return {
        nameWithOwner: number === 12 ? 'example/elsewhere' : repository, visibility: 'PUBLIC',
        issueOrPullRequest: {
          __typename: number === 13 ? 'PullRequest' : 'Issue',
          number, state: number === 14 ? 'CLOSED' : 'OPEN',
        },
      };
    },
    codexRuntime: {
      git: async (cwd, args) => {
        assert.equal(cwd, await fs.realpath(dir));
        commands.push(args);
        switch (args[0]) {
          case 'remote': return 'git@github.com:example/demo.git';
          case 'ls-tree': return '100644 blob fixture';
          case 'rev-parse': return args[1] === '--show-toplevel' ? cwd : 'a'.repeat(40);
          case 'worktree':
            if (args[3].startsWith('codex/issue-15-')) throw Error('fixture');
        }
        return '';
      },

    },
  });
  await server.listenTailscale();
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = 'http://localhost:' + server.address().port;
  const endpoint = '/codex-runs' + query(285);
  const headers = {
    Host: 'localhost', Origin: 'https://' + host, 'Content-Type': 'application/json',
    'X-Forwarded-Host': host, 'X-Forwarded-Proto': 'https', 'Tailscale-User-Login': login,
  };
  const submit = (issue, overrides = {}, extra = {}) => codexRequest(endpoint, {
    method: 'POST', via: { socketPath }, headers: { ...headers, ...overrides },
    body: JSON.stringify({ issue, ...extra }),
  });
  const status = (id) => codexRequest('/codex-runs/' + id, { via: { socketPath }, headers });
  const issue = 'https://github.com/example/demo/issues/11';
  const boardStatus = (url, authHeaders = headers, number = 285) => codexRequest(
    '/codex-runs' + query(number) + '&issue=' + encodeURIComponent(url),
    { via: { socketPath }, headers: authHeaders },
  );
  const anonymous = { ...headers };
  delete anonymous['Tailscale-User-Login'];
  await waitForSnapshot(origin, 285, (data) => Boolean(data.roadmap));
  assert.deepEqual(await (await boardStatus(issue, anonymous)).json(), { available: false });
  assert.deepEqual(await (await boardStatus(issue)).json(), { available: true, authMode: 'tailscale', run: null });
  assert.deepEqual(await (await boardStatus(issue, headers, 282)).json(), { available: false });
  assert.equal((await boardStatus(issue, { ...headers, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.deepEqual(await (await boardStatus(issue.replace(/11$/, '16'))).json(), { available: false });
  assert.equal((await submit(issue.replace(/11$/, '99'))).status, 404);
  assert.equal((await submit(issue, { 'Tailscale-User-Login': '' })).status, 403);
  assert.equal((await submit(issue, { Origin: 'https://example.net' })).status, 403);
  assert.equal((await submit(issue, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await submit(issue, {}, { checkout: '/tmp/elsewhere' })).status, 400);
  assert.equal((await submit('https://github.com/example/missing/issues/11')).status, 404);
  assert.equal(lookupCount, 0);
  assert.deepEqual(commands, []);

  const firstRequest = submit(issue);
  let starting;
  try {
    await Promise.race([entered.promise, firstRequest.then(() => assert.fail('Start did not enter the launcher'))]);
    const duplicate = await submit('https://github.com/EXAMPLE/DEMO/issues/11/');
    assert.equal(duplicate.status, 200);
    starting = await duplicate.json();
    assert.equal(starting.status, 'starting');
    assert.deepEqual(await (await boardStatus(issue, anonymous)).json(), { available: false });
    const detail = await (await boardStatus(issue)).json();
    assert.partialDeepStrictEqual(detail, { available: true, authMode: 'tailscale', run: starting });
    assert.equal(detail.run.outcome, 'starting');
    assert.ok(detail.run.startedAt <= detail.run.updatedAt);
  } finally {
    unblock.resolve();
  }
  const first = await firstRequest;
  assert.equal(first.status, 202);
  const running = await first.json();
  assert.equal(running.id, starting.id);
  assert.deepEqual(Object.keys(running), ['id', 'issue', 'status', 'threadId', 'chatTitle', 'turnId']);
  assert.equal(running.threadId, 'thread-1');
  assert.match(running.chatTitle, /^Roadmap Tracker · example\/demo#11 · [a-f0-9]{8}$/);
  assert.equal(running.status, 'running');
  assert.equal(lookupCount, 1);
  assert.equal(app.turns.length, 1);
  assert.deepEqual(commands.find(([verb]) => verb === 'fetch'), [
    'fetch', '--no-tags', 'origin', 'refs/heads/main:refs/remotes/origin/main',
  ]);
  assert.deepEqual(commands.find(([verb]) => verb === 'worktree'), [
    'worktree', 'add', '-b', 'codex/issue-11-' + running.id, '--',
    join(dir, 'codex-worktrees', running.id), 'a'.repeat(40),
  ]);
  assert.equal((await fetch(origin + '/codex-runs/' + running.id)).status, 403);
  const startParams = app.requests.find(({ method }) => method === 'thread/start').params;
  assert.deepEqual(startParams, {
    cwd: join(dir, 'codex-worktrees', running.id), ephemeral: false, sandbox: 'danger-full-access',
    approvalPolicy: 'never', serviceName: 'roadmap-tracker',
  });
  const turnParams = app.turns[0].params;
  assert.equal(turnParams.clientUserMessageId, running.id);
  assert.equal(turnParams.cwd, startParams.cwd);
  assert.deepEqual(turnParams.sandboxPolicy, { type: 'dangerFullAccess' });
  assert.equal(turnParams.approvalPolicy, 'never');
  assert.match(turnParams.input[0].text, /Use \$orchestrate to deliver the operator-approved GitHub issue https:\/\/github\.com\/example\/demo\/issues\/11\./);
  assert.match(turnParams.input[0].text, /targeting main\./);
  assert.equal(app.turns[0].thread.name, running.chatTitle);
  const stop = (changes = {}, auth = headers) => codexRequest('/codex-runs/stop' + query(285), {
    method: 'POST', via: { socketPath }, headers: auth,
    body: JSON.stringify({ issue, id: running.id, threadId: running.threadId, turnId: running.turnId, ...changes }),
  });
  for (const auth of [anonymous, { ...headers, Origin: 'https://other.example' },
    { ...headers, 'Sec-Fetch-Site': 'same-site' }])
    assert.equal((await stop({}, auth)).status, 403);
  assert.equal((await stop({ turnId: undefined })).status, 400);
  assert.equal((await stop({ issue: roadmapUrl(99) })).status, 404);
  for (const changes of [{ issue: roadmapUrl(12) }, { id: 'old' }, { threadId: 'other' }, { turnId: 'later' }])
    assert.equal((await stop(changes)).status, 409);
  // Desktop has moved on without sending a completion notification.
  app.turns[0].turn.status = 'completed';
  app.turns[0].thread.turns.push({ id: 'later', status: 'inProgress' });
  assert.equal((await stop()).status, 409);
  await waitForRun(async () => (await status(running.id)).json(), 'completed');
  assert.partialDeepStrictEqual(await (await boardStatus(issue)).json(),
    { available: true, authMode: 'tailscale', run: { ...running, status: 'completed' } });

  const snapshotPath = '/snapshot' + query(285);
  const optIn = { ...headers, 'X-Tracker-Runs': '1' };
  const board = async (headers, suffix = '') =>
    (await codexRequest(snapshotPath + suffix, { via: { socketPath }, headers })).json();
  const publicBoard = await board(headers);
  for (const data of [publicBoard, await board({ ...anonymous, 'X-Tracker-Runs': '1' }),
    await board({ ...optIn, 'Sec-Fetch-Site': 'same-site' }),
    await (await fetch(origin + snapshotPath, { headers: optIn })).json()]) {
    assert.ok(!Object.hasOwn(data, 'runs'));
    assert.ok(!JSON.stringify(data).includes(running.id));
  }
  const privateBoard = await board(optIn, '&background=1&version=' + publicBoard.version);
  assert.equal(privateBoard.roadmap, undefined);
  assert.deepEqual(privateBoard.runs.map((run) => [run.id, run.status]), [[running.id, 'completed']]);
  assert.doesNotMatch(JSON.stringify(privateBoard.runs), /thread|chat|branch|worktree|operator|prompt|token/i);

  const issueUrl = (number) => issue.replace(/11$/, String(number));
  assert.equal((await submit(issueUrl(12))).status, 404);
  assert.equal((await submit(issueUrl(13))).status, 404);
  assert.equal((await submit(issueUrl(14))).status, 409);
  assert.equal((await submit(issueUrl(15))).status, 503);
  assert.equal(app.turns.length, 1);

  const failed = await submit(issue);
  assert.equal(failed.status, 503);
  const { id: failedId } = await failed.json();
  assert.equal((await (await status(failedId)).json()).status, 'failed');
  const retry = await submit(issue);
  assert.equal(retry.status, 202);
  const restarted = await retry.json();
  assert.notEqual(restarted.id, failedId);
  assert.deepEqual((await board(optIn)).runs.filter((run) => run.issue === issue).map((run) => run.id),
    [restarted.id]);
  assert.equal((await (await submit(issue)).json()).id, restarted.id);
  assert.equal(app.turns.length, 2);
  assert.equal((await stop()).status, 409);
  assert.equal(app.requests.some(({ method }) => method === 'turn/interrupt'), false);
  const { id, threadId, turnId } = restarted;
  assert.equal((await stop({ id, threadId, turnId })).status, 503);
  assert.equal((await (await status(id)).json()).status, 'running');
  assert.equal((await stop({ id, threadId, turnId })).status, 202);
  await waitForRun(async () => (await status(id)).json(), 'interrupted');
  assert.deepEqual(app.requests.filter(({ method }) => method === 'turn/interrupt').map((r) => r.params),
    [{ threadId, turnId }, { threadId, turnId }]);
  assert.equal(app.turns[0].thread.turns.at(-1).status, 'inProgress');
});

test('Codex Tailscale authorization requires the private Serve socket, exact login and origin', async (t) => {
  const dir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'tracker-serve-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const socketPath = join(dir, 'serve.sock');
  const host = 'tracker.example:7449';
  const user = 'owner@example.com';
  const token = 'fixture-' + 'a'.repeat(32);
  const env = {
    TRACKER_CODEX_TAILSCALE_SOCKET: socketPath,
    TRACKER_CODEX_TAILSCALE_USERS: ` ${user}  coworker@example.com `,
    TRACKER_CODEX_APP_SERVER_SOCKET: join(dir, 'missing.sock'),
    TRACKER_CODEX_REPOSITORIES: JSON.stringify({ 'example/demo': { checkout: dir, base: 'main' } }),
  };
  const codex = readLauncherConfig(env);
  const roadmaps = [roadmapUrl(285)];
  assert.deepEqual(codex.tailscale, { socketPath, users: [user, 'coworker@example.com'] });
  assert.throws(() => service({ roadmaps, host, codex: { ...codex, tailscale: undefined } }), /TAILSCALE_SOCKET/);
  assert.throws(() => service({ roadmaps, codex }), /TRACKER_HOST/);
  assert.throws(() => service({ roadmaps, host, codex: { ...codex, tailscale: { socketPath, users: [] } } }), /TAILSCALE_USERS/);
  assert.throws(() => service({ roadmaps, host, codex: { ...codex, tailscale: { socketPath: 'serve.sock', users: [user] } } }), /TAILSCALE_SOCKET/);

  let lookups = 0;
  const server = service({
    host, codex, cacheDir: dir, roadmaps,
    codexRuntime: { git: () => assert.fail('Git must not run without App Server') },
    read: async (roadmap) => snapshot(roadmap, [rawIssue(11)]),
    lookupIssue: async ({ repository, number }) => {
      lookups++;
      return {
        nameWithOwner: repository, visibility: 'PUBLIC',
        issueOrPullRequest: { __typename: 'Issue', number, state: 'OPEN' },
      };
    },
  });
  await fs.chmod(dir, 0o755);
  await assert.rejects(server.listenTailscale(), /private \(0700\)/);
  await fs.chmod(dir, 0o700);
  await server.listenTailscale();
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const port = server.address().port;
  await waitForSnapshot('http://localhost:' + port, 285, (data) => Boolean(data.roadmap));

  const authenticated = {
    Host: 'localhost', 'X-Forwarded-Host': host, 'X-Forwarded-Proto': 'https',
    Origin: 'https://' + host, 'Content-Type': 'application/json', 'Tailscale-User-Login': user,
  };
  const anonymous = { ...authenticated };
  delete anonymous['Tailscale-User-Login'];
  const issue = 'https://github.com/example/demo/issues/11';
  const endpoint = '/codex-runs' + query(285);
  const byIssue = endpoint + '&issue=' + encodeURIComponent(issue);
  async function request(path, { via = { socketPath }, headers = authenticated, method = 'GET' } = {}) {
    const response = await codexRequest(path, {
      via, headers, method,
      body: method === 'POST' ? JSON.stringify({ issue }) : undefined,
    });
    return [response.status, response.body ? await response.json() : null];
  }
  assert.deepEqual(await request(byIssue), [200, { available: true, authMode: 'tailscale', run: null }]);
  const tcp = { hostname: 'localhost', port };
  const tcpHeaders = { ...authenticated, Host: host, Authorization: 'Bearer ' + token };
  assert.equal((await request('/snapshot' + query(285), { via: tcp, headers: tcpHeaders }))[0], 200);
  for (const opts of [
    { via: tcp, headers: tcpHeaders },
    { headers: { ...authenticated, 'Tailscale-User-Login': '', Authorization: 'Bearer ' + token } },
    { headers: anonymous },
    ...['OWNER@example.com', 'outsider@example.com', `${user},${user}`, [user, user]].map((identity) => ({
      headers: { ...authenticated, 'Tailscale-User-Login': identity },
    })),
  ]) {
    assert.deepEqual(await request(byIssue, opts), [200, { available: false }]);
    assert.equal((await request(endpoint, { ...opts, method: 'POST' }))[0], 403);
    assert.equal((await request('/codex-runs/unknown', opts))[0], 403);
  }
  for (const headers of [
    { Host: 'wrong.example' },
    { 'X-Forwarded-Host': ['wrong.example', host] },
    { 'X-Forwarded-Host': 'wrong.example' },
    { 'X-Forwarded-Proto': 'http' },
    { 'Tailscale-Funnel-Request': '?1' },
  ]) {
    assert.equal((await request(byIssue, { headers: { ...authenticated, ...headers } }))[0], 403);
  }
  for (const Origin of ['', 'http://' + host, 'https://other.example']) {
    assert.equal((await request(endpoint, { method: 'POST', headers: { ...authenticated, Origin } }))[0], 403);
  }
  assert.equal((await request(byIssue, { headers: { ...authenticated, 'Sec-Fetch-Site': 'cross-site' } }))[0], 403);
  assert.equal((await request(endpoint, { method: 'POST', headers: { ...authenticated, 'Sec-Fetch-Site': 'same-site' } }))[0], 403);
  assert.equal((await request('/codex-runs', { method: 'POST' }))[0], 404);
  assert.equal(lookups, 0);
  assert.equal((await request('/codex-runs/unknown'))[0], 404);
  assert.deepEqual(await request(endpoint, { method: 'POST' }).then(([status, data]) =>
    [status, data.status, data.error]), [503, 'failed', 'Could not start Codex. Check the local Codex App Server and its socket configuration.']);
  assert.equal(lookups, 1);
});

test('Codex launcher stays disabled without Tailscale settings even with retired configuration', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'tracker-codex-disabled-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  assert.equal(readLauncherConfig({}), undefined);
  const codex = readLauncherConfig({
    TRACKER_CODEX_TOKEN: 'fixture-' + 'x'.repeat(32),
    TRACKER_CODEX_REPOSITORIES: JSON.stringify({ 'example/demo': { checkout: dir, base: 'main' } }),
  });
  assert.equal(codex, undefined);
  const origin = await start(t, { cacheDir: dir, codex, read: async (roadmap) => snapshot(roadmap) });
  assert.equal((await fetch(origin + '/codex-runs', { method: 'POST' })).status, 404);
  assert.ok(await waitForSnapshot(origin, 285, (data) => Boolean(data.roadmap)));
});

test('Codex requires the echoed permissions and a rejected first turn can be retried', async (t) => {
  const dir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'tracker-codex-grant-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let threads = 0;
  let turns = 0;
  const app = await appServerFixture(t, dir, {
    threadStarted(result) {
      if (++threads === 1) result.sandbox = { type: 'workspaceWrite' };
      if (threads === 2) result.approvalPolicy = 'on-request';
    },
    turnStarted({ reject }) {
      if (++turns === 1) {
        reject(-32602);
        return false;
      }
    },
  });
  const launcher = makeTestLauncher(t, dir, app);
  for (const _ of [1, 2]) {
    const [status, body] = await launcher.start(selected(11), () => true);
    assert.equal(status, 503);
    assert.match(body.error, /did not grant full access/);
    assert.equal(body.status, 'failed');
  }
  assert.equal(turns, 0);
  const [rejected, refusal] = await launcher.start(selected(11), () => true);
  assert.equal(rejected, 503);
  assert.equal(refusal.status, 'failed');
  assert.match(refusal.error, /rejected the turn request/);
  const [accepted, run] = await launcher.start(selected(11), () => true);
  assert.equal(accepted, 202);
  assert.notEqual(refusal.id, run.id);
  assert.equal(app.turns.length, 1);
});

test('Codex can retry definite overload and shutdown refusals without replaying ambiguous turns', async (t) => {
  const dir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'tracker-codex-admission-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const refusals = [
    [-32001, { detail: 'private fixture detail' }],
    [-32600, { reason: 'serverShuttingDown', detail: 'private fixture detail' }],
    null,
    [-32600, { reason: 'other', detail: 'private fixture detail' }],
  ];
  const app = await appServerFixture(t, dir, {
    turnStarted({ reject }) {
      const refusal = refusals.shift();
      if (refusal) {
        reject(...refusal);
        return false;
      }
    },
  });
  const launcher = makeTestLauncher(t, dir, app);
  const previous = new Set();
  for (const _ of [1, 2]) {
    const [status, run] = await launcher.start(selected(11), () => true);
    assert.equal(status, 503);
    assert.equal(run.status, 'failed');
    assert.match(run.error, /busy or shutting down/);
    assert.doesNotMatch(JSON.stringify(run), /private fixture detail/);
    assert.ok(!previous.has(run.id));
    previous.add(run.id);
  }
  const [status, run] = await launcher.start(selected(11), () => true);
  assert.equal(status, 202);
  assert.equal(run.status, 'running');
  assert.ok(!previous.has(run.id));
  assert.equal(app.turns.length, 1);

  const [unknownStatus, unknown] = await launcher.start(selected(12), () => true);
  assert.equal(unknownStatus, 202);
  assert.equal(unknown.status, 'unconfirmed');
  assert.deepEqual(await launcher.start(selected(12), () => true), [200, unknown]);
  assert.equal(app.requests.filter(({ method }) => method === 'turn/start').length, 4);
});

function makeTestLauncher(t, dir, app, reconcileInterval = 10000) {
  const launcher = openCodexLauncher({
    appServerSocket: app.socketPath, repositories: { 'example/demo': { checkout: dir, base: 'main' } },
  }, {
    cacheDir: dir, reconcileInterval,
    lookupIssue: async ({ repository, number }) => ({
      nameWithOwner: repository, visibility: 'PUBLIC',
      issueOrPullRequest: { __typename: 'Issue', number, state: 'OPEN' },
    }),
    git: async (checkout, [verb, arg]) => {
      if (verb === 'rev-parse') return arg === '--show-toplevel' ? checkout : 'a'.repeat(40);
      if (verb === 'remote') return 'https://github.com/example/demo.git';
      if (verb === 'ls-tree') return '100644 blob fixture';
      return '';
    },
  });
  t.after(() => launcher.close());
  return launcher;
}

test('Codex reconciles a lost acknowledgement and tracker restart without replaying the first turn', async (t) => {
  const dir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'tracker-codex-restart-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = await appServerFixture(t, dir, {
    turnStarted({ thread, accept, socket }) {
      // Desktop may interact with the chat before the tracker has its ack.
      thread.turns.push({ id: 'other-turn', status: 'completed', items: [{
        type: 'userMessage', clientId: 'desktop-message',
      }] });
      accept();
      socket.terminate();
      return false;
    },
  });
  const first = makeTestLauncher(t, dir, app);
  const [status, initial] = await first.start(selected(11), () => true);
  assert.equal(status, 202);
  assert.equal(initial.status, 'unconfirmed');
  assert.equal(app.turns.length, 1);
  assert.equal(initial.threadId, app.turns[0].thread.id);
  assert.equal(Object.hasOwn(initial, 'worktree'), false);
  const journal = join(dir, 'codex-runs.json');
  assert.equal((await fs.stat(journal)).mode & 0o777, 0o600);
  const [stored] = JSON.parse(await fs.readFile(journal, 'utf8'));
  assert.equal(stored.issue, initial.issue);
  assert.equal(stored.worktree, join(dir, 'codex-worktrees', initial.id));
  assert.equal(stored.branch, 'codex/issue-11-' + initial.id);
  assert.equal(stored.threadId, initial.threadId);
  assert.equal(stored.dispatched, true);
  assert.equal(stored.turnId, undefined);
  first.close();

  const restarted = makeTestLauncher(t, dir, app, 10);
  assert.equal((await restarted.start(selected(11), () => true))[1].id, initial.id);
  await waitForRun(() => restarted.get(initial.id), 'running');
  assert.equal(app.turns.length, 1);
  assert.equal(JSON.parse(await fs.readFile(journal, 'utf8'))[0].turnId, app.turns[0].turn.id);
  app.finish(0, 'interrupted');
  const finished = await waitForRun(() => restarted.get(initial.id), 'interrupted');
  await waitForRun(async () => JSON.parse(await fs.readFile(journal, 'utf8'))[0], 'interrupted');
  restarted.close();

  const reload = makeTestLauncher(t, dir, app, 10);
  assert.deepEqual(await reload.forIssue(initial.issue), finished);
  assert.equal(app.requests.filter(({ method }) => method === 'turn/start').length, 1);
});

test('given adversarial issue parameters, when parsed, then only bounded canonical IDs pass', () => {
  assert.equal(parseIssueUrl('https://github.com/Example/Demo/issues/2147483647').repository, 'example/demo');
  for (const bad of ['0', '0285', '2147483648', '2?x=1', '2#fragment'])
    assert.equal(parseIssueUrl('https://github.com/example/demo/issues/' + bad), null);
});

test('repository browsing uses bounded GitHub issue pages and the registration access policy', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browse-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const calls = [];
  const first = { number: 42, title: 'First issue', state: 'OPEN' };
  const second = { number: 17, title: 'Older issue', state: 'CLOSED' };
  const origin = await start(t, {
    allowedRepositories: ['octo/shared'],
    cacheDir: dir,
    listRepositoryIssues: (repository, cursor) => listRepositoryIssues(repository, cursor, async (query) => {
      calls.push([repository.repository, cursor]);
      assert.match(query, / issues\(first:25/);
      assert.doesNotMatch(query, /pullRequests/);
      if (cursor) assert.ok(query.includes('after:' + JSON.stringify(cursor)));
      if (repository.repository === 'octo/missing') throw Error('GitHub access failed');
      return {
        repository: {
          nameWithOwner: repository.repository === 'octo/moved' ? 'octo/secret' : repository.repository,
          visibility: repository.repository === 'octo/public' ? 'PUBLIC' : 'PRIVATE',
          issues: { nodes: cursor ? [second] : [first], pageInfo: {
            hasNextPage: !cursor, endCursor: cursor ? null : 'issue-page-2',
          } },
        },
      };
    }),
  });
  const browse = (repository, params = {}, headers) => fetch(
    origin + '/repository-issues?' + new URLSearchParams({ repository, ...params }),
    { headers },
  );
  const publicUrl = 'https://github.com/octo/public';
  const manifest = async () => (await fetch(origin + '/roadmaps')).json();
  const initial = await manifest();
  assert.equal(parseRepositoryUrl('HTTPS://GITHUB.COM/Octo/Public/').url, publicUrl);
  assert.equal((await browse('https://github.com/octo/public/issues/42')).status, 400);
  assert.equal((await browse('https://github.com/octo/..')).status, 400);
  assert.equal((await browse(publicUrl, { cursor: 'a'.repeat(513) })).status, 400);
  assert.equal((await browse(publicUrl, {}, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.deepEqual(calls, []);

  const privateResponse = await browse('https://github.com/octo/secret');
  const missing = await browse('https://github.com/octo/missing');
  assert.equal(privateResponse.status, 404);
  assert.equal(missing.status, 404);
  assert.deepEqual(await privateResponse.json(), await missing.json());
  assert.equal((await browse('https://github.com/octo/moved')).status, 404);
  assert.equal((await browse('https://github.com/octo/shared')).status, 200);
  assert.equal((await browse('https://github.com/example/demo')).status, 200);

  const pageOne = await browse(' HTTPS://GITHUB.COM/Octo/Public/?from=copy#issues ');
  assert.deepEqual(await pageOne.json(), {
    issues: [{ ...first, url: publicUrl + '/issues/42' }], next: 'issue-page-2',
  });
  const pageTwo = await browse(publicUrl, { cursor: 'issue-page-2' });
  assert.deepEqual(await pageTwo.json(), {
    issues: [{ ...second, url: publicUrl + '/issues/17' }], next: null,
  });
  assert.deepEqual(calls.at(-1), ['octo/public', 'issue-page-2']);
  assert.deepEqual(await manifest(), initial);
});

test('given related PRs and labels, when status is projected, then open stages and development delivery are visible', () => {
  assert.equal(status(rawIssue(10), ['in-progress'], [pull('CLOSED')]).status, 'doing');
  assert.equal(status(rawIssue(10), [], [pull('OPEN', true)]).open[0].stage, 'Draft');
  assert.equal(status(rawIssue(10), [], [pull('OPEN')]).open[0].ci, 'SUCCESS');
  assert.equal(status(rawIssue(10), [], [pull('OPEN')]).open[0].stage, 'In review');
  const open = status(rawIssue(10), [], [{ ...pull('OPEN'), headRefOid: 'a'.repeat(40), baseRefName: 'main' }]).open[0];
  assert.equal(open.head, 'a'.repeat(40));
  assert.equal(open.base, 'main');
  const approval = ['human-review-required'];
  assert.equal(status(rawIssue(10), approval, [pull('MERGED')]).reviewRequired, true);
  const closed = { ...rawIssue(10), state: 'CLOSED', stateReason: 'COMPLETED' };
  assert.equal(status(closed, approval, [pull('MERGED')]).reviewRequired, false);
  assert.equal(status(rawIssue(10), [], [pull('MERGED')]).status, 'done');
  assert.equal(
    status({ ...rawIssue(10), state: 'CLOSED', stateReason: 'NOT_PLANNED' }, [], []).cancelled,
    true,
  );
});

test('given multiple GitHub pages, when read, then all children and connection pages are projected', async () => {
  const nodes = Array.from({ length: 26 }, (_, i) => rawIssue(i + 500));
  const blockers = Array.from({ length: 26 }, (_, i) => rawIssue(i + 800));
  const calls = [];
  const graph = await read(selected(285), async (query) => {
    calls.push(query);
    if (query.includes('subIssues'))
      return {
        repository: {
          issue: {
            title: 'Paged roadmap',
            subIssues: query.includes('after:')
              ? page([{ id: '525' }], 26)
              : page(
                  nodes.slice(0, 25).map(({ id }) => ({ id })),
                  26,
                  'next',
                ),
          },
        },
      };
    if (query.includes('nodes(ids:')) {
      assert.match(query, / body /);
      const ids = JSON.parse(query.match(/nodes\(ids:(\[.*?\])\)/)[1]);
      return {
        nodes: ids.map((id) => ({
          ...nodes.find((node) => node.id === id),
          body: 'Description ' + id,
          blockedBy: id === '500' ? page(blockers.slice(0, 25), 26, 'more-blockers') : page([]),
          labels:
            id === '501'
              ? page(
                  Array.from({ length: 25 }, (_, i) => ({ name: 'tag' + i })),
                  26,
                  'more-labels',
                )
              : page([]),
          closedByPullRequestsReferences: page([]),
        })),
      };
    }
    assert.match(query, /after:"more-blockers".*after:"more-labels"/);
    return {
      p0: { blockedBy: page(blockers.slice(25), 26) },
      p1: { labels: page([{ name: 'in-progress' }], 26) },
    };
  });
  assert.equal(calls.length, 5);
  assert.equal(graph.issues.length, 26);
  assert.equal(graph.external.length, 26);
  assert.equal(graph.issues[25].body, 'Description 525');
  assert.equal(graph.external[0].body, undefined);
  assert.equal(graph.issues[1].status, 'doing');
});

test('release attribution uses commit membership across published SemVer releases and caches evidence', async () => {
  const main = { ...repo, visibility: 'PUBLIC' };
  const other = { nameWithOwner: 'example/other', visibility: 'PUBLIC' };
  const restricted = { nameWithOwner: 'example/restricted', visibility: 'PRIVATE' };
  const hinted = (number, sha, repository = main, baseRepository = repository) => ({
    ...pull('MERGED'), number, repository, baseRepository, mergeCommit: sha && { oid: sha.repeat(40) },
  });
  const released = hinted(11, 'a');
  const prerelease = hinted(12, 'b', other);
  const unreleased = hinted(13, 'c');
  const unknown = hinted(14, null);
  const hidden = hinted(15, 'd', restricted);
  const open = { ...pull('OPEN', true), number: 16, repository: main };
  const child = (number, pulls) => ({
    ...rawIssue(number), repository: main, blockedBy: page([]), labels: page([]),
    closedByPullRequestsReferences: page(pulls),
  });
  const release = (tagName, day, sha, isDraft = false) => ({
    tagName, isDraft, publishedAt: day === null ? null : '2026-01-' + day + 'T00:00:00Z',
    tagCommit: { oid: sha.repeat(40) },
  });
  const first = release('v1.0.1+' + 'maintenance'.repeat(19), '04', '1');
  const late = release('v1.2.0', '06', '2');
  const earlier = release('v1.1.0-rc.1+review', '03', '3');
  const calls = [];
  const graphql = async (query) => {
    if (query.includes('subIssues')) return {
      repository: { ...main, issue: { title: 'Release roadmap', subIssues: page([{ id: '10' }, { id: '20' }]) } },
    };
    if (query.includes('nodes(ids:')) return {
      nodes: [
        child(10, [released, prerelease, unreleased, unknown, hidden, open]),
        child(20, [released]),
      ],
    };
    calls.push(query);
    assert.doesNotMatch(query, /restricted/);
    if (query.includes('releases(first:')) {
      if (query.includes('name:"other"')) return { repository: { ...other, releases: page([earlier]) } };
      const releases = query.includes('after:') ? page([earlier], 5) : page([
        late, first, release('v1.0.0-01', '01', '4'), release('v1.0.0', null, '5', true),
      ], 5, 'release-next');
      return { repository: { ...main, releases } };
    }
    const byTag = new Map([first, late, earlier].map((row) => [row.tagName, row.tagCommit.oid]));
    const aliases = [...query.matchAll(/(t\d+):ref\(qualifiedName:"refs\/tags\/([^"]+)"\)\{compare\(headRef:"([a-f0-9]+)"\)/g)];
    assert.ok(aliases.length);
    const compare = ([, alias, tag, sha]) => {
      assert.ok(byTag.has(tag), tag);
      const contains = sha.startsWith('b') || (sha.startsWith('a') && tag !== earlier.tagName);
      return [alias, { compare: {
        status: contains ? 'BEHIND' : 'DIVERGED', aheadBy: contains ? 0 : 5, behindBy: 3,
        baseTarget: { oid: byTag.get(tag) }, headTarget: { oid: sha },
      } }];
    };
    const repository = query.includes('name:"other"') ? other : main;
    return { repository: { ...repository, ...Object.fromEntries(aliases.map(compare)) } };
  };

  const canShare = (value) => value.visibility === 'PUBLIC';
  const board = await read(selected(285), graphql, canShare);
  const facts = board.releaseAttributions['10'];
  assert.deepEqual(facts.map(({ number, repository, state, release }) => [number, repository, state, release?.tag]), [
    [16, 'example/demo', 'unmerged', undefined], [14, 'example/demo', 'unknown', undefined],
    [13, 'example/demo', 'unreleased', undefined], [12, 'example/other', 'released', earlier.tagName],
    [11, 'example/demo', 'released', first.tagName],
  ]);
  assert.deepEqual(facts[3].release, {
    repository: 'example/other', tag: earlier.tagName, publishedAt: earlier.publishedAt,
    url: 'https://github.com/example/other/releases/tag/v1.1.0-rc.1%2Breview',
  });
  assert.deepEqual(board.releaseAttributions['20'], [facts[4]]);
  assert.equal(board.issues[0].pull.number, 14);
  assert.equal(board.issues[0].open[0].number, 16);
  assert.ok(calls.some((q) => q.includes('after:"release-next"')));
  const callCount = calls.length;
  assert.deepEqual((await read(selected(285), graphql, canShare)).releaseAttributions, board.releaseAttributions);
  assert.equal(calls.length, callCount);
});

test('incomplete release history leaves affected merged PRs unknown without dropping the board', async () => {
  const mergeOid = 'a'.repeat(40);
  const lateOid = 'b'.repeat(40);
  const releases = [
    { tagName: 'v1.0.0', isDraft: false, publishedAt: '2026-01-01T00:00:00Z', tagCommit: null },
    { tagName: 'v2.0.0', isDraft: false, publishedAt: '2026-02-01T00:00:00Z', tagCommit: { oid: lateOid } },
  ];
  for (const failure of ['missing tag', 'truncated history', 'comparison failure', 'changed tag', 'API error']) {
    let compared = false;
    const board = await read(selected(285), async (query) => {
      if (query.includes('subIssues')) return {
        repository: { issue: { title: 'Usable board', subIssues: page([{ id: '10' }]) } },
      };
      if (query.includes('nodes(ids:')) return { nodes: [{
        ...rawIssue(10), blockedBy: page([]), labels: page([]),
        closedByPullRequestsReferences: page([{ ...pull('MERGED'), baseRepository: repo, mergeCommit: { oid: mergeOid } }]),
      }] };
      if (query.includes('releases(first:')) {
        if (failure === 'API error') throw Error('Rate limited');
        const rows = releases.map((row, i) => i || failure === 'missing tag' ? row :
          { ...row, tagCommit: { oid: 'c'.repeat(40) } });
        const connection = failure === 'truncated history' ? page(rows, 201, 'more') : page(rows);
        return { repository: { ...repo, releases: connection } };
      }
      compared = true;
      if (failure === 'comparison failure') throw Error('Comparison failed');
      return { repository: {
        ...repo,
        t0: { compare: {
          status: 'BEHIND', aheadBy: 0, behindBy: 1,
          baseTarget: { oid: lateOid }, headTarget: { oid: mergeOid },
        } },
        t1: { compare: {
          status: 'BEHIND', aheadBy: 0, behindBy: 1,
          baseTarget: { oid: lateOid }, headTarget: { oid: mergeOid },
        } },
      } };
    });
    assert.equal(board.title, 'Usable board', failure);
    assert.equal(board.issues[0].status, 'done', failure);
    assert.equal(board.releaseAttributions['10'][0].state, 'unknown', failure);
    assert.equal(compared, ['comparison failure', 'changed tag'].includes(failure));
  }
});

test('release lookup budget yields unknowns and later refreshes reuse comparisons', async () => {
  const mergeRefs = Array.from({ length: 22 }, (_, i) => ({
    ...pull('MERGED'), number: i + 1, baseRepository: repo,
    mergeCommit: { oid: (i + 1).toString(16).padStart(40, '0') },
  }));
  const tagOid = 'b'.repeat(40);
  let releaseCalls = 0;
  const graphql = async (query) => {
    if (query.includes('subIssues')) return {
      repository: { issue: { title: 'Busy release board', subIssues: page([{ id: '10' }]) } },
    };
    if (query.includes('nodes(ids:')) return { nodes: [{
      ...rawIssue(10), blockedBy: page([]), labels: page([]),
      closedByPullRequestsReferences: page(mergeRefs),
    }] };
    releaseCalls++;
    if (query.includes('releases(first:')) return {
      repository: { ...repo, releases: page([{
        tagName: 'v1.0.0', isDraft: false, publishedAt: '2026-01-01T00:00:00Z', tagCommit: { oid: tagOid },
      }]) },
    };
    return { repository: {
      ...repo,
      t0: { compare: {
        status: 'AHEAD', aheadBy: 1, behindBy: 0,
        baseTarget: { oid: tagOid }, headTarget: { oid: query.match(/headRef:"([a-f0-9]+)"/)[1] },
      } },
    } };
  };
  const initial = await read(selected(285), graphql);
  assert.equal(initial.releaseAttributions['10'].filter(({ state }) => state === 'unreleased').length, 19);
  assert.equal(initial.releaseAttributions['10'].filter(({ state }) => state === 'unknown').length, 3);
  assert.equal(releaseCalls, 20);
  const refreshed = await read(selected(285), graphql);
  assert.ok(refreshed.releaseAttributions['10'].every(({ state }) => state === 'unreleased'));
  assert.equal(releaseCalls, 23);
});

test('release metadata cannot make an otherwise valid snapshot too large', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'tracker-release-size-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const core = snapshot(selected(285), [issue(1)]);
  const byteLimit = 1024 * 1024;
  const initialSize = Buffer.byteLength(JSON.stringify({ ...core, waveHistory: [[1, ['1']]] }));
  const origin = await start(t, {
    cacheDir: dir,
    read: async () => ({
      ...core,
      title: core.title + 'a'.repeat(byteLimit - initialSize - 1),
      releaseAttributions: { '1': [{ number: 4, repository: 'example/demo', state: 'unknown' }] },
    }),
  });
  const data = await waitForSnapshot(origin, 285, (result) => result.roadmap && !result.refreshing);
  assert.equal(Object.hasOwn(data.roadmap, 'releaseAttributions'), false);
  assert.equal(Buffer.byteLength(JSON.stringify(data.roadmap)), byteLimit - 1);
  assert.equal(data.roadmap.issues[0].number, 1);
});

test('large descriptions survive an offline restart without displacing the board', async (t) => {
  const cacheDir = await fs.mkdtemp(join(tmpdir(), 'tracker-descriptions-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  const body = 'x'.repeat(60000);
  const cards = Array.from({ length: 20 }, (_, i) => issue(i + 1, [], { body }));
  const origin = await start(t, { cacheDir, read: async (target) => snapshot(target, cards) });
  const fresh = await waitForSnapshot(origin, 285, (data) => !data.refreshing && data.roadmap);
  assert.equal(fresh.roadmap.issues.at(-1).body, body);
  const offline = await start(t, { cacheDir, read: async () => { throw Error('Offline'); } });
  const cached = await waitForSnapshot(offline, 285, (data) => data.warning);
  assert.equal(cached.version, fresh.version);
  assert.equal(cached.roadmap.issues[0].body, body);
});

test('a board restart retains only verified release evidence for matching visible merged PRs', async (t) => {
  const cacheDir = await fs.mkdtemp(join(tmpdir(), 'tracker-release-history-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  const repository = repo.nameWithOwner;
  const release = {
    repository, tag: 'v1.0.0', publishedAt: '2026-01-01T00:00:00Z',
    url: 'https://github.com/example/demo/releases/tag/v1.0.0',
  };
  const newer = {
    ...release, tag: 'v1.1.0', publishedAt: '2026-02-01T00:00:00Z',
    url: 'https://github.com/example/demo/releases/tag/v1.1.0',
  };
  const merge = (number, state, extra = {}) => ({
    repository, number, state, baseRepository: repository, mergeOid: 'a'.repeat(40), ...extra,
  });

  async function refreshBoard(releaseAttributions) {
    const server = service({
      roadmaps: [roadmapUrl(285)],
      cacheDir,
      read: async (target) => ({ ...snapshot(target, [issue(1), issue(2)]), releaseAttributions }),
    });
    await new Promise((resolve) => server.listen(0, 'localhost', resolve));
    try {
      const origin = 'http://localhost:' + server.address().port;
      return await waitForSnapshot(origin, 285, (data) => data.roadmap && !data.refreshing);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  const original = Array.from({ length: 8 }, (_, i) => merge(i + 1, 'released', { release }));
  await refreshBoard({ 1: original });
  const data = await refreshBoard({
    1: [
      merge(1, 'unknown'),
      merge(2, 'unknown', { mergeOid: 'b'.repeat(40) }),
      merge(3, 'unknown', { mergeOid: undefined, baseRepository: undefined }),
      merge(4, 'unmerged', { mergeOid: undefined, baseRepository: undefined }),
      merge(5, 'released', { release: newer }),
      merge(6, 'unreleased'),
      merge(8, 'unknown', { baseRepository: 'example/other' }),
    ],
    2: [merge(7, 'unknown')],
  });
  const facts = data.roadmap.releaseAttributions;
  assert.deepEqual(facts[1], [
    original[0],
    merge(2, 'unknown', { mergeOid: 'b'.repeat(40) }),
    { repository, number: 3, state: 'unknown' },
    { repository, number: 4, state: 'unmerged' },
    merge(5, 'released', { release: newer }),
    merge(6, 'unreleased'),
    merge(8, 'unknown', { baseRepository: 'example/other' }),
  ]);
  assert.deepEqual(facts[2], [merge(7, 'unknown')]);
});

test('given incomplete, unstable or oversized responses, when read, then a full snapshot is rejected', async () => {
  const result = (subIssues) => ({ repository: { issue: { title: 'Fault', subIssues } } });
  await assert.rejects(
    read(selected(285), async () => result(page([], 201))),
    /limit/,
  );
  await assert.rejects(
    read(selected(285), async () => result(page([], 2))),
    /pagination/,
  );
  await assert.rejects(
    read(selected(285), async (query) =>
      result(query.includes('after:') ? page([{ id: 'b' }], 4) : page([{ id: 'a' }], 3, 'next')),
    ),
    /changed/,
  );
});

test('given restricted linked repositories, when a registered board is read, then only authorized data is projected', async () => {
  const publicRepo = { ...repo, visibility: 'PUBLIC' };
  const privateRepo = { nameWithOwner: 'example/private', visibility: 'PRIVATE' };
  const approvedRepo = { nameWithOwner: 'example/approved', visibility: 'INTERNAL' };
  const canShare = (repository) => repository.visibility === 'PUBLIC' || repository === approvedRepo;
  const publicChild = {
    ...rawIssue(10),
    repository: publicRepo,
    blockedBy: page([
      { ...rawIssue(51), repository: privateRepo },
      { ...rawIssue(52), state: 'CLOSED', stateReason: 'COMPLETED', repository: approvedRepo },
    ]),
    labels: page([]),
    closedByPullRequestsReferences: page([{ ...pull('MERGED'), repository: privateRepo }]),
  };
  const privateChild = {
    ...rawIssue(11),
    repository: privateRepo,
    blockedBy: page([]),
    labels: page([]),
    closedByPullRequestsReferences: page([]),
  };
  const graph = await read(selected(285), async (query) =>
    query.includes('subIssues')
      ? {
          repository: {
            ...publicRepo,
            issue: { title: 'Public roadmap', subIssues: page([{ id: '10' }, { id: '11' }]) },
          },
        }
      : { nodes: [publicChild, privateChild] }, canShare);
  assert.deepEqual(graph.issues.map(({ number }) => number), [10]);
  assert.equal(graph.issues[0].status, 'todo');
  assert.deepEqual(graph.issues[0].after, ['example/approved#52']);
  assert.deepEqual(graph.external.map(({ number, closed }) => [number, closed]), [[52, true]]);
  assert.doesNotMatch(JSON.stringify(graph), /example\/private/);
  await assert.rejects(
    read(selected(285), async () => ({
      repository: { ...publicRepo, visibility: 'PRIVATE', issue: { title: 'Private roadmap' } },
    }), canShare),
    /unavailable to this tracker/,
  );
});

test('given a wide graph, review holds, external blockers and cycles, when scheduled, then every wave and hold is valid', async () => {
  const { schedule } = await import('./waves.mjs');
  const many = Array.from({ length: 200 }, (_, i) => issue(i + 100));
  const { waves } = schedule(many, []);
  assert.equal(waves.length, 40);
  assert.ok(waves.every((wave) => wave.length === 5));
  for (const limit of [1, 3, 8, 10]) {
    const wider = schedule(many, [], limit).waves;
    assert.equal(wider.length, Math.ceil(many.length / limit));
    assert.equal(wider[0].length, limit);
  }
  const result = schedule(
    [
      issue(1, [], { status: 'done', reviewRequired: true }),
      issue(2, [1, 80], { status: 'done' }),
      issue(3, [2]),
      issue(4, [5]),
      issue(5, [4]),
      issue(6, [4]),
      issue(7, [3, 2]),
    ],
    [issue(80)],
  );
  for (const row of result.waves)
    for (const card of row) {
      for (const id of card.parents) assert.ok(result.byId.get(id).wave < card.wave);
    }
  assert.deepEqual(result.byId.get('3').waiting.sort(), ['1', '80']);
  assert.deepEqual(result.byId.get('7').visible, ['3']);
  assert.deepEqual(result.byId.get('4').waiting, ['5']);
  assert.deepEqual(
    result.unscheduled.map((card) => [card.id, !!card.cycle]),
    [
      ['4', true],
      ['5', true],
      ['6', false],
    ],
  );
});

test('closed approval holds disappear from direct and transitive dependencies in saved graphs', async () => {
  const { schedule } = await import('./waves.mjs');
  const labels = ['human-review-required'];
  const ancestor = issue(1, [], { closed: true, status: 'done', reviewRequired: true, labels });
  const middle = issue(2, [1], { closed: true, status: 'done' });
  const external = issue(80, [], {
    id: 'example/other#80', closed: true, status: 'done', reviewRequired: true,
  });
  const direct = issue(3, [1, external.id]);
  const transitive = issue(4, [2, external.id]);
  const cancelled = issue(5, [], { closed: true, cancelled: true, reviewRequired: true });
  const waitsForCancelled = issue(6, [5]);

  const plan = (prerequisite) =>
    schedule([prerequisite, middle, direct, transitive, cancelled, waitsForCancelled], [external]);
  const closed = plan(ancestor);
  for (const card of [direct, transitive]) assert.equal(closed.byId.get(card.id).ready, true);
  assert.equal(closed.byId.get(ancestor.id).reviewRequired, false);
  assert.equal(closed.outside.get(external.id).reviewRequired, false);
  assert.deepEqual(closed.byId.get(ancestor.id).labels, labels);
  assert.deepEqual(closed.byId.get(waitsForCancelled.id).waiting, [cancelled.id]);
  assert.equal(closed.byId.get(cancelled.id).reviewRequired, false);
  assert.equal(ancestor.reviewRequired, true);

  // The issue still has its merged PR after reopening.
  const reopened = plan({ ...ancestor, closed: false });
  for (const card of [direct, transitive]) assert.deepEqual(reopened.byId.get(card.id).waiting, [ancestor.id]);
});

test('wave completion requires explicit closure for every assigned issue', async () => {
  const { isWaveComplete } = await import('./waves.mjs');
  const closed = issue(1, [], { closed: true });
  assert.equal(isWaveComplete([closed]), true);
  assert.equal(isWaveComplete([]), false);
  assert.equal(isWaveComplete([closed, issue(2, [], { closed: false })]), false);
  assert.equal(isWaveComplete([closed, issue(2, [], { status: 'done' })]), false);
});

test('completed wave membership is reserved before backfilling new issues', async () => {
  const { schedule } = await import('./waves.mjs');
  const closed = (number, after = []) => issue(number, after, { closed: true, status: 'done' });
  const placements = ({ waves }) => waves.map((cards) => [cards[0].wave, cards.map(({ id }) => id)]);
  const initial = [issue(1), closed(2), issue(3, [1, 2]), issue(4, [3])];
  const previous = placements(schedule(initial, [], 3));
  assert.deepEqual(previous, [[1, ['1', '2']], [2, ['3']], [3, ['4']]]);

  const refreshed = [closed(1), closed(2), issue(3, [1, 2]), issue(4, [3]), issue(5)];
  assert.deepEqual(placements(schedule(refreshed, [], 3, previous)), [
    [1, ['1', '2']], [2, ['3', '5']], [3, ['4']],
  ]);
  assert.deepEqual(placements(schedule(refreshed, [], 1, previous)), [
    [1, ['1', '2']], [2, ['3']], [3, ['4']], [4, ['5']],
  ]);
  assert.deepEqual(placements(schedule([...initial, issue(5)], [], 3, previous)), [
    [1, ['1', '2', '5']], [2, ['3']], [3, ['4']],
  ]);

  const allClosed = [closed(1), closed(2), closed(3, [1, 2]), closed(4, [3])];
  assert.deepEqual(placements(schedule([...allClosed, issue(5)], [], 3, previous)), [
    ...previous, [4, ['5']],
  ]);
  assert.deepEqual(placements(schedule([closed(3), closed(4, [3])], [], 3, previous)), [
    [2, ['3']], [3, ['4']],
  ]);

  const edited = [closed(1, [5]), closed(2), issue(3, [1, 2]), issue(4, [3]), issue(5)];
  const moved = schedule(edited, [], 3, previous);
  assert.ok(moved.byId.get('1').wave > moved.byId.get('5').wave);
  assert.ok(moved.byId.get('3').wave > moved.byId.get('1').wave);
  edited[4].after = ['1'];
  const cyclic = schedule(edited, [], 3, previous);
  assert.deepEqual(cyclic.unscheduled.map(({ id, cycle }) => [id, !!cycle]), [
    ['1', true], ['3', false], ['4', false], ['5', true],
  ]);

  const latePrerequisite = [issue(1), issue(2, [1]), issue(3, [2]), closed(4), closed(5, [3])];
  const released = placements(schedule(latePrerequisite, [], 2, [[3, ['4', '5']]]));
  assert.deepEqual(released, [[1, ['1', '4']], [2, ['2']], [3, ['3']], [4, ['5']]]);
  assert.deepEqual(placements(schedule(latePrerequisite, [], 2, released)), released);
});

test('wave history seeds from an older snapshot and survives cache loss and restart', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-wave-history-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = join(dir, createHash('sha256').update(roadmapUrl(285)).digest('hex') + '.json');
  const previous = snapshot(selected(285), [issue(1), issue(2, [1])]);
  await fs.writeFile(file, JSON.stringify({ at: '2000-01-01T00:00:00Z', roadmap: previous }));
  const completed = issue(1, [], { closed: true, status: 'done' });
  const issues = [completed, issue(2, [1]), issue(3)];
  await fs.mkdir(file + '.waves.tmp');
  const origin = await start(t, {
    cacheDir: dir,
    read: async (roadmap) => snapshot(roadmap, issues),
  });
  const fresh = await waitForSnapshot(origin, 285, (data) => !data.refreshing && data.roadmap);
  assert.deepEqual(fresh.roadmap.waveHistory, [[1, ['1']], [2, ['2', '3']]]);
  assert.equal(fresh.warning, 'Could not save wave placements');
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).roadmap.waveHistory, fresh.roadmap.waveHistory);

  await fs.rmdir(file + '.waves.tmp');
  const recovered = await start(t, {
    cacheDir: dir,
    read: async (roadmap) => snapshot(roadmap, issues),
  });
  const settled = await waitForSnapshot(recovered, 285, (data) => !data.refreshing && data.roadmap);
  assert.equal(settled.warning, '');
  assert.deepEqual(settled.roadmap.waveHistory, fresh.roadmap.waveHistory);
  await fs.unlink(file);

  const restarted = await start(t, {
    cacheDir: dir,
    read: async (roadmap) => snapshot(roadmap, [issue(4), ...issues]),
  });
  const firstBoard = await waitForSnapshot(restarted, 285, (data) => !data.refreshing && data.roadmap);
  assert.deepEqual(firstBoard.roadmap.waveHistory, [[1, ['1']], [2, ['4', '2', '3']]]);
  const anotherBoard = await waitForSnapshot(restarted, 282, (data) => !data.refreshing && data.roadmap);
  assert.deepEqual(anotherBoard.roadmap.waveHistory, [[1, ['4', '1', '3']], [2, ['2']]]);
});

test('forced refresh stays due at capacity and shares the next read for that board', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-refresh-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const calls = [];
  const gates = new Map();
  const origin = await start(t, {
    cacheDir: dir,
    refreshInterval: 600000,
    read: async (roadmap) => {
      calls.push(roadmap.url);
      await gates.get(roadmap.url)?.promise;
      return snapshot(roadmap, [issue(calls.length)]);
    },
  });
  const force = async (number) => (await fetch(origin + '/snapshot' + query(number), {
    headers: { 'X-Tracker-Refresh': '1' },
  })).json();
  const settled = (number) => waitForSnapshot(origin, number, (data) => !data.refreshing);
  await settled(285);
  await settled(282);
  const occupied = Promise.withResolvers();
  gates.set(roadmapUrl(123), occupied);
  gates.set(roadmapUrl(999), occupied);
  await force(123);
  await force(999);
  const queued = await force(285);
  assert.equal(queued.refreshing, true);
  assert.equal(queued.roadmap.issues[0].number, 1);
  assert.equal(calls.length, 4);
  occupied.resolve();
  await settled(123);
  await settled(999);
  const delayed = Promise.withResolvers();
  gates.set(roadmapUrl(285), delayed);
  await waitForSnapshot(origin, 285, (data) => data.refreshing);
  await Promise.all([force(285), force(285)]);
  delayed.resolve();
  assert.equal((await settled(285)).roadmap.issues[0].number, 5);
  assert.equal((await settled(282)).roadmap.issues[0].number, 2);
  assert.deepEqual(calls, [285, 282, 123, 999, 285].map(roadmapUrl));
});

test('given concurrent roadmap reads, when GitHub is slow or fails, then HTTP stays available and cached roadmaps stay isolated', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-cache-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const calls = [];
  const release = Promise.withResolvers();
  const origin = await start(t, {
    cacheDir: dir,
    read: async (roadmap) => {
      calls.push(roadmap.repository);
      await release.promise;
      return snapshot(roadmap, [issue(roadmap.repository === 'example/other' ? 283 : 286)]);
    },
  });
  const burst = await Promise.all(
    [285, 285, 282, 123].map(async (number) =>
      (await fetch(origin + '/snapshot' + query(number))).json(),
    ),
  );
  assert.ok(burst.every((data) => data.refreshing));
  assert.deepEqual(calls.sort(), ['example/demo', 'example/other']);
  assert.equal((await fetch(origin + '/?roadmap=0')).status, 404);
  assert.equal((await fetch(origin + '/tracker.css')).status, 200);
  release.resolve();
  const previous = await waitForSnapshot(origin, 285, (data) => data.roadmap && !data.refreshing);
  await waitForSnapshot(origin, 282, (data) => data.roadmap && !data.refreshing);
  assert.equal(
    (await (await fetch(origin + '/snapshot' + query(285) + '&version=' + previous.version)).json())
      .roadmap,
    undefined,
  );
  const offline = await start(t, {
    cacheDir: dir,
    read: async () => {
      throw Error('Offline');
    },
  });
  const cached = await waitForSnapshot(offline, 282, (data) => data.warning);
  assert.equal(cached.roadmap.issues[0].id, '283');
  assert.equal((await waitForSnapshot(offline, 999, (data) => data.warning)).roadmap, undefined);
});

function submitRoadmap(origin, url, headers = {}) {
  return fetch(origin + '/roadmaps', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ url }),
  });
}

test('given pasted roadmap URLs, when registered, then access is enforced and successful entries survive restart', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-registration-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const calls = [];
  const publicIssue = 'https://github.com/octo/public/issues/42';
  const privateIssue = 'https://github.com/octo/secret/issues/42';
  const allowedIssue = 'https://github.com/octo/shared/issues/42';
  const options = {
    cacheDir: dir,
    allowedRepositories: ['Octo/Shared'],
    read: async (roadmap) => snapshot(roadmap),
    lookupIssue: async ({ number, repository }) => {
      calls.push(repository);
      if (number === 99) throw Error('GitHub access failed');
      return {
        nameWithOwner: repository === 'octo/moved' ? 'octo/secret' : repository,
        visibility: repository === 'octo/public' ? 'PUBLIC' : 'PRIVATE',
        issueOrPullRequest: { __typename: number === 17 ? 'PullRequest' : 'Issue' },
      };
    },
  };
  const origin = await start(t, options);
  const manifest = (base) => fetch(base + '/roadmaps').then((response) => response.json());
  const before = await manifest(origin);
  const submit = (url, headers) => submitRoadmap(origin, url, headers);
  assert.equal((await submit(publicIssue, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await submit('https://github.com/octo/public/pull/17')).status, 400);
  assert.equal((await submit('https://example.com/octo/public/issues/42')).status, 400);
  assert.equal((await submit('x'.repeat(2048))).status, 413);
  assert.deepEqual(calls, []);
  assert.equal((await submit('https://github.com/octo/public/issues/17')).status, 400);
  const denied = await submit(privateIssue);
  const missing = await submit('https://github.com/octo/public/issues/99');
  assert.equal(denied.status, 404);
  assert.equal(missing.status, 404);
  assert.deepEqual(await denied.json(), await missing.json());
  assert.equal((await submit('https://github.com/octo/moved/issues/42')).status, 404);
  assert.deepEqual(await manifest(origin), before);
  assert.equal((await submit(before[0])).status, 200);

  const results = await Promise.all([
    submit('  HTTPS://GITHUB.COM/Octo/Public/issues/42/?from=copy#issuecomment-1  '),
    submit(publicIssue),
  ]);
  assert.ok(results.some(({ status }) => status === 201));
  for (const response of results) {
    assert.ok(response.ok);
    assert.deepEqual(await response.json(), { url: publicIssue });
  }
  assert.equal(calls.filter((name) => name === 'octo/public').length, 3);
  assert.equal((await submit(allowedIssue)).status, 201);
  const after = [...before, publicIssue, allowedIssue];
  assert.deepEqual(await manifest(origin), after);
  const board = (url) => '/?' + new URLSearchParams({ roadmap: url });
  assert.equal((await fetch(origin + board(publicIssue))).status, 200);
  assert.equal((await fetch(origin + board(privateIssue))).status, 404);

  const restarted = await start(t, options);
  assert.deepEqual(await manifest(restarted), after);
  assert.equal((await submitRoadmap(restarted, publicIssue)).status, 200);
  const revoked = await start(t, { ...options, allowedRepositories: [] });
  assert.deepEqual(await manifest(revoked), [...before, publicIssue]);
  assert.equal((await fetch(revoked + board(allowedIssue))).status, 404);
});

test('given a registry write failure, when registration is retried, then only the saved registration becomes visible', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-registration-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const blockedPath = join(dir, 'roadmaps.json.tmp');
  await fs.mkdir(blockedPath);
  const origin = await start(t, {
    cacheDir: dir,
    lookupIssue: async ({ repository }) => ({
      nameWithOwner: repository,
      visibility: 'PUBLIC',
      issueOrPullRequest: { __typename: 'Issue' },
    }),
  });
  const target = 'https://github.com/octo/public/issues/42';
  assert.equal((await submitRoadmap(origin, target)).status, 503);
  const board = origin + '/?' + new URLSearchParams({ roadmap: target });
  assert.equal((await fetch(board)).status, 404);
  await fs.rmdir(blockedPath);
  assert.equal((await submitRoadmap(origin, target)).status, 201);
  assert.equal((await fetch(board)).status, 200);
});

test('given shared settings, when edited concurrently, then canonical roadmap overrides remain isolated across restarts', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-settings-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const options = { cacheDir: dir, read: async (roadmap) => snapshot(roadmap, [issue(1)]) };
  const origin = await start(t, options);
  const canonical = '/settings' + query(285);
  const alias = '/settings?' + new URLSearchParams({ roadmap: roadmapUrl(285).toUpperCase() + '/' });
  const get = (base, number) => fetch(base + '/settings' + query(number)).then((response) => response.json());
  const patch = (scope, value, path = canonical, headers = {}) => fetch(origin + path, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ name: 'maxIssuesPerWave', scope, value }),
  });
  const waveSetting = (trackerDefault, override = null) => ({
    trackerDefault, override, effective: override ?? trackerDefault,
  });

  assert.deepEqual(await get(origin, 285), { roadmap: roadmapUrl(285), mergeMethod: 'merge', cleanupAfterMerge: false, maxIssuesPerWave: waveSetting(5) });
  const preference = (name, scope, value) => fetch(origin + canonical, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, scope, value }),
  });
  const cleanup = (scope, value) => preference('cleanupAfterMerge', scope, value);
  assert.equal((await preference('mergeMethod', 'roadmap', 'merge')).status, 400);
  for (const invalid of ['octopus', null, false, ['merge']])
    assert.equal((await preference('mergeMethod', 'tracker', invalid)).status, 400);
  assert.equal((await preference('mergeMethod', 'tracker', 'rebase')).status, 200);
  assert.equal((await cleanup('roadmap', true)).status, 400);
  assert.equal((await cleanup('tracker', 'false')).status, 400);
  assert.equal((await cleanup('tracker', true)).status, 200);
  const before = await waitForSnapshot(origin, 285, (data) => data.roadmap && !data.refreshing);
  assert.equal(before.waveLimit, 5);
  for (const value of [0, 11, 1.5, '8'])
    assert.equal((await patch('roadmap', value)).status, 400);
  assert.equal((await patch('tracker', null)).status, 400);
  assert.equal((await patch('issue', 8)).status, 400);
  assert.equal((await patch('roadmap', 8, '/settings?roadmap=https://github.com/example/demo/issues/17')).status, 404);
  assert.equal((await patch('roadmap', 8, canonical, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await patch('roadmap', 8, canonical, { 'Sec-Fetch-Site': 'same-site' })).status, 403);
  assert.equal((await patch('roadmap', 8, canonical, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await patch('roadmap', '8'.repeat(2048))).status, 413);

  const responses = await Promise.all([
    patch('tracker', 3),
    patch('roadmap', 8, alias),
    patch('roadmap', 1, '/settings' + query(282)),
  ]);
  assert.ok(responses.every((response) => response.ok));
  assert.equal((await responses[1].json()).roadmap, roadmapUrl(285));
  const settingsFile = join(dir, 'settings.json');
  const saved = await fs.readFile(settingsFile, 'utf8');
  assert.deepEqual(JSON.parse(saved), {
    defaults: { mergeMethod: 'rebase', cleanupAfterMerge: true, maxIssuesPerWave: 3 },
    overrides: {
      [roadmapUrl(285)]: { maxIssuesPerWave: 8 },
      [roadmapUrl(282)]: { maxIssuesPerWave: 1 },
    },
  });
  const after = await (await fetch(origin + '/snapshot' + query(285) + '&version=' + before.version)).json();
  assert.equal(after.roadmap, undefined);
  assert.equal(after.version, before.version);
  assert.equal(after.waveLimit, 8);

  await fs.mkdir(settingsFile + '.tmp');
  assert.equal((await patch('roadmap', null, alias)).status, 503);
  assert.deepEqual((await get(origin, 285)).maxIssuesPerWave, waveSetting(3, 8));
  assert.equal(await fs.readFile(settingsFile, 'utf8'), saved);
  await fs.rmdir(settingsFile + '.tmp');
  assert.deepEqual((await (await patch('roadmap', null, alias)).json()).maxIssuesPerWave, waveSetting(3));

  const restarted = await start(t, options);
  assert.equal((await get(restarted, 282)).mergeMethod, 'rebase');
  assert.equal((await get(restarted, 282)).cleanupAfterMerge, true);
  assert.deepEqual((await get(restarted, 285)).maxIssuesPerWave, waveSetting(3));
  assert.deepEqual((await get(restarted, 282)).maxIssuesPerWave, waveSetting(3, 1));
  assert.deepEqual((await get(restarted, 123)).maxIssuesPerWave, waveSetting(3));
});

async function codexSettingsFixture(t) {
  const dir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'tracker-codex-settings-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const host = 'tracker.example';
  const operator = 'operator@example.com';
  const expectedOrigin = 'https://' + host;
  const auth = {
    Host: 'localhost', Origin: expectedOrigin, 'Content-Type': 'application/json',
    'X-Forwarded-Host': host, 'X-Forwarded-Proto': 'https', 'Tailscale-User-Login': operator,
  };
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let catalogFails = false;
  const app = await appServerFixture(t, dir, {
    listModels({ params, reply, reject }) {
      if (catalogFails) return reject();
      if (!params.cursor) return reply({
        data: [{ model: 'hidden', displayName: 'Hidden', hidden: true }, { model: '--bad', displayName: 'Invalid' }],
        nextCursor: 'second',
      });
      return reply({
        data: [{ id: 'fixture', model: 'example/demo-v1', displayName: 'Demo', description: 'Metadata' }],
        nextCursor: null,
      });
    },
  });
  async function startWithSettings(socketPath) {
    const server = service({
      roadmaps: [roadmapUrl(285), roadmapUrl(123)], host, cacheDir: dir,
      read: async (roadmap) => snapshot(roadmap, roadmap.number === 285
        ? [issue(11), issue(12), issue(13)] : [issue(11), issue(14), issue(15, [], { closed: true })]),
      codex: {
        tailscale: { socketPath, users: [operator] }, appServerSocket: app.socketPath,
        repositories: { 'example/demo': { checkout: dir, base: 'main' } },
      },
      lookupIssue: async ({ repository, number }) => {
        if (number === 11) {
          entered.resolve();
          await release.promise;
        }
        return {
          nameWithOwner: repository, visibility: 'PUBLIC',
          issueOrPullRequest: { __typename: 'Issue', number, state: 'OPEN' },
        };
      },
      codexRuntime: {
        git: async (checkout, [verb, arg]) => {
          if (verb === 'rev-parse') return arg === '--show-toplevel' ? checkout : 'a'.repeat(40);
          if (verb === 'remote') return 'https://github.com/example/demo.git';
          if (verb === 'ls-tree') return '100644 blob fixture';
          return '';
        },

      },
    });
    await server.listenTailscale();
    await new Promise((resolve) => server.listen(0, 'localhost', resolve));
    t.after(() => {
      release.resolve();
      return new Promise((resolve) => server.close(resolve));
    });
    return 'http://localhost:' + server.address().port;
  }
  const socketPath = join(dir, 'serve.sock');
  const origin = await startWithSettings(socketPath);
  async function request(path, { body, headers = auth, socket = socketPath } = {}) {
    const response = await codexRequest(path, {
      via: { socketPath: socket }, headers, method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return [response.status, await response.json()];
  }
  const get = (options) => request('/codex-settings', options);
  const save = (body, headers) => request('/codex-settings', { body, headers });
  const launch = (number) => request('/codex-runs' + query(285), { body: { issue: roadmapUrl(number) } });
  const inherited = { model: null, reasoningEffort: null };
  const chosen = { model: 'example/demo-v1', reasoningEffort: 'high' };
  const changed = { model: null, reasoningEffort: 'medium' };

  return {
    dir, host, auth, entered, release, app, startWithSettings, origin, request, get, save, launch,
    inherited, chosen, changed, failCatalog() { catalogFails = true; },
  };
}

test('Codex launch defaults persist, require trusted Serve, and apply only to new runs', async (t) => {
  const {
    dir, host, auth, entered, release, app, startWithSettings, origin, request, get, save, launch,
    inherited, chosen, changed, failCatalog,
  } = await codexSettingsFixture(t);
  assert.deepEqual(await get(), [200, inherited]);
  const fakeServe = { ...auth, Host: host };
  assert.equal((await fetch(origin + '/codex-settings', { headers: fakeServe })).status, 403);
  assert.equal((await fetch(origin + '/codex-models', { headers: fakeServe })).status, 403);
  assert.equal((await fetch(origin + '/codex-settings', {
    method: 'POST', headers: fakeServe, body: JSON.stringify(chosen),
  })).status, 403);
  for (const headers of [
    { ...auth, 'Tailscale-User-Login': 'outsider@example.com' },
    { ...auth, 'Sec-Fetch-Site': 'same-site' },
    { ...auth, 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    assert.equal((await get({ headers }))[0], 403);
    assert.equal((await request('/codex-models', { headers }))[0], 403);
    assert.equal((await save(chosen, headers))[0], 403);
  }
  assert.equal((await save(chosen, { ...auth, Origin: 'https://other.example' }))[0], 403);
  assert.equal((await save(chosen, { ...auth, Origin: '' }))[0], 403);
  for (const body of [{}, { ...chosen, model: '--profile=other' },
    { ...chosen, model: 'demo\nreasoning_effort="high"' }, { ...chosen, reasoningEffort: 'huge' },
    { ...chosen, extra: null }])
    assert.equal((await save(body))[0], 400);

  assert.equal((await request('/codex-models', { body: {} }))[0], 405);
  assert.equal(app.requests.length, 0);
  assert.deepEqual(await request('/codex-models'), [200, {
    models: [{ model: chosen.model, displayName: 'Demo' }],
  }]);
  assert.deepEqual(app.requests.filter(({ method }) => method === 'model/list').map(({ params }) => params), [
    { limit: 100, includeHidden: false }, { cursor: 'second', limit: 100, includeHidden: false },
  ]);
  assert.deepEqual(await save(chosen), [200, chosen]);
  failCatalog();
  assert.deepEqual(await request('/codex-models'), [503, { error: 'Could not load Codex models.' }]);
  assert.deepEqual(await get(), [200, chosen]);
  await waitForSnapshot(origin, 285, (data) => Boolean(data.roadmap));
  const starting = launch(11);
  try {
    // Bound fixture setup so an early rejection cannot hang the test.
    await Promise.race([entered.promise, starting.then(([status]) => {
      throw Error('Expected an in-flight launch, received ' + status);
    })]);
    const waveChange = fetch(origin + '/settings' + query(285), {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'maxIssuesPerWave', scope: 'tracker', value: 8 }),
    });
    assert.deepEqual(await save(changed), [200, changed]);
    assert.equal((await waveChange).status, 200);
  } finally {
    release.resolve();
  }
  assert.equal((await starting)[0], 202);
  assert.equal(app.requests.find(({ method }) => method === 'thread/start').params.model, chosen.model);
  assert.equal(app.turns[0].params.model, chosen.model);
  assert.equal(app.turns[0].params.effort, 'high');
  app.finish(0);

  const otherSocket = join(dir, 'restart.sock');
  const restarted = await startWithSettings(otherSocket);
  assert.deepEqual(await get({ socket: otherSocket }), [200, changed]);
  const otherDefaults = await (await fetch(restarted + '/settings' + query(285))).json();
  assert.equal(otherDefaults.maxIssuesPerWave.trackerDefault, 8);
  assert.equal((await launch(12))[0], 202);
  assert.equal(app.requests.filter(({ method }) => method === 'thread/start')[1].params.model, undefined);
  assert.equal(app.turns[1].params.model, undefined);
  assert.equal(app.turns[1].params.effort, 'medium');
  assert.deepEqual(await save(inherited), [200, inherited]);
  assert.equal((await launch(13))[0], 202);
  assert.equal(app.requests.filter(({ method }) => method === 'thread/start')[2].params.model, undefined);
  assert.equal(app.turns[2].params.effort, undefined);
});

test('Codex issue overrides persist across roadmaps, require operator access and resolve each launch field', async (t) => {
  const {
    dir, auth, entered, release, app, startWithSettings, origin, request, save, launch, inherited, chosen, changed,
  } = await codexSettingsFixture(t);
  const path = (board, number) => '/codex-issue-settings' + query(board) + '&issue=' + encodeURIComponent(roadmapUrl(number));
  const shared = path(285, 11);
  const other = '/codex-issue-settings' + query(123) + '&issue=' +
    encodeURIComponent('https://github.com/Example/Demo/issues/11/');
  await Promise.all([285, 123].map((board) => waitForSnapshot(origin, board, (data) => Boolean(data.roadmap))));
  for (const headers of [
    { ...auth, 'Tailscale-User-Login': 'outsider@example.com' },
    { ...auth, 'Sec-Fetch-Site': 'same-site' },
    { ...auth, 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    assert.equal((await request(shared, { headers }))[0], 403);
    assert.equal((await request(shared, { headers, body: chosen }))[0], 403);
  }
  assert.equal((await request(shared, { headers: { ...auth, Origin: 'https://other.example' }, body: chosen }))[0], 403);
  for (const invalid of [path(285, 14), path(123, 12), path(123, 15), shared + '&issue=bad', '/codex-issue-settings']) {
    assert.equal((await request(invalid))[0], 404);
    assert.equal((await request(invalid, { body: chosen }))[0], 404);
  }
  for (const body of [{ ...chosen, model: '--bad' }, { ...chosen, reasoningEffort: 'huge' }, { ...chosen, extra: true }])
    assert.equal((await request(shared, { body }))[0], 400);

  await save(chosen);
  const modelOnly = { model: 'demo-other', reasoningEffort: null };
  const expected = [200, {
    trackerDefault: chosen, override: modelOnly, effective: { ...chosen, model: modelOnly.model },
  }];
  assert.deepEqual(await request(shared, { body: modelOnly }), expected);
  assert.deepEqual(await request(other), expected);
  assert.deepEqual(await request(path(285, 12)), [200, {
    trackerDefault: chosen, override: inherited, effective: chosen,
  }]);
  const socket = join(dir, 'other.sock');
  const restarted = await startWithSettings(socket);
  await waitForSnapshot(restarted, 123, (data) => Boolean(data.roadmap));
  assert.deepEqual(await request(other, { socket }), expected);
  const stale = await request('/codex-runs' + query(285), {
    headers: { ...auth, 'X-Codex-Settings': '[null,null]' }, body: { issue: roadmapUrl(11) },
  });
  assert.equal(stale[0], 409);
  const starting = launch(11);
  try {
    await Promise.race([entered.promise, starting.then(() => { throw Error('Launch did not start'); })]);
    assert.deepEqual(await request(other, { body: changed }), [200, {
      trackerDefault: chosen, override: changed, effective: { ...chosen, reasoningEffort: 'medium' },
    }]);
  } finally {
    release.resolve();
  }
  const [status, run] = await starting;
  assert.equal(status, 202);
  assert.equal(app.requests.find(({ method }) => method === 'thread/start').params.model, modelOnly.model);
  assert.equal(app.turns[0].params.model, modelOnly.model);
  assert.equal(app.turns[0].params.effort, 'high');
  app.finish(0);
  await waitForRun(async () => (await request('/codex-runs/' + run.id))[1], 'completed');
  const [nextStatus, nextRun] = await launch(11);
  assert.equal(nextStatus, 202);
  assert.equal(app.turns[1].params.model, chosen.model);
  assert.equal(app.turns[1].params.effort, 'medium');
  assert.deepEqual(await request(shared, { body: inherited }), [200, {
    trackerDefault: chosen, override: inherited, effective: chosen,
  }]);
  app.finish(1);
  await waitForRun(async () => (await request('/codex-runs/' + nextRun.id))[1], 'completed');
  assert.equal((await launch(11))[0], 202);
  assert.equal(app.turns[2].params.model, chosen.model);
  assert.equal(app.turns[2].params.effort, 'high');
  await save(inherited);
  assert.deepEqual(await request(other), [200, {
    trackerDefault: inherited, override: inherited, effective: inherited,
  }]);
});

test('GitHub operator authorization is optional and read-only by default', async (t) => {
  const { authConfig } = require('./github-auth.cjs');
  assert.equal(authConfig({}), null);
  assert.throws(() => authConfig({ TRACKER_GITHUB_AUTH_CLIENT_ID: 'only-one-setting' }), /Configure all/);
  const options = {
    TRACKER_GITHUB_AUTH_CLIENT_ID: 'fixture-app',
    TRACKER_GITHUB_AUTH_CLIENT_SECRET: 'fixture-secret',
    TRACKER_GITHUB_AUTH_ORIGIN: 'https://tracker.example',
    TRACKER_GITHUB_AUTH_OPERATORS: '{"example/demo":[42]}',
  };
  assert.throws(() => authConfig({ ...options, TRACKER_GITHUB_AUTH_ORIGIN: 'http://tracker.example' }), /HTTPS/);
  assert.throws(() => authConfig({ ...options, TRACKER_GITHUB_AUTH_OPERATORS: '{"example/demo":["login"]}' }), /account IDs/);
  const origin = await start(t);
  assert.equal((await fetch(origin + '/')).status, 200);
  assert.equal((await fetch(origin + '/pull-request-merges', { method: 'POST' })).status, 404);
  assert.deepEqual(
    await fetch(origin + '/github-auth/status').then((response) => response.json()),
    { available: false, login: null, authorized: false },
  );
  for (const endpoint of ['start', 'sign-out']) {
    assert.equal((await fetch(origin + '/github-auth/' + endpoint, { method: 'POST' })).status, 404);
  }
});

test('GitHub App user OAuth binds merge authorization to the browser, approved account, and live repository access', async (t) => {
  const http = require('node:http');
  const { authConfig, createGitHubAuth } = require('./github-auth.cjs');
  const origin = 'https://tracker.example';
  const config = authConfig({
    TRACKER_GITHUB_AUTH_CLIENT_ID: 'fixture-app',
    TRACKER_GITHUB_AUTH_CLIENT_SECRET: 'fixture-secret',
    TRACKER_GITHUB_AUTH_ORIGIN: origin,
    TRACKER_GITHUB_AUTH_OPERATORS: '{"example/demo":[42],"example/other":[51],"fork/demo":[42]}',
  });
  const appUserToken = 'ghu_example_fixture';
  const otherUserToken = 'ghu_other_fixture';
  let clock = 1000000000;
  let contents = 'write';
  let push = true;
  let revoked = false;
  let forkUnavailable = true;
  let exchange;
  let pausedExchange;
  let requests = 0;
  const sessionDir = await fs.mkdtemp(join(tmpdir(), 'tracker-sessions-'));
  t.after(() => fs.rm(sessionDir, { recursive: true, force: true }));
  let rotations = 0;
  const options = {
    sessionDir, now: () => clock,
    fetch: async (url, request) => {
      assert.equal(request.redirect, 'error');
      const path = new URL(url).pathname;
      requests++;
      if (path === '/login/oauth/access_token') {
        assert.equal(url, 'https://github.com/login/oauth/access_token');
        assert.equal(request.method, 'POST');
        exchange = Object.fromEntries(request.body);
        if (exchange.grant_type === 'refresh_token') {
          assert.equal(exchange.refresh_token, 'ghr_fixture_' + rotations);
          rotations++;
          return Response.json({
            access_token: appUserToken, expires_in: 28800, token_type: 'bearer',
            refresh_token: 'ghr_fixture_' + rotations, refresh_token_expires_in: 15897600,
          });
        }
        if (pausedExchange) {
          const { entered, resume } = pausedExchange;
          pausedExchange = null;
          entered.resolve();
          await resume.promise;
        }
        return Response.json({
          access_token: exchange.code === 'other-code' ? otherUserToken : appUserToken,
          expires_in: 120,
          refresh_token: exchange.code === 'renew' ? 'ghr_fixture_0' : undefined,
          refresh_token_expires_in: 15897600,
          token_type: 'bearer',
        });
      }
      assert.equal(new URL(url).origin, 'https://api.github.com');
      assert.match(request.headers.Authorization, /^Bearer ghu_(example|other)_fixture$/);
      if (revoked) return Response.json({}, { status: 401 });
      if (path === '/user') {
        const approved = request.headers.Authorization === 'Bearer ' + appUserToken;
        return Response.json({ id: approved ? 42 : 51, login: approved ? 'approved-user' : 'other-user' });
      }
      if (path === '/user/installations') {
        return Response.json({ installations: [{
          id: 90,
          account: { login: 'example' },
          permissions: { contents },
          suspended_at: null,
        }, {
          id: 91, account: { login: 'fork' }, permissions: { contents }, suspended_at: null,
        }] });
      }
      if (path === '/user/installations/91/repositories') {
        if (forkUnavailable) return Response.json({}, { status: 503 });
        return Response.json({ repositories: [{ full_name: 'fork/demo', permissions: { push }, archived: false }] });
      }
      assert.equal(path, '/user/installations/90/repositories');
      return Response.json({ repositories: [
        { full_name: 'example/demo', permissions: { push }, archived: false },
        { full_name: 'example/unlisted', permissions: { push: true }, archived: false },
      ] });
    },
  };
  const auth = createGitHubAuth(config, options);
  const { repository } = mergeFixture();
  let writes = 0;
  let pendingVerification;
  const local = await start(t, {
    githubAuth: auth,
    host: 'tracker.example',
    mergePullRequests: true,
    githubMergeFetch: async (url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer ' + appUserToken);
      if (url === 'https://api.github.com/graphql') {
        if (pendingVerification) {
          pendingVerification.entered.resolve();
          await pendingVerification.release.promise;
        }
        return Response.json({ data: { repository } });
      }
      assert.equal(url, mergeApi);
      assert.equal(options.method, 'PUT');
      assert.deepEqual(JSON.parse(options.body), { sha: mergeHead, merge_method: 'merge' });
      writes++;
      return Response.json({ merged: true, sha: mergeCommit });
    },
  });
  const request = (path, options = {}) => new Promise((resolve, reject) => {
    // Drive the service as a reverse proxy preserving the external HTTPS Host.
    const client = http.request(local + (path.startsWith('/') ? path : '/github-auth/' + path), {
      ...options,
      headers: { Host: 'tracker.example', ...options.headers },
    }, async (response) => {
      try {
        const headers = new Headers();
        for (let i = 0; i < response.rawHeaders.length; i += 2)
          headers.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
        const body = await Array.fromAsync(response);
        resolve(new Response(Buffer.concat(body), { status: response.statusCode, headers }));
      } catch (error) {
        reject(error);
      }
    });
    client.on('error', reject).end(options.body);
  });
  const browserHeaders = { Origin: origin, 'Sec-Fetch-Site': 'same-origin' };
  const startLogin = (headers = browserHeaders) => request('start', { method: 'POST', headers });
  const callback = (state, cookie, code = 'owner-code') => request(
    'callback?' + new URLSearchParams({ state, code }),
    { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' } },
  );
  const getCookie = (response, name) => response.headers.getSetCookie()
    .find((value) => value.startsWith(name + '='))?.split(';')[0];
  const getStatus = (cookie = '', number = 285) => request('status' + query(number), {
    headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' },
  });
  const sessionName = '__Host-tracker-github-session';
  const flowName = '__Host-tracker-github-flow';
  const begin = async (cookie = '') => {
    const start = await startLogin({ ...browserHeaders, Cookie: cookie });
    assert.equal(start.status, 200);
    const rawCookie = start.headers.getSetCookie()[0];
    assert.match(rawCookie, /Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=300/);
    const flow = getCookie(start, flowName);
    assert.ok(flow);
    const authorize = new URL((await start.json()).authorize);
    assert.equal(authorize.origin + authorize.pathname, 'https://github.com/login/oauth/authorize');
    assert.equal(authorize.searchParams.get('redirect_uri'), origin + '/github-auth/callback');
    assert.equal(authorize.searchParams.get('scope'), 'offline_access');
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    assert.notEqual(authorize.searchParams.get('state'), flow.split('=')[1]);
    return { flow, state: authorize.searchParams.get('state'), proof: authorize.searchParams.get('code_challenge') };
  };
  const login = async (code = 'owner-code') => {
    const { flow, state, proof } = await begin();
    const result = await callback(state, flow, code);
    assert.equal(result.status, 303);
    assert.equal(result.headers.get('Referrer-Policy'), 'no-referrer');
    assert.equal(result.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(exchange, {
      client_id: 'fixture-app',
      client_secret: 'fixture-secret',
      code,
      redirect_uri: origin + '/github-auth/callback',
      code_verifier: exchange.code_verifier,
    });
    assert.equal(createHash('sha256').update(exchange.code_verifier).digest('base64url'), proof);
    assert.notEqual(exchange.code_verifier, state);
    assert.equal(result.headers.get('location').includes('github-auth=failed'), code === 'other-code');
    assert.doesNotMatch(result.headers.getSetCookie().join(' '), /ghu_|ghr_|fixture-secret/);
    if (code === 'renew') assert.match(result.headers.getSetCookie()[0], /Max-Age=172800/);
    const replayed = await callback(state, flow, code);
    assert.equal(getCookie(replayed, sessionName), undefined);
    return getCookie(result, sessionName);
  };

  assert.equal((await startLogin({ Origin: 'https://other.example' })).status, 403);
  assert.equal((await startLogin({ ...browserHeaders, 'Sec-Fetch-Site': 'same-site' })).status, 403);
  assert.equal((await request('start', { method: 'POST', headers: { Origin: origin, Host: 'localhost:1234' } })).status, 403);
  assert.equal((await request('start')).status, 405);
  assert.equal((await (await getStatus()).json()).authorized, false);
  assert.equal(requests, 0);

  const wrong = await begin();
  const otherBrowser = await begin();
  assert.equal(getCookie(await callback(wrong.state, otherBrowser.flow), sessionName), undefined);
  assert.equal(getCookie(await callback(wrong.state, ''), sessionName), undefined);
  assert.equal(requests, 0);
  clock += 301000;
  assert.equal(getCookie(await callback(wrong.state, wrong.flow), sessionName), undefined);
  assert.equal(requests, 0);

  assert.equal(await login('other-code'), undefined);
  const session = await login();
  assert.ok(session);
  assert.deepEqual(await (await getStatus(session)).json(), {
    available: true, login: 'approved-user', authorized: true, unavailable: false, expiresIn: 120,
  });
  assert.equal((await (await getStatus(session, 282)).json()).authorized, false);
  const mergeRequest = { method: 'POST', headers: {
    host: 'tracker.example', origin, cookie: session, 'sec-fetch-site': 'same-origin',
  } };
  assert.deepEqual(await auth.authorizeMerge(mergeRequest, 'Example/Demo'), {
    userId: 42, login: 'approved-user', token: appUserToken,
  });
  const mergeFrom = (cookie) => request('/pull-request-merges', {
    method: 'POST',
    headers: { ...browserHeaders, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(mergeDestination),
  });
  assert.equal((await mergeFrom('')).status, 403);
  assert.equal(writes, 0);
  const merged = await mergeFrom(session);
  assert.equal(merged.status, 200);
  assert.deepEqual(await merged.json(), {
    status: 'merged', pullRequest: mergeDestination.pullRequest, head: mergeHead, mergeCommit,
  });
  assert.equal(writes, 1);

  // A configured fork can temporarily fail permission lookup after a confirmed merge.
  const { createPullRequestMerger, parseMergeRequest } = require('./pull-request-merge.cjs');
  const fork = { id: 'fork-id', nameWithOwner: 'fork/demo', defaultBranchRef: { name: 'main' } };
  const fixture = mergeFixture();
  Object.assign(fixture.candidate, { headRefName: 'task', headRepository: fork });
  const attempts = [];
  const merger = createPullRequestMerger(auth, async (url, options) => {
    if (url === mergeApi) {
      attempts.push('merge');
      return Response.json({ merged: true, sha: mergeCommit });
    }
    if (url.endsWith('/repos/fork/demo/branches/task'))
      return Response.json({ name: 'task', protected: false, commit: { sha: mergeHead } });
    const { query, variables } = JSON.parse(options.body);
    if (query.includes('updateRefs')) {
      attempts.push(variables.input);
      return Response.json({ data: { updateRefs: {} } });
    }
    return Response.json({ data: {
      repository: fixture.repository, node: { ...fork, ref: { target: { oid: mergeHead } } },
    } });
  });
  const [, partial] = await merger.merge(mergeRequest, parseMergeRequest({ ...mergeDestination, cleanup: true }));
  assert.match(partial.cleanup.branch, /Could not verify/);
  assert.deepEqual(attempts, ['merge']);
  forkUnavailable = false;
  const [, retry] = await merger.retry(mergeRequest, { cleanupId: partial.cleanupId });
  assert.equal(retry.cleanup.branch, 'Deleted.');
  assert.deepEqual(attempts, ['merge', {
    repositoryId: fork.id,
    refUpdates: [{ name: 'refs/heads/task', beforeOid: mergeHead, afterOid: '0'.repeat(40) }],
  }]);

  const approved = await auth.authorizeMerge(mergeRequest, 'example/demo');
  assert.equal(await auth.forkAccess(mergeRequest, 'example/unlisted', approved), 'denied');
  assert.equal(await auth.authorizeMerge(mergeRequest, 'example/unlisted'), null);
  assert.equal(await auth.authorizeMerge({ ...mergeRequest, method: 'GET' }, 'example/demo'), null);
  assert.equal(await auth.authorizeMerge({ ...mergeRequest, headers: {
    ...mergeRequest.headers, origin: 'https://other.example',
  } }, 'example/demo'), null);
  push = false;
  assert.equal(await auth.authorizeMerge(mergeRequest, 'example/demo'), null);
  push = true;
  contents = 'read';
  assert.equal(await auth.authorizeMerge(mergeRequest, 'example/demo'), null);
  contents = 'write';
  assert.equal((await request('sign-out', { method: 'POST', headers: { Cookie: session } })).status, 403);
  assert.equal((await (await getStatus(session)).json()).authorized, true);
  pendingVerification = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const pendingMerge = mergeFrom(session);
  try {
    await Promise.race([
      pendingVerification.entered.promise,
      pendingMerge.then(() => { throw Error('Merge returned before verification'); }),
    ]);
    const logout = await request('sign-out', { method: 'POST', headers: { ...browserHeaders, Cookie: session } });
    assert.equal(logout.status, 200);
    assert.equal(getCookie(logout, sessionName), sessionName + '=');
  } finally {
    pendingVerification.release.resolve();
  }
  assert.equal((await pendingMerge).status, 403);
  assert.equal(writes, 1);
  assert.equal(await auth.authorizeMerge(mergeRequest, 'example/demo'), null);
  assert.equal(await createGitHubAuth(config, options).authorizeMerge(mergeRequest, 'example/demo'), null);

  assert.equal(await auth.forkAccess(mergeRequest, 'fork/demo', approved), 'unavailable');
  const expired = await login();
  clock += 121000;
  assert.equal((await (await getStatus(expired)).json()).login, null);
  const live = await login();
  revoked = true;
  const rejected = await getStatus(live);
  assert.deepEqual(await rejected.json(), { available: true, login: null, authorized: false, unavailable: false });
  assert.equal(getCookie(rejected, sessionName), sessionName + '=');
  revoked = false;
  assert.equal((await (await getStatus(live)).json()).login, null);

  async function withCallbackInFlight(whilePending) {
    const flow = await begin();
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    pausedExchange = { entered, resume };
    const pending = callback(flow.state, flow.flow);
    try {
      await Promise.race([entered.promise, pending.then(() => {
        throw Error('Callback returned before beginning the exchange');
      })]);
      await whilePending(flow);
    } finally {
      resume.resolve();
      await pending;
    }
    return pending;
  }

  const claimed = await withCallbackInFlight(async ({ flow, state }) => {
    const replayed = await callback(state, flow);
    assert.deepEqual(replayed.headers.getSetCookie(), []);
    assert.match(replayed.headers.get('location'), /github-auth=failed/);
  });
  assert.ok(getCookie(claimed, sessionName));

  const canceled = await withCallbackInFlight(async ({ flow }) => {
    const logout = await request('sign-out', { method: 'POST', headers: { ...browserHeaders, Cookie: flow } });
    assert.equal(logout.status, 200);
    assert.equal(getCookie(logout, flowName), flowName + '=');
  });
  assert.deepEqual(canceled.headers.getSetCookie(), []);
  assert.equal((await (await getStatus()).json()).authorized, false);

  let replacement;
  const superseded = await withCallbackInFlight(async ({ flow }) => {
    replacement = await begin(flow);
  });
  assert.deepEqual(superseded.headers.getSetCookie(), []);
  const latest = await callback(replacement.state, replacement.flow);
  assert.ok(getCookie(latest, sessionName));

  const outOfTime = await withCallbackInFlight(() => { clock += 301000; });
  assert.deepEqual(outOfTime.headers.getSetCookie(), []);

  const renewable = await login('renew');
  const file = join(sessionDir, 'github-sessions.enc');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.doesNotMatch(await fs.readFile(file, 'utf8'), /ghu_|ghr_|approved-user/);
  const renewedRequest = { method: 'POST', headers: { ...mergeRequest.headers, cookie: renewable } };
  const afterRestart = () => createGitHubAuth(config, options);
  clock += 25 * 3600000;
  const restarted = afterRestart();
  const checks = await Promise.all([1, 2].map(() => restarted.authorizeMerge(renewedRequest, 'example/demo')));
  assert.ok(checks.every((result) => result?.userId === 42));
  assert.equal(rotations, 1);
  clock += 9 * 3600000;
  assert.ok(await afterRestart().authorizeMerge(renewedRequest, 'example/demo'));
  assert.equal(rotations, 2);
  clock += 14 * 3600000;
  assert.equal(await afterRestart().authorizeMerge(renewedRequest, 'example/demo'), null);
});

const mergeHead = 'a'.repeat(40);
const mergeCommit = 'c'.repeat(40);
const mergeDestination = {
  roadmap: 'https://github.com/example/demo/issues/285',
  issue: 'https://github.com/example/demo/issues/10',
  pullRequest: 'https://github.com/example/demo/pull/50',
  head: mergeHead,
};
const mergeApi = 'https://api.github.com/repos/example/demo/pulls/50/merge';
const mergeRepository = { nameWithOwner: 'example/demo', visibility: 'PUBLIC' };

function mergeFixture() {
  const candidate = {
    number: 50, title: 'Example change', state: 'OPEN', isDraft: false, headRefOid: mergeHead, baseRefName: 'main',
    baseRepository: mergeRepository, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    reviewDecision: null, mergeCommit: null,
    statusCheckRollup: { state: 'SUCCESS', commit: { oid: mergeHead }, contexts: { totalCount: 2 } },
    closingIssuesReferences: page([{
      number: 10,
      repository: mergeRepository,
      parent: { number: 285, repository: mergeRepository },
    }]),
  };
  const repository = {
    ...mergeRepository, defaultBranchRef: { name: 'main' }, mergeCommitAllowed: true,
    squashMergeAllowed: true, rebaseMergeAllowed: true, pullRequest: candidate,
  };
  return { candidate, repository };
}

test('cleanup requires a confirmed dashboard merge and retries only failed actions under live authorization', async (t) => {
  const { candidate, repository } = mergeFixture();
  candidate.headRefName = 'feature/task';
  candidate.headRepository = { ...mergeRepository, id: 'repo-id', defaultBranchRef: { name: 'main' } };
  let userId = 1;
  let outcome = false;
  let current = true;
  let merges = 0;
  let inspections = 0;
  let deletions = 0;
  const origin = await start(t, {
    mergePullRequests: true,
    githubAuth: {
      authorizeMerge: async () => userId && { userId, token: 'session-fixture' },
      isCurrentMergeSession: () => current,
    },
    githubMergeFetch: async (url, options) => {
      if (url === mergeApi) {
        merges++;
        if (outcome === 'expire') current = false;
        return Response.json({ merged: !!outcome, sha: mergeCommit });
      }
      if (url.endsWith('/branches/feature%2Ftask'))
        return Response.json({ name: 'feature/task', protected: false, commit: { sha: mergeHead } });
      const { query, variables } = JSON.parse(options.body);
      if (query.includes('closingIssuesReferences')) return Response.json({ data: { repository } });
      assert.equal(options.headers.Authorization, 'Bearer session-fixture');
      if (query.includes('updateRefs')) {
        assert.deepEqual(variables.input, {
          repositoryId: 'repo-id',
          refUpdates: [{ name: 'refs/heads/feature/task', beforeOid: mergeHead, afterOid: '0'.repeat(40) }],
        });
        if (++deletions === 1) return Response.json({ errors: [{ message: 'provider detail' }] });
        return Response.json({ data: { updateRefs: { clientMutationId: null } } });
      }
      inspections++;
      assert.deepEqual(variables, { repository: 'repo-id', ref: 'refs/heads/feature/task' });
      return Response.json({ data: { node: { ...candidate.headRepository, ref: { target: { oid: mergeHead } } } } });
    },
  });
  const submit = async (body, path = '', source = origin) => {
    const response = await fetch(origin + '/pull-request-merges' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: source }, body: JSON.stringify(body),
    });
    return [response.status, await response.json()];
  };
  const selected = { ...mergeDestination, cleanup: true };
  assert.equal((await submit({ ...selected, cleanup: 1 }))[0], 400);
  assert.equal((await submit(selected, '/preview'))[0], 200);
  assert.equal((await submit(selected))[1].code, 'merge_outcome_unknown');
  candidate.state = 'MERGED';
  candidate.mergeCommit = { oid: mergeCommit };
  assert.equal((await submit(selected))[1].status, 'already_merged');
  candidate.state = 'OPEN';
  outcome = true;
  assert.equal((await submit({ ...selected, cleanup: false }))[1].status, 'merged');
  assert.equal(inspections, 0);
  outcome = 'expire';
  const [, expired] = await submit(selected);
  assert.equal(expired.status, 'merged');
  assert.match(expired.cleanup.branch, /Sign in/);
  assert.equal(inspections, 0);
  current = outcome = true;
  const [, result] = await submit(selected);
  assert.equal(result.status, 'merged');
  assert.equal(result.cleanup.branch, 'Could not confirm branch deletion.');
  assert.match(result.cleanup.worktree, /Skipped/);
  assert.match(result.cleanup.chat, /Skipped/);
  assert.doesNotMatch(JSON.stringify(result), /session-fixture|provider detail/);
  const retry = { cleanupId: result.cleanupId };
  assert.equal((await submit(retry, '/cleanup', 'https://other.example'))[0], 403);
  assert.equal((await submit({ ...retry, head: mergeHead }, '/cleanup'))[0], 404);
  for (userId of [0, 2]) assert.equal((await submit(retry, '/cleanup'))[0], 403);
  userId = 1;
  const [, clean] = await submit(retry, '/cleanup');
  assert.equal(clean.cleanup.branch, 'Deleted.');
  assert.equal(clean.cleanupId, undefined);
  assert.equal((await submit(retry, '/cleanup'))[0], 404);
  assert.deepEqual([merges, inspections, deletions], [4, 2, 2]);
});

test('cleanup skips unsafe refs while retrying independent local actions without deleting twice', async () => {
  const { createPullRequestMerger, parseMergeRequest } = require('./pull-request-merge.cjs');
  const targets = parseMergeRequest({ ...mergeDestination, cleanup: true });
  const { candidate, repository } = mergeFixture();
  candidate.headRefName = 'task';
  const source = { ...mergeRepository, id: 'repo-id', defaultBranchRef: { name: 'main' } };
  candidate.headRepository = source;
  const node = { ...source, ref: { target: { oid: mergeHead } } };
  const branch = { name: 'task', protected: false, commit: { sha: mergeHead } };
  let deletions = 0;
  const merger = createPullRequestMerger({
    forkAccess: async () => 'denied',
    authorizeMerge: async (_, repo) => repo === 'example/demo' && { userId: 1, token: 'session-fixture' },
    isCurrentMergeSession: () => true,
  }, async (url, options) => {
    if (url === mergeApi) return Response.json({ merged: true, sha: mergeCommit });
    if (url.endsWith('/branches/task')) return Response.json(branch);
    const { query } = JSON.parse(options.body);
    if (query.includes('updateRefs')) {
      deletions++;
      return Response.json({ data: { updateRefs: {} } });
    }
    return Response.json({ data: { node, repository } });
  });
  const clean = async () => (await merger.merge({}, targets))[1].cleanup.branch;
  candidate.headRepository = { ...source, nameWithOwner: 'another/fork' };
  assert.match(await clean(), /fork/);
  candidate.headRepository = source;
  node.defaultBranchRef = { name: 'task' };
  assert.match(await clean(), /default/);
  node.defaultBranchRef = source.defaultBranchRef;
  node.ref = null;
  assert.equal(await clean(), 'Already deleted.');
  node.ref = { target: { oid: mergeCommit } };
  assert.match(await clean(), /changed/);
  node.ref.target.oid = mergeHead;
  branch.protected = true;
  assert.match(await clean(), /protected/);
  branch.protected = false;
  branch.commit.sha = mergeCommit;
  assert.match(await clean(), /changed/);
  assert.equal(deletions, 0);
  branch.commit.sha = mergeHead;
  const calls = [];
  const launcher = {
    async cleanup(target, previous) {
      calls.push([target.branch, target.head, target.issue.url, previous.chat?.message]);
      return {
        worktree: calls.length === 1 ? { message: 'Dirty.', retryable: true } : { message: 'Removed.', retryable: false },
        chat: { message: 'Archived.', retryable: false },
      };
    },
  };
  const [, result] = await merger.merge({}, targets, undefined, false, launcher);
  assert.deepEqual(result.cleanup, { branch: 'Deleted.', worktree: 'Dirty.', chat: 'Archived.' });
  const [, retry] = await merger.retry({}, { cleanupId: result.cleanupId }, launcher);
  assert.deepEqual(retry.cleanup, { branch: 'Deleted.', worktree: 'Removed.', chat: 'Archived.' });
  assert.deepEqual(calls, [
    ['task', mergeHead, mergeDestination.issue, undefined],
    ['task', mergeHead, mergeDestination.issue, 'Archived.'],
  ]);
  assert.equal(deletions, 1);
});

test('server merge authorizes the exact registered roadmap issue and linked green pull request', async (t) => {
  const { candidate, repository } = mergeFixture();
  const authorization = { userId: 42, login: 'approved-user', token: 'ghu_merge_fixture' };
  const headers = { 'Content-Type': 'application/json', Cookie: 'fixture-auth=ok' };
  let current = true;
  const cacheDir = await fs.mkdtemp(join(tmpdir(), 'tracker-merge-settings-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  repository.mergeCommitAllowed = false;
  let duringCheck;
  let verifyError = false;
  let outcome = 200;
  let pause;
  const queries = [];
  const mutations = [];
  const origin = await start(t, {
    cacheDir, mergePullRequests: true,
    githubAuth: {
      authorizeMerge: async (req, target) => {
        assert.equal(target, 'example/demo');
        assert.equal(req.method, 'POST');
        return req.headers.cookie === headers.Cookie ? authorization : null;
      },
      isCurrentMergeSession: (_req, session) => session === authorization && current,
    },
    githubMergeFetch: async (url, options) => {
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer ' + authorization.token);
      assert.equal(options.headers['X-GitHub-Api-Version'], '2026-03-10');
      if (url === 'https://api.github.com/graphql') {
        const query = JSON.parse(options.body);
        assert.match(query.query, /closingIssuesReferences/);
        assert.deepEqual(query.variables, { owner: 'example', name: 'demo', number: 50, after: null });
        assert.equal(options.method, 'POST');
        queries.push(query);
        if (duringCheck) await duringCheck();
        if (verifyError) throw Error('private provider details');
        return Response.json({ data: { repository } });
      }
      assert.equal(options.method, 'PUT');
      assert.equal(url, mergeApi);
      const body = JSON.parse(options.body);
      mutations.push(body);
      if (body.merge_method !== 'squash')
        return Response.json({ message: 'private provider details' }, { status: 405 });
      if (pause) {
        pause.entered.resolve();
        await pause.release.promise;
      }
      if (outcome !== 200) return Response.json({ message: 'private provider details' }, { status: outcome });
      candidate.state = 'MERGED';
      candidate.mergeCommit = { oid: mergeCommit };
      return Response.json({ merged: true, sha: mergeCommit, message: 'private provider details' });
    },
  });
  const endpoint = origin + '/pull-request-merges';
  const submit = async (body = mergeDestination, overrides = {}, path = endpoint) => {
    const response = await fetch(path, {
      method: 'POST',
      headers: { ...headers, Origin: origin, ...overrides },
      body: JSON.stringify(body),
    });
    const value = await response.text();
    assert.doesNotMatch(value, /ghu_|private provider details/);
    return [response.status, JSON.parse(value)];
  };
  const rejects = async (code, body, overrides) => {
    const result = await submit(body, overrides);
    assert.equal(result[1].code, code);
    assert.ok(result[0] >= 400);
  };

  assert.equal((await fetch(endpoint)).status, 405);
  await rejects('unauthorized', mergeDestination, { Origin: 'https://foreign.example' });
  await rejects('unauthorized', mergeDestination, { 'Sec-Fetch-Site': 'same-site' });
  await rejects('unauthorized', mergeDestination, { Cookie: '' });
  await rejects('invalid_request', { ...mergeDestination, bypass: true });
  await rejects('invalid_request', { ...mergeDestination, pullRequest: 'https://other.example/example/demo/pull/50' });
  await rejects('not_linked', { ...mergeDestination, roadmap: 'https://github.com/example/demo/issues/555' });
  assert.equal(queries.length, 0);
  await rejects('not_linked', { ...mergeDestination, issue: 'https://github.com/example/demo/issues/11' });
  await rejects('not_linked', { ...mergeDestination, roadmap: 'https://github.com/example/demo/issues/123' });
  await rejects('stale_head', { ...mergeDestination, head: 'b'.repeat(40) });

  const checkCases = [
    ['unsupported_base', { baseRefName: 'release' }],
    ['not_ready', { isDraft: true }],
    ['not_ready', { state: 'CLOSED' }],
    ['checks_not_green', { statusCheckRollup: null }],
    ['checks_not_green', { statusCheckRollup: { ...candidate.statusCheckRollup, state: 'PENDING' } }],
    ['checks_not_green', { statusCheckRollup: { ...candidate.statusCheckRollup, state: 'FAILURE' } }],
    ['checks_not_green', { statusCheckRollup: { ...candidate.statusCheckRollup, commit: { oid: 'b'.repeat(40) } } }],
    ['checks_not_green', { statusCheckRollup: { ...candidate.statusCheckRollup, contexts: { totalCount: 0 } } }],
    ['merge_blocked', { mergeable: 'CONFLICTING' }],
    ['merge_blocked', { mergeStateStatus: 'BEHIND' }],
    ['merge_blocked', { reviewDecision: 'REVIEW_REQUIRED' }],
    ['merge_blocked', { reviewDecision: 'CHANGES_REQUESTED' }],
  ];
  for (const [code, change] of checkCases) {
    const original = { ...candidate };
    Object.assign(candidate, change);
    await rejects(code);
    Object.assign(candidate, original);
  }
  current = false;
  await rejects('unauthorized');
  current = true;
  verifyError = true;
  await rejects('github_unavailable');
  verifyError = false;
  assert.equal(mutations.length, 0);

  const preview = endpoint + '/preview';
  assert.deepEqual(await submit({ ...mergeDestination, base: 'main' }, {}, preview), [
    200, { pullRequest: mergeDestination.pullRequest, title: 'Example change', head: mergeHead, base: 'main', methods: ['squash', 'rebase'] },
  ]);
  assert.equal((await submit(mergeDestination, { Cookie: '' }, preview))[1].code, 'unauthorized');
  assert.equal((await submit({ ...mergeDestination, base: 'release' }, {}, preview))[1].code, 'stale_base');
  await rejects('stale_base', { ...mergeDestination, base: 'release' });
  assert.equal(mutations.length, 0);

  await rejects('invalid_request', { ...mergeDestination, mergeMethod: 'octopus' });
  await rejects('merge_method_blocked', { ...mergeDestination, mergeMethod: 'merge' });
  assert.match((await submit())[1].error, /Merge commit.*Settings → Pull requests/);
  assert.equal(mutations.length, 0);

  // Both methods are enabled in the repository, but the branch accepts squash only.
  repository.mergeCommitAllowed = true;
  await rejects('merge_blocked');
  assert.deepEqual(mutations, [{ sha: mergeHead, merge_method: 'merge' }]);
  outcome = 409;
  const squash = { ...mergeDestination, mergeMethod: 'squash' };
  await rejects('merge_method_blocked', squash);
  const setMethod = async (value) => {
    const [status] = await submit({ name: 'mergeMethod', scope: 'tracker', value }, {}, origin + '/settings' + query(285));
    assert.equal(status, 200);
  };
  await setMethod('squash');
  duringCheck = () => setMethod('rebase');
  assert.match((await submit(squash))[1].error, /changed.*Settings → Pull requests/);
  duringCheck = null;
  assert.equal(mutations.length, 1);
  await setMethod('squash');
  await rejects('stale_head');
  outcome = 502;
  await rejects('merge_outcome_unknown', squash);
  outcome = 401;
  const [rejectedStatus, rejected] = await submit(squash);
  assert.equal(rejectedStatus, 401);
  assert.equal(rejected.code, 'github_session_rejected');
  assert.match(rejected.error, /sign in again/);
  outcome = 403;
  const [forbiddenStatus, forbidden] = await submit(squash);
  assert.equal(forbiddenStatus, 403);
  assert.equal(forbidden.code, 'github_merge_forbidden');
  assert.match(forbidden.error, /repository permissions and the target branch rules/);
  assert.doesNotMatch(forbidden.error, /sign in/i);
  outcome = 200;

  pause = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const running = submit(squash);
  try {
    await Promise.race([
      pause.entered.promise,
      running.then(() => { throw Error('Merge returned before calling GitHub'); }),
    ]);
    await rejects('merge_in_progress');
    assert.equal(mutations.length, 6);
  } finally {
    pause.release.resolve();
  }
  const success = { pullRequest: mergeDestination.pullRequest, head: mergeHead, mergeCommit };
  assert.deepEqual(await running, [200, { status: 'merged', ...success }]);
  assert.deepEqual(await submit(), [200, { status: 'already_merged', ...success }]);
  assert.deepEqual(mutations, [
    { sha: mergeHead, merge_method: 'merge' },
    ...Array.from({ length: 5 }, () => ({ sha: mergeHead, merge_method: 'squash' })),
  ]);
});

test('attention follows transitive approvals, external prerequisites and closed or unscheduled work', async () => {
  const { counts, attention } = await import('./attention.mjs');
  const { schedule } = await import('./waves.mjs');
  const external = [issue(9)];
  const issues = [
    issue(1, [9], { status: 'done', closed: true, reviewRequired: true }),
    issue(2, [1], { reviewRequired: true }),
    issue(3, [2]),
    issue(4, [5], { reviewRequired: true }),
    issue(5, [4]),
    issue(6, [], { cancelled: true, reviewRequired: true }),
  ];
  const board = { issues, external };
  assert.deepEqual(counts(board), { ready: 0, active: 0, needs: 0 });
  const held = attention(schedule(issues, external).byId.get('2'));
  assert.equal(held.label, 'Blocked');
  assert.deepEqual(held.reasons, ['Human review']);
  external[0].status = 'done';
  assert.equal(counts(board).needs, 1);
  issues[1].reviewRequired = false;
  assert.deepEqual(counts(board), { ready: 1, active: 0, needs: 0 });

  const completedCycle = [
    issue(7, [8], { status: 'done', closed: true }),
    issue(8, [7], { status: 'done', closed: true }),
    issue(10, [7]),
  ];
  const downstream = schedule(completedCycle, []).byId.get('10');
  assert.deepEqual(downstream.waiting, []);
  assert.equal(attention(downstream).ready, false);
});

test('attention counts each issue once and separates authorized run outcomes from GitHub evidence', async () => {
  const { attention, counts, reviewPull } = await import('./attention.mjs');
  const pr = { path: '/example/demo/pull/7', head: 'abc', stage: 'In review', ci: 'PENDING' };
  const card = issue(1, [], { waiting: [], status: 'pr', open: [pr] });
  const finished = { status: 'completed', pullPath: pr.path, head: pr.head };
  assert.equal(attention(card, finished).label, 'Checking');
  pr.ci = 'FAILURE';
  assert.equal(attention(card, finished).needs, true);
  assert.equal(attention(card, { ...finished, head: 'old' }).needs, false);
  assert.equal(attention(card, { ...finished, stale: true }).needs, false);
  assert.equal(attention(card, { status: 'running' }).needs, false);
  pr.ci = 'UNKNOWN';
  assert.equal(attention(card).label, 'Checks unknown');
  pr.ci = 'SUCCESS';
  pr.stage = 'Draft';
  assert.equal(attention(card).label, 'Draft');
  card.open.push({ ...pr, stage: 'In review', path: '/example/demo/pull/8' });
  assert.equal(reviewPull(card), card.open[1]);
  card.reviewRequired = true;
  assert.deepEqual(attention(card, { status: 'failed' }).reasons, ['Human review', 'Run failed', 'Checks passed']);
  assert.deepEqual(counts({ issues: [card], external: [] }), { needs: 1, ready: 0, active: 0 });
  card.closed = true;
  assert.equal(attention(card, { status: 'failed' }).needs, false);
  const task = issue(2, [], { waiting: [], ready: true });
  assert.equal(attention(task, { status: 'awaiting-input' }).needs, true);
  assert.equal(attention(task, { status: 'running' }).label, 'Active');
  assert.equal(attention(task, { status: 'unconfirmed' }).ready, false);
  assert.equal(attention(task, { status: 'completed' }).needs, false);
  assert.equal(attention(task, { status: 'completed', outcome: 'no-pr' }).needs, true);
  assert.equal(attention(task).label, 'Ready');
});

test('reopening a merged issue restores approval holds and downstream blocking until closed', async () => {
  const { attention, counts } = await import('./attention.mjs');
  const { schedule } = await import('./waves.mjs');
  const prerequisite = issue(1, [], { status: 'done' });
  const merged = (closed) => issue(2, [1], {
    closed,
    ...status({ state: closed ? 'CLOSED' : 'OPEN' }, ['human-review-required'], [pull('MERGED')]),
  });
  const board = { issues: [prerequisite, merged(true), issue(3, [2])], external: [] };
  const presentation = () => attention(schedule(board.issues, []).byId.get('2'));
  assert.equal(presentation().label, 'Done');
  assert.deepEqual(counts(board), { needs: 0, ready: 1, active: 0 });
  board.issues[1] = merged(false);
  assert.equal(presentation().label, 'Needs you');
  assert.deepEqual(counts(board), { needs: 1, ready: 0, active: 0 });
  prerequisite.status = 'doing';
  assert.equal(presentation().label, 'Blocked');
  assert.deepEqual(presentation().reasons, ['Human review']);
  assert.deepEqual(counts(board), { needs: 0, ready: 0, active: 1 });
  prerequisite.status = 'done';
  assert.equal(presentation().needs, true);
  board.issues[1] = merged(true);
  assert.equal(presentation().label, 'Done');
  assert.deepEqual(counts(board), { needs: 0, ready: 1, active: 0 });
});

test('Codex observes explicit user input, resumes, and recovers a paused turn without replay', async (t) => {
  const dir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'tracker-input-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const app = await appServerFixture(t, dir);
  const first = makeTestLauncher(t, dir, app, 10);
  const [, run] = await first.start(selected(11), () => true);
  const state = { snapshot: { observed: Date.now() } };
  const detail = () => first.forIssue(run.issue, state);
  await waitForRun(async () => (await detail()).inputSupported === false && { status: 'unsupported' }, 'unsupported');
  assert.equal((await detail()).status, 'running');
  const { thread } = app.turns[0];
  thread.status = { type: 'active', activeFlags: ['waitingOnUserInput'] };
  const paused = await waitForRun(detail, 'awaiting-input');
  assert.equal(paused.inputSupported, true);
  assert.equal((await first.start(selected(11), () => true))[1].id, run.id);
  assert.doesNotMatch(JSON.stringify(paused), /private question/);
  assert.ok(app.requests.filter((r) => r.method === 'thread/read').every((r) => r.params.includeTurns === false));
  const journal = join(dir, 'codex-runs.json');
  await waitForRun(async () => JSON.parse(await fs.readFile(journal, 'utf8'))[0], 'awaiting-input');
  assert.doesNotMatch(await fs.readFile(journal, 'utf8'), /private question/);
  first.close();
  const restarted = makeTestLauncher(t, dir, app, 10);
  const readRun = () => restarted.get(run.id);
  await waitForRun(readRun, 'awaiting-input');
  thread.status.activeFlags = ['waitingOnApproval'];
  await waitForRun(readRun, 'running');
  thread.status.activeFlags = ['waitingOnUserInput'];
  await waitForRun(readRun, 'awaiting-input');
  app.finish(0, 'failed');
  await waitForRun(readRun, 'failed');
  assert.equal(app.turns.length, 1);
});

test('Codex outcomes require fresh closing-link evidence and track the exact PR revision', async () => {
  const { summarizeRun } = require('./codex-outcomes.cjs');
  const { attention } = await import('./attention.mjs');
  const run = {
    id: 'run', issue: roadmapUrl(11), branch: 'codex/issue-11-run', base: 'main',
    startedAt: 1000, updatedAt: 2000, status: 'completed',
  };
  const observed = 92000;
  const summarize = (pulls, at = observed, warning, now = observed) =>
    summarizeRun(run, { observed: at, pulls: new Map([[run.issue, pulls]]) }, warning, now);
  assert.equal(summarize([], observed - 1).outcome, 'reconciling');
  assert.equal(summarize([], observed, 'offline').stale, true);
  assert.equal(summarize([], observed, '', observed + 120000).stale, true);
  assert.equal(summarize(undefined).outcome, 'unknown');
  assert.equal(summarizeRun({ ...run, updatedAt: undefined }, { observed }, '', observed).stale, true);
  assert.equal(summarize([]).outcome, 'no-pr');
  const pr = { ...pull('OPEN'), headRefName: run.branch, baseRefName: run.base, headRepository: repo };
  const old = { ...pr, number: 5, headRefName: 'codex/issue-11-old', commits: null };
  const task = { ...issue(11), waiting: [], open: status(rawIssue(11), [], [old]).open };
  assert.deepEqual(attention(task, summarize([old])).reasons, ['Finished without a PR']);
  assert.equal(summarize([pr], 1999).outcome, 'reconciling');
  assert.equal(summarize([{ ...pr, state: 'CLOSED' }]).outcome, 'closed-pr');
  assert.equal(summarize([pr, { ...pr, number: 6 }]).outcome, 'unknown');
  for (const patch of [{ headRepository: null }, { headRepository: { nameWithOwner: 'fork/demo' } },
    { repository: { nameWithOwner: 'example/other' } }, { baseRefName: 'other' }, { headRefOid: 'new' }])
    assert.equal(summarize([{ ...pr, ...patch }]).outcome, 'unknown');
  for (const headRefOid of [undefined, 'new'])
    assert.equal(status(rawIssue(11), [], [{ ...pr, headRefOid }]).open[0].ci, 'UNKNOWN');

  const pulls = new Map();
  const board = await read(selected(285), async (query) => {
    if (query.includes('subIssues')) return {
      repository: { ...repo, issue: { title: 'Fixture', subIssues: page([{ id: '11' }]) } },
    };
    assert.match(query, /headRefName headRepository/);
    return { nodes: [{ ...rawIssue(11), blockedBy: page([]), labels: page([]),
      closedByPullRequestsReferences: page([old, pr]) }] };
  }, undefined, pulls);
  assert.ok(!JSON.stringify(board).includes(run.branch));
  const linked = summarizeRun(run, { observed, pulls }, '', observed);
  assert.equal(linked.pullPath, '/example/demo/pull/4');
  assert.equal(linked.head, pr.headRefOid);
  const card = board.issues[0];
  const matched = card.open.find((item) => item.number === 4);
  for (const [ci, reasons] of [['PENDING', []], ['FAILURE', ['Checks failed']], ['SUCCESS', ['Checks passed']]]) {
    matched.ci = ci;
    assert.deepEqual(attention(card, linked).reasons, reasons);
  }
  matched.ci = 'FAILURE';
  card.closed = true;
  assert.equal(attention(card, linked).needs, false);
});

test('roadmap plan retries reconcile uncertain creation and partially linked changes', async () => {
  const { publishPlan } = require('./roadmap-publish.cjs');
  const roadmap = parseIssueUrl('https://github.com/example/demo/issues/1');
  const item = (number) => ({ number, id: number + 10, html_url: 'https://github.com/example/demo/issues/' + number });
  const items = [];
  const children = [item(2)];
  const links = [];
  let hidden = true;
  let deny = true;
  let saved;
  const publish = (plan) => publishPlan({
    roadmap, plan, user: { token: 'fixture', userId: 33 }, current: () => signedIn || !saved,
    save: async () => { saved = structuredClone(plan); },
    request: async (url, options) => {
      const path = new URL(url).pathname;
      if (options.method === 'GET') {
        if (path.endsWith('/issues/1')) return Response.json(item(1));
        if (path.endsWith('/sub_issues')) return Response.json(children);
        if (path.endsWith('/blocked_by')) return Response.json(links);
        return Response.json(hidden ? [] : items);
      }
      const body = JSON.parse(options.body);
      if (path.endsWith('/issues')) {
        items.push({ ...item(items.length + 3), ...body, user: { id: 33 } });
        throw Error('Lost creation response');
      }
      if (path.endsWith('/sub_issues')) {
        if (deny) return new Response(null, { status: 403 });
        children.push(items[0]);
        throw Error('Lost sub-issue response');
      }
      links.push({ id: body.issue_id });
      throw Error('Lost dependency response');
    },
  });
  const first = { id: 'fixture', drafts: [{ title: 'New', body: 'Work', blockedBy: ['#2'] }] };
  let signedIn = false;
  assert.match(await publish(first), /sign-in expired/);
  assert.equal(saved.drafts[0].creating, undefined);
  assert.equal(items.length, 0);
  signedIn = true;
  assert.match(await publish(saved), /unconfirmed/);
  assert.match(await publish(saved), /unconfirmed/);
  hidden = false;
  assert.match(await publish(saved), /Issues read and write/);
  assert.equal(saved.drafts[0].number, 3);
  deny = false;
  assert.match(await publish(saved), /Attaching/);
  assert.match(await publish(saved), /Linking/);
  assert.equal(await publish(saved), undefined);
  assert.equal(saved.drafts[0].linked, true);
  assert.equal(items.length, 1);
  assert.equal(children.length, 2);
  assert.deepEqual(links, [{ id: 12 }]);
});

test('private planning state resumes across restarts and rejects stale versions and unsafe proposals', async (t) => {
  const { openRoadmapChat } = require('./roadmap-chat.cjs');
  const cacheDir = await fs.mkdtemp(join(tmpdir(), 'chat-resume-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  const context = {
    operator: 'owner', board: { issues: [] }, roadmap: parseIssueUrl('https://github.com/example/demo/issues/1'),
  };
  let sends = 0;
  const client = {
    close() {},
    async request(method) {
      switch (method) {
        case 'config/read': return { config: {} };
        case 'skills/list': return { data: [] };
        case 'thread/start': return {
          cwd: cacheDir, sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never',
          thread: { id: 'test', ephemeral: false },
        };
        case 'turn/start': sends++; return { turn: { id: 'turn' } };
        case 'thread/turns/list': return { data: [{
          id: 'turn', status: 'completed', items: [{
            type: 'agentMessage', text: JSON.stringify({
              reply: 'Unsafe proposal', issues: [{ title: 'Cycle', body: 'Self', blockedBy: ['P1'] }],
            }),
          }],
        }] };
        default: throw Error('Unexpected request');
      }
    },
  };
  const chat = () => openRoadmapChat({
    cacheDir, connect: async () => ({ cwd: cacheDir, client }), getSettings: () => ({}),
  });
  const action = { version: 0, message: 'Discuss', workflow: 'manage-roadmap' };
  assert.equal((await chat()({ ...context, action }))[1].pending, true);
  assert.equal((await chat()({ ...context, action }))[0], 409);
  assert.equal(sends, 1);
  assert.deepEqual((await chat()({ ...context, operator: 'other' }))[1].messages, []);
  const [, resumed] = await chat()(context);
  assert.match(resumed.error, /invalid plan/);
  assert.equal(resumed.plan, undefined);
  assert.equal(resumed.messages[0].message, 'Discuss');
  assert.equal((await chat()({ ...context, action: { approve: 'forged', version: resumed.version } }))[0], 409);
});
