const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { service } = require('./server.cjs');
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
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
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

test('Codex starts require authorized issue identity and converge on one active run', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'tracker-codex-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const token = 'local-fixture-' + 'x'.repeat(32);
  t.mock.property(process, 'env', { ...process.env, TRACKER_TEST_PRIVATE_SETTING: 'test-only-secret' });
  const children = [];
  const commands = [];
  let lookupCount = 0;
  const entered = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const options = {
    cacheDir: dir,
    codex: {
      token, executable: process.execPath,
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
            if (args[2].startsWith('codex/issue-15-')) throw Error('fixture');
        }
        return '';
      },
      startProcess: (command, args, spawnOptions) => {
        assert.equal(command, process.execPath);
        assert.equal(spawnOptions.stdio, 'ignore');
        assert.equal(spawnOptions.env.TRACKER_CODEX_TOKEN, undefined);
        assert.equal(spawnOptions.env.TRACKER_TEST_PRIVATE_SETTING, undefined);
        const [mode, approval, cd, worktree, prompt] = args;
        assert.deepEqual([mode, approval, cd], ['exec', '--approve-for-me', '--cd']);
        assert.equal(worktree, spawnOptions.cwd);
        assert.match(prompt, /Use \$orchestrate to deliver the operator-approved GitHub issue https:\/\/github\.com\/example\/demo\/issues\/11\./);
        assert.match(prompt, /targeting main\./);
        const child = new EventEmitter();
        children.push(child);
        queueMicrotask(() => {
          if (children.length === 2) child.emit('error', Error('fixture'));
          else child.emit('spawn');
        });
        return child;
      },
    },
  };
  const origin = await start(t, options);
  const headers = { Origin: origin, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const submit = (issue, overrides = {}, extra = {}) => fetch(origin + '/codex-runs', {
    method: 'POST', headers: { ...headers, ...overrides }, body: JSON.stringify({ issue, ...extra }),
  });
  const status = (id) => fetch(origin + '/codex-runs/' + id, { headers });
  const issue = 'https://github.com/example/demo/issues/11';
  assert.equal((await submit(issue, { Authorization: '' })).status, 403);
  assert.equal((await submit(issue, { Origin: 'https://example.net' })).status, 403);
  assert.equal((await submit(issue, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await submit(issue, {}, { checkout: '/tmp/elsewhere' })).status, 400);
  assert.equal((await submit('https://github.com/example/missing/issues/11')).status, 404);
  assert.equal(lookupCount, 0);
  assert.deepEqual(commands, []);

  const firstRequest = submit(issue);
  await entered.promise;
  const duplicate = await submit('https://github.com/EXAMPLE/DEMO/issues/11/');
  assert.equal(duplicate.status, 200);
  const starting = await duplicate.json();
  assert.equal(starting.status, 'starting');
  unblock.resolve();
  const first = await firstRequest;
  assert.equal(first.status, 202);
  const running = await first.json();
  assert.equal(running.id, starting.id);
  assert.deepEqual(Object.keys(running), ['id', 'issue', 'status']);
  assert.equal(running.status, 'running');
  assert.equal(lookupCount, 1);
  assert.equal(children.length, 1);
  assert.deepEqual(commands.find(([verb]) => verb === 'fetch'), [
    'fetch', '--no-tags', 'origin', 'refs/heads/main:refs/remotes/origin/main',
  ]);
  assert.deepEqual(commands.find(([verb]) => verb === 'worktree'), [
    'worktree', 'add', '-b', 'codex/issue-11-' + running.id, '--',
    join(dir, 'codex-worktrees', running.id), 'a'.repeat(40),
  ]);
  assert.equal((await fetch(origin + '/codex-runs/' + running.id)).status, 403);
  children[0].emit('close', 0);
  assert.equal((await (await status(running.id)).json()).status, 'completed');

  const issueUrl = (number) => issue.replace(/11$/, String(number));
  assert.equal((await submit(issueUrl(12))).status, 404);
  assert.equal((await submit(issueUrl(13))).status, 404);
  assert.equal((await submit(issueUrl(14))).status, 409);
  assert.equal((await submit(issueUrl(15))).status, 503);
  assert.equal(children.length, 1);

  const failed = await submit(issue);
  assert.equal(failed.status, 503);
  const { id: failedId } = await failed.json();
  assert.equal((await (await status(failedId)).json()).status, 'failed');
  const retry = await submit(issue);
  assert.equal(retry.status, 202);
  const restarted = await retry.json();
  assert.notEqual(restarted.id, failedId);
  children[1].emit('close', -2);
  assert.equal((await (await submit(issue)).json()).id, restarted.id);
  assert.equal(children.length, 3);
  children[2].emit('close', 1);
  assert.equal((await (await status(restarted.id)).json()).status, 'failed');
});

test('Codex endpoints are disabled by default and report a missing executable before Git work', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'tracker-codex-disabled-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const disabled = await start(t, { cacheDir: dir });
  assert.equal((await fetch(disabled + '/codex-runs', { method: 'POST' })).status, 404);
  const token = 'y'.repeat(32);
  const origin = await start(t, {
    cacheDir: dir,
    codex: {
      token, executable: join(dir, 'missing-codex'),
      repositories: { 'example/demo': { checkout: dir, base: 'main' } },
    },
    lookupIssue: async () => ({
      nameWithOwner: 'example/demo', visibility: 'PUBLIC',
      issueOrPullRequest: { __typename: 'Issue', number: 11, state: 'OPEN' },
    }),
    codexRuntime: { git: () => assert.fail('Git must not run without an executable') },
  });
  const response = await fetch(origin + '/codex-runs', {
    method: 'POST',
    headers: { Origin: origin, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ issue: 'https://github.com/example/demo/issues/11' }),
  });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Could not start Codex/);
  assert.deepEqual(await fs.readdir(dir), []);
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
  assert.equal(status(rawIssue(10), ['human-review-required'], []).reviewRequired, true);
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
      const ids = JSON.parse(query.match(/nodes\(ids:(\[.*?\])\)/)[1]);
      return {
        nodes: ids.map((id) => ({
          ...nodes.find((node) => node.id === id),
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
  assert.equal(graph.issues[1].status, 'doing');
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
      { ...rawIssue(52), repository: approvedRepo },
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
  assert.deepEqual(graph.external.map(({ number }) => number), [52]);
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
  assert.deepEqual(
    result.unscheduled.map((card) => [card.id, !!card.cycle]),
    [
      ['4', true],
      ['5', true],
      ['6', false],
    ],
  );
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

  assert.deepEqual(await get(origin, 285), { roadmap: roadmapUrl(285), maxIssuesPerWave: waveSetting(5) });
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
    defaults: { maxIssuesPerWave: 3 },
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
  assert.deepEqual((await get(restarted, 285)).maxIssuesPerWave, waveSetting(3));
  assert.deepEqual((await get(restarted, 282)).maxIssuesPerWave, waveSetting(3, 1));
  assert.deepEqual((await get(restarted, 123)).maxIssuesPerWave, waveSetting(3));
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
    TRACKER_GITHUB_AUTH_OPERATORS: '{"example/demo":[42],"example/other":[51]}',
  });
  const appUserToken = 'ghu_example_fixture';
  const otherUserToken = 'ghu_other_fixture';
  let clock = 1000000000;
  let contents = 'write';
  let push = true;
  let revoked = false;
  let exchange;
  let pausedExchange;
  let requests = 0;
  const auth = createGitHubAuth(config, {
    now: () => clock,
    fetch: async (url, request) => {
      assert.equal(request.redirect, 'error');
      const path = new URL(url).pathname;
      requests++;
      if (path === '/login/oauth/access_token') {
        assert.equal(url, 'https://github.com/login/oauth/access_token');
        assert.equal(request.method, 'POST');
        exchange = Object.fromEntries(request.body);
        if (pausedExchange) {
          const { entered, resume } = pausedExchange;
          pausedExchange = null;
          entered.resolve();
          await resume.promise;
        }
        return Response.json({
          access_token: exchange.code === 'other-code' ? otherUserToken : appUserToken,
          expires_in: 120,
          refresh_token: 'never-store-this-refresh-token',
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
        }] });
      }
      assert.equal(path, '/user/installations/90/repositories');
      return Response.json({ repositories: [
        { full_name: 'example/demo', permissions: { push }, archived: false },
        { full_name: 'example/unlisted', permissions: { push: true }, archived: false },
      ] });
    },
  });
  const local = await start(t, { githubAuth: auth, host: 'tracker.example' });
  const request = (path, options = {}) => new Promise((resolve, reject) => {
    // Drive the service as a reverse proxy preserving the external HTTPS Host.
    const client = http.request(local + '/github-auth/' + path, {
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
    client.on('error', reject).end();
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
    assert.doesNotMatch(result.headers.getSetCookie().join(' '), /ghu_|never-store|fixture-secret/);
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
    available: true, login: 'approved-user', authorized: true, unavailable: false,
  });
  assert.equal((await (await getStatus(session, 282)).json()).authorized, false);
  const mergeRequest = { method: 'POST', headers: {
    host: 'tracker.example', origin, cookie: session, 'sec-fetch-site': 'same-origin',
  } };
  assert.deepEqual(await auth.authorizeMerge(mergeRequest, 'Example/Demo'), {
    userId: 42, login: 'approved-user', token: appUserToken,
  });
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
  const logout = await request('sign-out', { method: 'POST', headers: { ...browserHeaders, Cookie: session } });
  assert.equal(logout.status, 200);
  assert.equal(getCookie(logout, sessionName), sessionName + '=');
  assert.equal(await auth.authorizeMerge(mergeRequest, 'example/demo'), null);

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
});
