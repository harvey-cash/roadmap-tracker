const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { openCodexLauncher } = require('./codex-launcher.cjs');
const { parseIssueUrl } = require('./roadmaps.cjs');

function fixture(t, customize = () => {}) {
  const cacheDir = realpathSync(mkdtempSync(join(tmpdir(), 'cleanup-')));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const checkout = join(cacheDir, 'checkout');
  const issue = parseIssueUrl('https://github.com/example/demo/issues/9');
  const id = randomUUID();
  const branch = 'codex/issue-9-' + id;
  const worktree = join(cacheDir, 'codex-worktrees', id);
  mkdirSync(checkout);
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.org', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  git(checkout, 'init', '-q', '-b', 'main');
  git(checkout, 'remote', 'add', 'origin', 'https://github.com/example/demo.git');
  writeFileSync(join(checkout, 'file'), 'original');
  writeFileSync(join(checkout, '.gitignore'), 'ignored');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-qm', 'Initial state');
  git(checkout, 'worktree', 'add', '-q', '-b', branch, worktree);
  const head = git(checkout, 'rev-parse', 'HEAD');
  const runs = [{ id, issue: issue.url, branch, status: 'completed', dispatched: true,
    worktree, threadId: 'chat-1', turnId: 'turn-1' }];
  customize(runs);
  writeFileSync(join(cacheDir, 'codex-runs.json'), JSON.stringify(runs));
  const thread = { id: 'chat-1', cwd: worktree, status: { type: 'idle' }, ephemeral: false };
  const requests = [];
  const launcher = openCodexLauncher({
    repositories: { 'example/demo': { checkout, base: 'main' } }, appServerSocket: join(cacheDir, 'socket'),
  }, {
    cacheDir,
    connect: async () => ({
      close() {},
      async request(method, params) {
        requests.push([method, params]);
        if (method === 'thread/list') return { data: [thread] };
        if (thread.missing || (thread.archived && method === 'thread/archive'))
          throw Object.assign(Error('Unavailable'), { code: -32600 });
        if (method === 'thread/read' && thread.readFailed) throw Error('Unavailable');
        if (method === 'thread/read') return { thread };
        if (thread.unavailable) throw Error('Unavailable');
        return {};
      },
    }),
  });
  t.after(() => launcher.close());
  const target = { issue, branch, head, pull: { repository: issue.repository } };
  return { cleanup: (previous) => launcher.cleanup(target, previous), thread, requests,
    worktree, git: (...args) => git(worktree, ...args), target };
}

test('removes only the registered worktree and retries only the failed archive', async (t) => {
  const { cleanup, worktree, requests, thread } = fixture(t);
  thread.unavailable = true;
  const first = await cleanup();
  assert.equal(first.worktree.message, 'Removed.');
  assert.equal(existsSync(worktree), false);
  assert.equal(first.chat.retryable, true);
  thread.unavailable = false;
  const second = await cleanup(first);
  assert.deepEqual(second.worktree, first.worktree);
  assert.equal(second.chat.message, 'Archived.');
  assert.deepEqual(requests.slice(2), [
    ['thread/read', { threadId: 'chat-1', includeTurns: false }],
    ['thread/archive', { threadId: 'chat-1' }],
  ]);
  await cleanup(second);
  assert.equal(requests.length, 4);
});

test('preserves dirty, untracked, ignored and locally committed work', async (t) => {
  const { cleanup, worktree, git, requests } = fixture(t);
  let previous;
  for (const name of ['untracked', 'ignored', 'file']) {
    const path = join(worktree, name);
    writeFileSync(path, 'local edits');
    previous = await cleanup(previous);
    assert.match(previous.worktree.message, /local changes/);
    assert.equal(existsSync(path), true);
    if (name !== 'file') rmSync(path);
  }
  git('commit', '-qam', 'Unmerged work');
  assert.match((await cleanup(previous)).worktree.message, /local commits/);
  assert.equal(existsSync(worktree), true);
  assert.equal(requests.filter(([method]) => method === 'thread/archive').length, 1);
});

test('rejects mismatched run identities and ambiguous chat associations', async (t) => {
  const { cleanup, requests, target, worktree } = fixture(t, (runs) => {
    runs.push({ ...runs[0], id: randomUUID(), branch: 'other', worktree: 'other' });
  });
  const { branch } = target;
  target.branch = 'missing';
  assert.match((await cleanup()).worktree.message, /no unique/);
  assert.equal(existsSync(worktree), true);
  target.branch = branch;
  assert.match((await cleanup()).chat.message, /no unique/);
  assert.deepEqual(requests, []);
});

test('does not follow an unregistered path or archive a mismatched chat', async (t) => {
  const { cleanup, worktree, thread, requests, git } = fixture(t);
  git('switch', '-q', '-c', 'different');
  thread.cwd = 'different';
  const outcome = await cleanup();
  assert.match(outcome.worktree.message, /Skipped/);
  assert.match(outcome.chat.message, /Skipped/);
  assert.equal(existsSync(worktree), true);
  assert.equal(requests.length, 1);
});

test('defers worktree removal after failed activity checks and active Desktop follow-ups', async (t) => {
  const { cleanup, worktree, thread, requests } = fixture(t);
  thread.readFailed = true;
  const failed = await cleanup();
  assert.equal(failed.chat.retryable, true);
  assert.equal(failed.worktree.retryable, true);
  assert.equal(existsSync(worktree), true);
  thread.readFailed = false;
  thread.status.type = 'active';
  const outcome = await cleanup(failed);
  assert.equal(outcome.chat.retryable, true);
  assert.equal(outcome.worktree.retryable, true);
  assert.equal(existsSync(worktree), true);
  assert.equal(requests.length, 2);
  thread.status.type = 'idle';
  assert.equal((await cleanup(outcome)).worktree.message, 'Removed.');
});

test('rechecks a reopened chat before worktree retry without archiving twice', async (t) => {
  const { cleanup, worktree, thread, requests } = fixture(t);
  const path = join(worktree, 'untracked');
  writeFileSync(path, 'local edits');
  const first = await cleanup();
  assert.equal(first.chat.message, 'Archived.');
  assert.equal(first.worktree.retryable, true);
  rmSync(path);
  thread.status.type = 'active';
  const second = await cleanup(first);
  assert.deepEqual(second.chat, first.chat);
  assert.equal(second.worktree.retryable, true);
  assert.equal(existsSync(worktree), true);
  thread.status.type = 'idle';
  assert.equal((await cleanup(second)).worktree.message, 'Removed.');
  assert.deepEqual(requests.map(([method]) => method), ['thread/read', 'thread/archive', 'thread/read', 'thread/read']);
});

test('handles missing and already archived chats without losing the conversation', async (t) => {
  const missing = fixture(t);
  missing.thread.missing = true;
  assert.match((await missing.cleanup()).chat.message, /Skipped/);
  assert.equal(missing.requests.length, 1);

  const archived = fixture(t);
  archived.thread.archived = true;
  assert.equal((await archived.cleanup()).chat.message, 'Already archived.');
  assert.deepEqual(archived.requests.at(-1), ['thread/list', {
    includedThreadIds: ['chat-1'], archived: true, modelProviders: [], limit: 1,
  }]);
});
