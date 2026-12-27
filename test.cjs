const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { service } = require('./server.cjs');
const { parseIssueUrl } = require('./roadmaps.cjs');
const { read, status } = require('./github.cjs');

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

test('given adversarial issue parameters, when parsed, then only bounded canonical IDs pass', () => {
  assert.equal(parseIssueUrl('https://github.com/Example/Demo/issues/2147483647').repository, 'example/demo');
  for (const bad of ['0', '0285', '2147483648', '2?x=1', '2#fragment'])
    assert.equal(parseIssueUrl('https://github.com/example/demo/issues/' + bad), null);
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

test('given a wide graph, review holds, external blockers and cycles, when scheduled, then every wave and hold is valid', async () => {
  const { schedule } = await import('./waves.mjs');
  const many = Array.from({ length: 200 }, (_, i) => issue(i + 100));
  const { waves } = schedule(many, []);
  assert.equal(waves.length, 40);
  assert.ok(waves.every((wave) => wave.length === 5));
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
