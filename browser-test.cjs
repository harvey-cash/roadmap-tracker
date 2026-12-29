/* global document, scrollY */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium, expect } = require('@playwright/test');
const { service } = require('./server.cjs');
const { appServerFixture } = require('./codex-app-server-fixture.cjs');
const { read } = require('./github.cjs');

function closeTestServer(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    // Chromium can leave connections open until the browser shuts down.
    server.closeAllConnections();
  });
}

const path = '/example/demo/issues/';
const makeIssue = (number, after = [], extra = {}) => ({
  id: String(number),
  number,
  path: path + number,
  title: 'Fixture issue ' + number,
  after: after.map(String),
  labels: [],
  status: 'todo',
  open: [],
  ...extra,
});

test('reload and Refresh check a recent board, share work and recover in place', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-refresh-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let title = 'Initial';
  let gate;
  let fail = false;
  let reads = 0;
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285'],
    cacheDir: dir,
    refreshInterval: 600000,
    read: async ({ number, path }) => {
      reads++;
      await gate?.promise;
      if (fail) throw Error('Offline');
      return { number, path, title: 'Fixture roadmap', issues: [makeIssue(1, [], { title })], external: [] };
    },
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 720 } });
  page.setDefaultTimeout(10000);
  const button = page.getByRole('button', { name: 'Refresh', exact: true });
  const sync = page.locator('#sync');
  const detail = page.locator('#detail-link');
  await page.goto('http://localhost:' + server.address().port);
  await page.locator('[data-issue="1"]').click();
  await expect(detail).toContainText('Initial');
  assert.equal(reads, 1);

  title = 'Reloaded';
  gate = Promise.withResolvers();
  await page.reload();
  await expect(detail).toContainText('Initial');
  await expect(sync).toContainText('Checking GitHub');
  await expect(button).toBeDisabled();
  assert.equal(reads, 2);
  await page.reload();
  await expect(detail).toContainText('Initial');
  gate.resolve();
  await expect(detail).toContainText('Reloaded');
  await expect(button).toBeEnabled();
  assert.equal(reads, 2);

  title = 'Updated';
  gate = Promise.withResolvers();
  await button.evaluate((node) => { node.click(); node.click(); });
  await expect.poll(() => reads).toBe(3);
  await expect(button).toBeDisabled();
  await expect(sync).toContainText('Checking GitHub');
  await expect(detail).toContainText('Reloaded');
  gate.resolve();
  await expect(detail).toContainText('Updated');
  await expect(sync).toHaveText(/^Last sync/);
  assert.equal(reads, 3);

  const buttonHeight = (await button.boundingBox()).height;
  fail = true;
  await button.click();
  await expect(sync).toHaveText(/GitHub refresh failed.*Saved snapshot/);
  assert.equal((await button.boundingBox()).height, buttonHeight);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await expect(detail).toContainText('Updated');
  fail = false;
  title = 'Recovered';
  await button.click();
  await expect(detail).toContainText('Recovered');
  await expect(sync).toHaveText(/^Last sync/);
  assert.equal(reads, 5);
});

test('wave headings reflect GitHub issue closure after a refresh', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-completion-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const repository = { nameWithOwner: 'example/demo', visibility: 'PUBLIC' };
  const connection = (nodes) => ({ totalCount: nodes.length, nodes, pageInfo: { hasNextPage: false } });
  const merged = { number: 77, state: 'MERGED', repository };
  const rawIssue = (number, state, stateReason) => ({
    ...makeIssue(number), state, stateReason, repository,
  });
  const first = rawIssue(1, 'CLOSED', 'COMPLETED');
  const cancelled = rawIssue(2, 'CLOSED', 'NOT_PLANNED');
  const third = rawIssue(3, 'CLOSED', 'COMPLETED');
  const stillOpen = rawIssue(4, 'OPEN');
  const cyclic = rawIssue(5, 'CLOSED', 'COMPLETED');
  const otherCyclic = rawIssue(6, 'CLOSED', 'COMPLETED');
  const newIssue = rawIssue(7, 'OPEN');
  let added = false;
  const node = (issue, blockers = [], pulls = []) => ({
    ...issue,
    blockedBy: connection(blockers),
    labels: connection([]),
    closedByPullRequestsReferences: connection(pulls),
  });
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285'],
    cacheDir: dir,
    refreshInterval: 1000,
    read: (roadmap) => read(roadmap, async (query) => {
      if (query.includes('subIssues')) {
        return {
          repository: {
            issue: {
              title: 'Fixture roadmap',
              subIssues: connection([
                first, cancelled, third, stillOpen, cyclic, otherCyclic, ...(added ? [newIssue] : []),
              ]),
            },
          },
        };
      }
      assert.match(query, /\bstate stateReason\b/);
      return {
        nodes: [
          node(first, [], [merged]),
          node(cancelled),
          node(third, [first]),
          node(stillOpen, [cancelled], [merged]),
          node(cyclic, [otherCyclic]),
          node(otherCyclic, [cyclic]),
          ...(added ? [node(newIssue)] : []),
        ],
      };
    }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(10000);
  await page.clock.install();
  await page.goto('http://localhost:' + server.address().port);
  const complete = page.getByRole('heading', { name: 'Wave 01 Completed', exact: true });
  await complete.waitFor();
  assert.equal(await complete.getByText('Completed', { exact: true }).isVisible(), true);
  assert.equal(await page.getByRole('heading', { name: 'Wave 02', exact: true }).count(), 1);
  assert.equal(await page.getByRole('heading', { name: 'Held', exact: true }).count(), 1);
  assert.equal(await page.locator('[data-issue="4"][data-s="done"]').count(), 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);

  added = true;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await page.clock.fastForward(60000);
  const newCard = page.locator('[data-wave="2"] [data-issue="7"]');
  await newCard.waitFor();
  assert.equal(await page.locator('[data-wave="1"] .node').count(), 2);
  await page.reload();
  await newCard.waitFor();
  assert.equal(await complete.count(), 1);

  first.state = 'OPEN';
  first.stateReason = 'REOPENED';
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await page.clock.fastForward(60000);
  await page.getByRole('heading', { name: 'Wave 01', exact: true }).waitFor();
  assert.equal(await complete.count(), 0);
  assert.equal(await page.locator('[data-issue="1"][data-s="done"]').count(), 1);
});

test('wave dividers follow the first incomplete wave and preserve card and connector order', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-wave-dividers-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let closed = new Set([1, 3]);
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285'],
    cacheDir: dir,
    refreshInterval: 1000,
    read: async ({ number, path }) => ({
      number,
      path,
      title: 'Fixture roadmap',
      issues: [
        ...[1, 2, 3, 4].map((id) => makeIssue(id, id > 1 ? [id - 1] : [], {
          closed: closed.has(id),
          status: closed.has(id) ? 'done' : 'todo',
        })),
        makeIssue(5, [6]),
        makeIssue(6, [5]),
      ],
      external: [],
    }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
  await page.clock.install();
  await page.goto('http://localhost:' + server.address().port);

  const dividers = page.getByRole('heading', { name: /^(Past waves|Current wave|Future waves)$/ });
  const starts = () => dividers.evaluateAll((nodes) => nodes.map((node) => node.nextElementSibling.dataset.wave));
  const connectors = page.locator('.links g[data-from][data-to]');
  const refresh = async (completed) => {
    closed = new Set(completed);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await page.clock.fastForward(60000);
  };

  await expect(dividers).toHaveText(['Past waves', 'Current wave', 'Future waves']);
  assert.deepEqual(await starts(), ['1', '2', '3']);
  await expect(page.getByRole('heading', { name: 'Wave 03 Completed', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Held', exact: true })).toBeVisible();
  assert.deepEqual(await page.locator('#plot .node').evaluateAll((nodes) => nodes.map((node) => node.dataset.issue)),
    ['1', '2', '3', '4', '5', '6']);
  await expect(connectors).toHaveCount(0);
  await page.locator('#wave-1').click();
  await page.locator('#wave-3').click();
  assert.deepEqual(await connectors.evaluateAll((nodes) => nodes.map((node) => [node.dataset.from, node.dataset.to])),
    [['1', '2'], ['2', '3'], ['3', '4']]);

  await page.setViewportSize({ width: 375, height: 812 });
  for (const divider of await dividers.all()) await expect(divider).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);

  await refresh([1, 2, 3]);
  await page.locator('#history-toggle').click();
  await expect(dividers).toHaveText(['Past waves', 'Current wave']);
  assert.deepEqual(await starts(), ['1', '4']);

  await refresh([1, 2, 3, 4]);
  await expect(dividers).toHaveText(['Past waves']);
  assert.deepEqual(await starts(), ['1']);

  await refresh([]);
  await expect(dividers).toHaveText(['Current wave', 'Future waves']);
  assert.deepEqual(await starts(), ['1', '2']);
});

test('in-progress cards follow the current wave without rescheduling dependants', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-current-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const first = makeIssue(1, [], { closed: true, status: 'done' });
  const second = makeIssue(2, [1]);
  const third = makeIssue(3, [2]);
  const active = makeIssue(4, [3]);
  const cycle = makeIssue(6, [7]);
  const peer = makeIssue(7, [6]);
  const downstream = makeIssue(11, [6, 2, 80], { status: 'doing' });
  const external = makeIssue(80, [], { status: 'done' });
  const release = { repository: 'example/demo', tag: 'v1.0.0', publishedAt: '2026-01-01T00:00:00Z' };
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285'],
    cacheDir: dir,
    refreshInterval: 1000,
    read: async ({ number, path }) => ({
      number, path, title: 'Fixture roadmap',
      issues: [
        first, second, third, active, makeIssue(5, [4]), cycle, peer, downstream,
        ...[8, 9, 10].map((id) => makeIssue(id, [1], { closed: true, status: 'done' })),
      ],
      external: [external],
      releaseAttributions: {
        4: [{ repository: release.repository, number: 41, state: 'released', release }],
      },
    }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install();
  await page.goto('http://localhost:' + server.address().port);
  const refresh = async () => {
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await page.clock.fastForward(60000);
  };
  const wave = (n) => page.locator(`[data-wave="${n}"]`);
  const card = page.locator('[data-issue="4"]');
  const alarm = card.getByRole('img', { name: 'In progress while blocked' });
  await expect(wave(4).locator(card)).toBeVisible();
  await expect(alarm).toHaveCount(0);

  active.status = cycle.status = 'doing';
  await refresh();
  await expect(wave(2).locator(card)).toBeVisible();
  await expect(page.locator('.head .count')).toContainText('Max 5 per wave + in-progress cards');
  await expect(card).toHaveCount(1);
  await expect(alarm).toBeVisible();
  await expect(card).toHaveAccessibleName(/In progress while blocked.*Blocked by #3 · #2/);
  await expect(wave(2).getByText('Dependency cycle')).toBeVisible();
  const held = page.locator('[data-issue="11"]');
  await expect(wave(2).locator(held)).toBeVisible();
  await expect(held).toHaveAccessibleName(/In progress while blocked.*Blocked by #6 · #2 · #7/);
  await expect(wave(4).getByText('PR #41 · Released')).toBeVisible();
  await expect(wave(5).locator('[data-issue="5"]')).toBeVisible();
  const edge = page.locator('.links g[data-from="3"][data-to="4"] path').first();
  await expect(edge).toHaveAttribute('d', /H.*V.*H/);
  await card.click();
  await expect(page.locator('#info').getByText('Wave 2')).toBeVisible();
  await expect(page.locator('#info').getByRole('button', { name: 'Show #3 on board' })).toBeVisible();

  for (const issue of [second, cycle, peer]) Object.assign(issue, { closed: true, status: 'done' });
  await refresh();
  await expect(wave(3).locator(card)).toBeVisible();
  await expect(wave(2).getByText('Completed')).toHaveCount(1);
  await expect(wave(3).locator(held)).toBeVisible();
  await expect(held.getByText('Depends on a cycle')).toBeVisible();
  await expect(held.getByRole('img')).toHaveCount(0);
  await expect(held).not.toHaveAccessibleName(/while blocked|Blocked by/);
  await expect(card.locator('.blockers')).toHaveText('Blocked by #3');
  await expect(edge).toHaveAttribute('d', /H.*V.*H/);

  external.status = 'todo';
  third.status = 'done'; // Merged, still open, so wave 3 remains current.
  await refresh();
  await expect(card.getByText('After #3')).toBeVisible();
  await expect(alarm).toHaveCount(0);
  await expect(card).not.toHaveAccessibleName(/while blocked|Blocked by/);
  await expect(wave(3).locator(card)).toBeVisible();

  await expect(held).toHaveAccessibleName(/In progress while blocked.*Blocked by #80/);
  await expect(held.locator('.blockers')).toHaveText('Blocked by #80');
  active.status = downstream.status = 'todo';
  await refresh();
  await expect(wave(4).locator(card)).toBeVisible();
  await expect(wave('unscheduled').locator(held)).toBeVisible();
  await expect(wave(5).locator('[data-issue="5"]')).toBeVisible();
  await expect(page.locator('.node')).toHaveCount(11);
});

test('ready and in-progress cards reflect status changes after refresh', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-ready-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let updated = false;
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285'],
    cacheDir: dir,
    refreshInterval: 1000,
    read: async ({ number, path }) => ({
      number,
      path,
      title: 'Fixture roadmap',
      issues: [
        makeIssue(1, [], { status: updated ? 'doing' : 'todo' }),
        makeIssue(2, [3]),
        makeIssue(3, [], { status: updated ? 'done' : 'doing', closed: updated }),
        makeIssue(4, [], { reviewRequired: true }),
        makeIssue(5, [], { status: 'pr' }),
        makeIssue(6, [], { status: 'done', closed: true }),
        makeIssue(7, [], { cancelled: true, closed: true }),
        makeIssue(8, [9]),
        makeIssue(9, [8]),
        makeIssue(10, [11]),
        makeIssue(11, [], {
          status: 'done', closed: updated, reviewRequired: true, labels: ['human-review-required'],
        }),
      ],
      external: [],
    }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(10000);
  await page.clock.install();
  await page.goto('http://localhost:' + server.address().port);
  const readyCards = page.getByRole('button', { name: /Ready to start/ });
  const card = (number) => page.locator(`[data-issue="${number}"]`);
  const badge = (number) => card(number).getByText('Ready', { exact: true });
  const statusIcon = (number) => card(number).locator('.meta > .mark svg');
  const animation = (number) =>
    statusIcon(number).evaluate((icon) => getComputedStyle(icon).animationName);

  await badge(1).waitFor();
  assert.equal(await readyCards.count(), 1);
  assert.equal(await readyCards.getAttribute('data-issue'), '1');
  assert.equal(await card(10).getByText('Blocked by #11 (approval)').count(), 1);
  assert.equal(await page.locator('.node .ready-tag').count(), 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
  assert.match(await card(3).getAttribute('aria-label'), /In progress/);
  assert.equal(await animation(3), 'issue-in-progress');
  assert.equal(await animation(1), 'none');
  assert.equal(await animation(5), 'none');
  const prGlyph = await statusIcon(5).locator('path').getAttribute('d');
  const fills = await Promise.all([1, 2, 3, 4, 6].map((id) =>
    card(id).evaluate((button) => getComputedStyle(button).backgroundColor)));
  assert.equal(new Set(fills).size, fills.length);
  await page.locator('#filter-active').click();
  await expect(card(3)).toBeVisible();
  await expect(card(1)).toBeHidden();
  await expect(page.locator('[data-wave="unscheduled"]')).toBeHidden();
  await page.locator('#filter-active').click();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await animation(3), 'none');
  assert.equal(await statusIcon(3).isVisible(), true);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  updated = true;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await page.clock.fastForward(60000);
  await badge(2).waitFor();
  assert.equal(await badge(1).count(), 0);
  assert.equal(await badge(10).count(), 1);
  assert.equal(await readyCards.count(), 2);
  assert.equal(await page.locator('.node .ready-tag').count(), 2);
  assert.equal(await card(10).getByText('Blocked by #11 (approval)').count(), 0);
  await card(11).click();
  const details = page.locator('#info');
  assert.equal(await details.getByText('Labels · human-review-required', { exact: true }).count(), 1);
  assert.equal(await details.getByText('Human approval is outstanding.', { exact: true }).count(), 0);
  assert.match(await card(1).getAttribute('aria-label'), /In progress/);
  assert.equal(await animation(1), 'issue-in-progress');
  assert.equal(await animation(3), 'none');
  assert.equal(await animation(5), 'none');
  assert.equal(await statusIcon(5).locator('path').getAttribute('d'), prGlyph);
});

test('given a live board, when membership and dependencies change, then both viewports reflect GitHub and keep local UI state', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const base = Array.from({ length: 30 }, (_, i) =>
    makeIssue(i + 1, i ? [i] : [], { status: 'done' }),
  );
  const extra = makeIssue(31, [24, 80], {
    status: 'pr',
    open: [
      {
        number: 77,
        path: '/example/demo/pull/77',
        stage: 'Draft',
        ci: 'PENDING',
      },
    ],
  });
  let updated = false;
  let fail = false;
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285', 'https://github.com/example/other/issues/282'],
    cacheDir: dir,
    refreshInterval: 1000,
    read: async ({ number, path }) => {
      if (fail) throw Error('Offline');
      return {
        number,
        path,
        title: 'Fixture roadmap ' + number,
        issues:
          number === 282
            ? [makeIssue(60)]
            : updated
              ? [
                  ...base.slice(0, -1).map((item) =>
                    item.number === 25
                      ? {
                          ...item,
                          title: 'Renamed fixture issue 25',
                          after: ['23', '80'],
                          labels: ['human-review-required'],
                          reviewRequired: true,
                        }
                      : item,
                  ),
                  extra,
                ]
              : base,
        external: updated && number === 285 ? [makeIssue(80)] : [],
      };
    },
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const origin = 'http://localhost:' + server.address().port;
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const failures = [];
  page.on('pageerror', (error) => failures.push(error.message));
  page.setDefaultTimeout(10000);
  await page.clock.install();
  await page.goto(origin);
  await page.locator('[data-issue="25"]').waitFor();
  await page.locator('[data-issue="25"]').focus();
  assert.equal(await page.locator('[data-from="24"][data-to="25"].lit').count(), 1);
  await page.keyboard.press('Enter');
  await page.locator('#detail-link').waitFor();
  const y = await page.evaluate(() => scrollY);
  assert.ok(y > 0);

  updated = true;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await page.clock.fastForward(60000);
  await page.getByRole('button', { name: /Renamed fixture issue 25/ }).waitFor();
  assert.equal(
    await page.locator('#detail-link').textContent(),
    '#25 · Renamed fixture issue 25 ↗',
  );
  await expect(page.locator('[data-issue="25"]')).toContainText('Blocked by #80');
  await expect(page.locator('#info .sheet-status')).toHaveText('Blocked · Human review');
  assert.equal(await page.locator('[data-issue="30"]').count(), 0);
  assert.equal(await page.locator('[data-issue="31"]').count(), 1);
  assert.equal(await page.locator('[data-from="24"][data-to="25"]').count(), 0);
  assert.equal(await page.locator('[data-from="23"][data-to="25"]').count(), 1);
  assert.equal(await page.evaluate(() => scrollY), y);
  assert.equal(
    await page
      .locator('#info')
      .getByText(/#80 Fixture issue 80/)
      .count(),
    1,
  );
  assert.equal(
    await page
      .locator('#info')
      .getByText(/Human approval after blockers clear/)
      .count(),
    1,
  );
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[data-issue="25"]:focus').count(), 1);
  assert.equal(await page.locator('#info').isVisible(), false);

  await page.setViewportSize({ width: 375, height: 812 });
  await page.locator('[data-issue="31"]').click();
  assert.equal(await page.locator('#info').getByText('Draft · Checks running').count(), 1);
  assert.equal(await page.locator('.links').isVisible(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
  await page.locator('#detail-toggle').click();
  await page.locator('#info').getByText('No approval required').click();
  assert.equal(await page.locator('#info').isVisible(), true);
  await page.locator('header h1').click();
  assert.equal(await page.locator('#info').isVisible(), false);

  const second = await browser.newPage({ viewport: { width: 800, height: 650 } });
  await second.goto(origin);
  await second.getByRole('link', { name: 'example/other #282' }).click();
  await second.locator('[data-issue="60"]').waitFor();
  assert.equal(await second.locator('.node').count(), 1);
  assert.equal(await second.locator('#info').isVisible(), false);
  await second.close();

  fail = true;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await page.clock.fastForward(60000);
  await page.getByText(/GitHub refresh failed.*Saved snapshot/).waitFor();
  assert.equal(await page.locator('[data-issue="31"]').count(), 1);
  assert.deepEqual(failures, []);
});

test('given the add-roadmap form, when a URL is submitted, then errors keep the board and success opens a shared tab', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-registration-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const initial = 'https://github.com/example/demo/issues/285';
  const added = 'https://github.com/octo/other/issues/42';
  const server = service({
    roadmaps: [initial],
    cacheDir: dir,
    read: async ({ number, path }) => ({
      number, path, title: 'Roadmap ' + number, issues: [], external: [],
    }),
    lookupIssue: async ({ repository }) => ({
      nameWithOwner: repository, visibility: 'PUBLIC', issueOrPullRequest: { __typename: 'Issue' },
    }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const origin = 'http://localhost:' + server.address().port;
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(10000);
  await page.goto(origin);
  await page.getByRole('heading', { name: 'Roadmap 285' }).waitFor();
  const dialog = page.getByRole('dialog', { name: 'Add roadmap' });
  const nav = page.getByRole('navigation', { name: 'Tracked roadmaps' });
  const open = () => page.getByRole('button', { name: 'Add roadmap' }).click();
  const submit = async (url) => {
    await dialog.getByLabel('GitHub issue URL').fill(url);
    await dialog.getByRole('button', { name: 'Add roadmap' }).click();
  };

  await open();
  assert.equal(await dialog.getByLabel('GitHub issue URL').evaluate((input) => input === document.activeElement), true);
  await submit('https://github.com/octo/other/pull/42');
  await dialog.getByRole('alert').getByText(/pull request URL/).waitFor();
  assert.equal(page.url(), origin + '/');
  assert.equal(await page.locator('#roadmaps a').count(), 1);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('heading', { name: 'Roadmap 285' }).waitFor();

  await open();
  await submit('https://github.com/Octo/Other/issues/42/');
  await page.getByRole('heading', { name: 'Roadmap 42' }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('roadmap'), added);
  await nav.getByRole('link', { name: 'octo/other #42', current: 'page' }).waitFor();
  await page.reload();
  await nav.getByRole('link', { name: 'octo/other #42', current: 'page' }).waitFor();

  await open();
  await submit(initial);
  await nav.getByRole('link', { name: 'example/demo #285', current: 'page' }).waitFor();
  await page.getByRole('heading', { name: 'Roadmap 285' }).waitFor();
  assert.equal(await nav.getByRole('link').count(), 2);
});

test('the add-roadmap dialog browses issue pages before registering a selection', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-browse-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const initial = 'https://github.com/example/demo/issues/285';
  const target = 'https://github.com/octo/other/issues/42';
  const registered = [];
  let releaseSlowBrowse;
  const slowBrowse = new Promise((resolve) => { releaseSlowBrowse = resolve; });
  t.after(releaseSlowBrowse);
  let releaseStaleBrowse;
  const staleBrowse = new Promise((resolve) => { releaseStaleBrowse = resolve; });
  t.after(releaseStaleBrowse);
  const server = service({
    roadmaps: [initial],
    cacheDir: dir,
    read: async ({ number, path }) => ({
      number, path, title: 'Roadmap ' + number, issues: [], external: [],
    }),
    lookupIssue: async ({ number, repository }) => {
      registered.push({ number, repository });
      return { nameWithOwner: repository, visibility: 'PUBLIC', issueOrPullRequest: { __typename: 'Issue' } };
    },
    listRepositoryIssues: async ({ repository }, cursor) => {
      if (repository === 'octo/slow') await slowBrowse;
      if (repository === 'octo/stale') await staleBrowse;
      if (repository === 'octo/unavailable') return null;
      const nodes = repository === 'octo/empty' ? [] : cursor ?
        [{ number: 42, title: 'Pick this roadmap', state: 'CLOSED' }] :
        [{ number: 51, title: 'Newest issue', state: 'OPEN' }];
      const next = repository === 'octo/other' && !cursor;
      return { nameWithOwner: repository, visibility: 'PUBLIC', issues: {
        nodes, pageInfo: { hasNextPage: next, endCursor: next ? 'next-page' : null },
      } };
    },
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const origin = 'http://localhost:' + server.address().port;
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(10000);
  await page.goto(origin);
  await page.getByRole('heading', { name: 'Roadmap 285' }).waitFor();
  const dialog = page.getByRole('dialog', { name: 'Add roadmap' });
  const open = async () => {
    await page.getByRole('button', { name: 'Add roadmap' }).click();
    await dialog.getByRole('button', { name: 'Browse repository issues' }).click();
  };
  const repositoryInput = dialog.getByLabel('GitHub repository URL');
  const browseButton = dialog.getByRole('button', { name: 'Browse issues' });
  const browse = async (url) => {
    await repositoryInput.fill(url);
    await browseButton.click();
  };

  await open();
  await browse('https://github.com/octo/slow');
  await dialog.getByText('Loading repository issues…').waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  releaseSlowBrowse();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(registered, []);
  assert.equal(page.url(), origin + '/');

  await open();
  const staleRepository = 'https://github.com/octo/stale';
  await browse(staleRepository);
  await dialog.getByText('Loading repository issues…').waitFor();
  const cancelledRequest = page.waitForEvent('requestfailed', (request) =>
    new URL(request.url()).searchParams.get('repository') === staleRepository,
  );
  const emptyRepository = 'https://github.com/octo/empty';
  await repositoryInput.fill(emptyRepository);
  assert.equal(await repositoryInput.inputValue(), emptyRepository);
  assert.equal(await browseButton.isEnabled(), true);
  assert.equal(await dialog.locator('#repository-status').textContent(), '');
  await cancelledRequest;
  releaseStaleBrowse();

  await browse('https://example.com/octo/other');
  await dialog.getByRole('alert').getByText(/Paste a GitHub repository URL/).waitFor();
  await browse('https://github.com/octo/unavailable');
  await dialog.getByRole('alert').getByText(/Repository unavailable/).waitFor();
  await browse(emptyRepository);
  await dialog.getByText('This repository has no issues.').waitFor();
  const otherRepository = 'https://github.com/octo/other';
  const firstIssue = dialog.getByRole('button', { name: '#51 Newest issue · Open' });
  const loadMore = dialog.getByRole('button', { name: 'Load more issues' });
  await browse(otherRepository);
  await firstIssue.waitFor();
  await loadMore.waitFor();
  await repositoryInput.fill(emptyRepository);
  assert.equal(await repositoryInput.inputValue(), emptyRepository);
  assert.equal(await firstIssue.count(), 0);
  assert.equal(await loadMore.isVisible(), false);
  assert.equal(await dialog.locator('#repository-status').textContent(), '');
  assert.deepEqual(registered, []);

  await browse(otherRepository);
  await firstIssue.waitFor();
  await loadMore.click();
  const selectedIssue = dialog.getByRole('button', { name: '#42 Pick this roadmap · Closed' });
  await selectedIssue.waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Load more issues' }).isVisible(), false);
  assert.equal(await page.locator('#roadmaps a').count(), 1);
  assert.deepEqual(registered, []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);

  await selectedIssue.click();
  await page.getByRole('heading', { name: 'Roadmap 42' }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('roadmap'), target);
  await page.getByRole('link', { name: 'octo/other #42', current: 'page' }).waitFor();
  assert.deepEqual(registered, [{ number: 42, repository: 'octo/other' }]);
});

test('Codex settings let an operator save, reload, and reset independent defaults', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'tracker-browser-codex-settings-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285'], cacheDir: dir,
    read: async ({ number, path }) => ({ number, path, issues: [makeIssue(1)], external: [] }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  let defaults = { model: null, reasoningEffort: 'high' };
  const demo = { model: 'demo-model', displayName: 'Demo Model' };
  const gate = Promise.withResolvers();
  let models = [demo];
  let requests = 0;
  await page.route('**/codex-models', async (route) => {
    requests++;
    await gate.promise;
    if (!models) return route.fulfill({ status: 503, json: {} });
    return route.fulfill({ json: { models } });
  });
  let allowed = true;
  await page.route('**/codex-settings', async (route) => {
    if (!allowed) return route.fulfill({ status: 403, json: { error: 'Not authorized' } });
    if (route.request().method() === 'POST') defaults = route.request().postDataJSON();
    return route.fulfill({ json: defaults });
  });
  await page.goto('http://localhost:' + server.address().port);
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  const model = dialog.getByLabel('Default model');
  const effort = dialog.getByLabel('Default reasoning effort');
  const open = () => page.getByRole('button', { name: 'Settings' }).click();
  const saved = dialog.getByText('Codex defaults saved.');

  await open();
  await expect(dialog.getByText('Loading Codex models…')).toBeVisible();
  await expect(model).toBeDisabled();
  gate.resolve();
  await expect(model).toBeEnabled();
  await expect(model.locator('option')).toHaveText(['Inherit from Codex', demo.displayName]);
  await expect(model).toHaveValue('');
  await expect(effort).toHaveValue('high');
  await model.selectOption({ label: demo.displayName });
  await effort.selectOption('');
  await dialog.getByRole('button', { name: 'Save Codex defaults' }).click();
  await expect(saved).toBeVisible();
  assert.deepEqual(defaults, { model: 'demo-model', reasoningEffort: null });

  await page.reload();
  await open();
  await expect(model).toBeEnabled();
  await expect(model).toHaveValue('demo-model');
  await expect(effort).toHaveValue('');

  models = null;
  await dialog.getByRole('button', { name: 'Close' }).click();
  await open();
  const retry = dialog.getByRole('button', { name: 'Retry loading models' });
  await expect(dialog.getByText('Could not load Codex models.')).toBeVisible();
  await expect(model).toHaveValue('demo-model');
  await effort.selectOption('medium');
  await dialog.getByRole('button', { name: 'Save Codex defaults' }).click();
  await expect(saved).toBeVisible();
  assert.deepEqual(defaults, { model: 'demo-model', reasoningEffort: 'medium' });

  models = [];
  await retry.click();
  await expect(dialog.getByText('Codex returned no available models.')).toBeVisible();
  await expect(model).toHaveValue('demo-model');
  models = [{ model: 'other', displayName: 'Another model' }];
  await retry.click();
  await expect(dialog.getByText('The saved model is no longer listed.')).toBeVisible();
  await expect(model).toHaveValue('demo-model');
  await effort.selectOption('low');
  await dialog.getByRole('button', { name: 'Save Codex defaults' }).click();
  await expect(effort).toBeEnabled();
  assert.deepEqual(defaults, { model: 'demo-model', reasoningEffort: 'low' });

  await model.selectOption('');
  models = [demo];
  await retry.click();
  await expect(model.locator('option')).toHaveText(['Inherit from Codex', demo.displayName]);
  await expect(model).toHaveValue('');
  await expect(retry).toBeHidden();
  await dialog.getByRole('button', { name: 'Save Codex defaults' }).click();
  await expect(model).toBeEnabled();
  assert.deepEqual(defaults, { model: null, reasoningEffort: 'low' });
  await dialog.getByRole('button', { name: 'Reset Codex defaults' }).click();
  await expect(model).toHaveValue('');
  await expect(saved).toBeVisible();
  assert.deepEqual(defaults, { model: null, reasoningEffort: null });

  await dialog.getByRole('button', { name: 'Close' }).click();
  const authorizedRequests = requests;
  allowed = false;
  await open();
  await expect(dialog.getByLabel('Default maximum issues per wave')).toBeEnabled();
  await expect(model).toBeHidden();
  assert.equal(requests, authorizedRequests);
});

test('given settings, when the wave limit changes, then scheduled and held cards follow the effective value', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-settings-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const ready = Array.from({ length: 8 }, (_, i) => makeIssue(i + 1));
  const held = Array.from({ length: 8 }, (_, i) => makeIssue(11 + i, [11 + ((i + 1) % 8)]));
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285', 'https://github.com/example/other/issues/282'],
    cacheDir: dir,
    read: async ({ number, path }) => ({
      number, path, title: 'Roadmap ' + number, issues: [...ready, makeIssue(9, [1, 8]), ...held], external: [],
    }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const origin = 'http://localhost:' + server.address().port;
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10000);
  await page.goto(origin);
  await page.getByText('3 waves · 17 issues · Max 5 per wave').waitFor();

  const other = await browser.newPage();
  other.setDefaultTimeout(10000);
  await other.clock.install();
  await other.goto(origin + '/?' + new URLSearchParams({ roadmap: 'https://github.com/example/other/issues/282' }));
  await other.getByText('3 waves · 17 issues · Max 5 per wave').waitFor();

  const panel = page.getByRole('dialog', { name: 'Settings' });
  const openSettings = () => page.getByRole('button', { name: 'Settings' }).click();
  const closeSettings = () => panel.getByRole('button', { name: 'Close' }).click();
  const defaultInput = panel.getByLabel('Default maximum issues per wave');
  const overrideInput = panel.getByLabel('Roadmap maximum issues per wave');
  const clear = panel.getByRole('button', { name: 'Clear override' });
  const firstWave = page.locator('[data-wave="1"] .node');
  const heldRows = page.locator('[data-wave="unscheduled"]');

  await openSettings();
  await panel.getByText('Inherited from tracker default (5).').waitFor();
  assert.equal(await defaultInput.inputValue(), '5');
  assert.equal(await clear.isDisabled(), true);
  await expect(clear).toHaveCSS('color', 'rgb(167, 169, 183)');
  await overrideInput.fill('8');
  await panel.getByRole('button', { name: 'Save override' }).click();
  await panel.getByText('Roadmap override in use (8).').waitFor();
  await expect(clear).toHaveCSS('color', 'rgb(243, 140, 140)');
  await closeSettings();
  await page.getByText('2 waves · 17 issues · Max 8 per wave').waitFor();
  assert.equal(await firstWave.count(), 8);
  assert.equal(await heldRows.count(), 1);
  assert.equal(await heldRows.locator('.node').count(), 8);
  assert.equal(await page.locator('[data-from="1"][data-to="9"]').count(), 1);
  assert.equal(await page.locator('[data-from="8"][data-to="9"]').count(), 1);

  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    for (const cards of [firstWave, heldRows.locator('.node')]) {
      const distinct = await cards.evaluateAll((nodes) => {
        const boxes = nodes.map((node) => node.getBoundingClientRect());
        return boxes.every((a, i) => a.width > 0 && boxes.slice(i + 1).every((b) =>
          a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top,
        ));
      });
      assert.equal(distinct, true);
    }
  }

  await page.reload();
  await page.getByText('2 waves · 17 issues · Max 8 per wave').waitFor();
  await openSettings();
  await panel.getByText('Roadmap override in use (8).').waitFor();
  assert.equal(await overrideInput.inputValue(), '8');
  await defaultInput.fill('3');
  await panel.getByRole('button', { name: 'Save default' }).click();
  await panel.getByText('Settings saved.').waitFor();
  assert.equal(await overrideInput.inputValue(), '8');
  await closeSettings();
  await page.getByText('2 waves · 17 issues · Max 8 per wave').waitFor();

  const poll = other.waitForResponse((response) => new URL(response.url()).searchParams.has('version'));
  await other.clock.fastForward(60000);
  const unchanged = await (await poll).json();
  assert.equal(unchanged.roadmap, undefined);
  assert.equal(unchanged.waveLimit, 3);
  await other.getByText('4 waves · 17 issues · Max 3 per wave').waitFor();

  await openSettings();
  await clear.click();
  await panel.getByText('Inherited from tracker default (3).').waitFor();
  assert.equal(await overrideInput.inputValue(), '');
  await closeSettings();
  await page.getByText('4 waves · 17 issues · Max 3 per wave').waitFor();
  assert.equal(await firstWave.count(), 3);
  assert.equal(await heldRows.count(), 3);
});

test('cards summarize outstanding blockers and details link every blocker', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-blockers-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const repository = 'integration-platform-team/compatibility-and-release-validation-tools';
  const external = makeIssue(80, [], {
    id: repository + '#80',
    path: '/' + repository + '/issues/80',
    title: 'Run compatibility checks on the deployment artifacts before the next release',
  });
  let resolved = false;
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285'],
    cacheDir: dir,
    refreshInterval: 1000,
    read: async ({ number, path }) => {
      const blockerStatus = resolved ? 'done' : 'todo';
      return {
        number, path, title: 'Fixture roadmap',
        issues: [
          makeIssue(1, [], { status: blockerStatus }),
          makeIssue(2, [1], { status: 'done' }),
          makeIssue(3, [], { status: 'done', reviewRequired: !resolved }),
          makeIssue(4, [2, external.id, 3, 5]),
          makeIssue(5, [], { status: blockerStatus }),
          makeIssue(6, [7]),
          makeIssue(7, [6]),
          makeIssue(8, [6]),
          makeIssue(9, [5], { cancelled: true }),
        ],
        external: [{ ...external, status: blockerStatus }],
      };
    },
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.setDefaultTimeout(10000);
  await page.clock.install();
  await page.goto('http://localhost:' + server.address().port);

  const card = page.locator('[data-issue="4"]');
  const summaryText = 'Blocked by ' + external.id + ' · #3 (approval) · #5 · 1 more';
  const summary = card.getByText(summaryText);
  await summary.waitFor();
  assert.ok((await card.getAttribute('aria-label')).includes(summaryText));
  assert.equal(await page.locator('[data-issue="6"]').getByText('Dependency cycle').isVisible(), true);
  assert.equal(await page.locator('[data-issue="8"]').getByText('Depends on a cycle').isVisible(), true);
  assert.equal(await page.locator('[data-issue="9"]').getByText('Closed without completion').isVisible(), true);
  assert.equal(await page.locator('[data-issue="9"]').getByText(/Blocked by/).count(), 0);

  await page.setViewportSize({ width: 375, height: 812 });
  assert.equal(await summary.isVisible(), true);
  assert.equal(await card.getByText('After #2').isVisible(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
  await card.focus();
  await page.keyboard.press('Enter');
  const detail = page.locator('#info');
  const links = detail.locator('.refs').filter({ has: page.getByText('Blocked by', { exact: true }) });
  const externalLink = external.id + ' ' + external.title;
  assert.deepEqual(await links.getByRole('link').allTextContents(), [
    externalLink + ' · Outstanding',
    '#3 Fixture issue 3 · Approval outstanding',
    '#5 Fixture issue 5',
    '#1 Fixture issue 1',
  ]);
  assert.equal(await links.getByRole('link').first().getAttribute('href'), 'https://github.com' + external.path);
  assert.equal(await detail.evaluate((node) => node.scrollWidth), await detail.evaluate((node) => node.clientWidth));
  assert.equal(await detail.getByRole('link', { name: /#2 Fixture issue 2/ }).count(), 1);

  resolved = true;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await page.clock.fastForward(60000);
  await summary.waitFor({ state: 'hidden' });
  assert.equal(await links.count(), 0);
  assert.equal(await detail.getByRole('link', { name: externalLink }).count(), 1);
});

test('PR cards show accessible stage and check indicators for the primary open PR', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-pr-indicators-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const pull = (number, stage, ci) => ({
    number, path: '/example/demo/pull/' + number, stage, ci, head: 'a'.repeat(40), base: 'main',
  });
  let primary = pull(72, 'Draft', 'PENDING');
  const secondary = pull(71, 'In review', 'FAILURE');
  const withPulls = (number, ...open) => makeIssue(number, [], { status: 'pr', open, pull: open[0] });
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285'],
    cacheDir: dir,
    refreshInterval: 1000,
    read: async ({ number, path }) => ({
      number,
      path,
      title: 'Fixture roadmap',
      issues: [
        withPulls(1, primary, secondary),
        withPulls(2, pull(73, 'In review', 'ERROR')),
        withPulls(3, pull(74, 'In review', 'No checks')),
        withPulls(4, pull(75, 'In review', 'UNRECOGNIZED')),
        withPulls(5, pull(76, 'Draft', 'EXPECTED')),
        makeIssue(6, [], { status: 'done', pull: primary }),
        withPulls(7, pull(79, 'Draft', 'PENDING'), pull(78, 'In review', 'SUCCESS')),
      ],
      external: [],
    }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(10000);
  await page.clock.install();
  await page.goto('http://localhost:' + server.address().port);

  const card = (number) => page.locator(`[data-issue="${number}"]`);
  const primaryCard = card(1);
  const badge = (number, text, tone) =>
    card(number).locator(`.pr-indicator[data-tone="${tone}"]`).filter({ hasText: new RegExp('^' + text + '$') });
  await page.getByRole('button', { name: /^#1\b.*Draft.*Checks running/ }).waitFor();
  for (const [number, text, tone] of [
    [1, 'Draft', 'neutral'], [1, 'Checks running', 'running'],
    [2, 'In review', 'neutral'], [2, 'Checks failed', 'failure'], [3, 'No checks', 'neutral'],
    [4, 'Checks unknown', 'neutral'], [5, 'Checks expected', 'running'],
  ]) assert.equal(await badge(number, text, tone).isVisible(), true, text);
  assert.equal(await card(6).locator('.pr-indicators').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);

  await expect(card(7)).toHaveAccessibleName(/Needs you.*PR #78.*In review.*Checks passed/);
  await expect(card(7)).not.toContainText('Draft');
  await card(7).click();
  await expect(page.locator('#info .pr:visible')).toContainText('PR #78');
  await expect(page.getByRole('link', { name: 'Review PR on GitHub' })).toHaveAttribute('href',
    'https://github.com/example/demo/pull/78');
  await page.keyboard.press('Escape');
  await primaryCard.click();
  await page.locator('#detail-toggle').click();
  const info = page.getByRole('region', { name: 'Issue details' });
  assert.equal(await info.getByRole('link', { name: 'PR #72', exact: true }).count(), 1);
  assert.equal(await info.getByRole('link', { name: 'PR #71', exact: true }).count(), 1);

  const disabled = page.waitForResponse((response) => response.url().endsWith('/pull-request-merges/preview'));
  primary = pull(72, 'In review', 'SUCCESS');
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await page.clock.fastForward(60000);
  await page.getByRole('button', { name: /^#1\b.*In review.*Checks passed/ }).waitFor();
  assert.equal(await badge(1, 'In review', 'neutral').isVisible(), true);
  assert.equal(await badge(1, 'Checks passed', 'success').isVisible(), true);
  assert.equal((await disabled).status(), 404);
  assert.equal(await info.getByRole('button', { name: /^Merge PR/ }).count(), 0);
  assert.equal(await info.getByRole('link', { name: 'PR #71', exact: true }).count(), 1);
});

test('workflow actions highlight the next step on desktop and mobile', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-actions-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const pull = { number: 50, path: '/example/demo/pull/50', head: 'a'.repeat(40),
    base: 'main', stage: 'In review', ci: 'SUCCESS' };
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285'],
    cacheDir: dir,
    read: async ({ number, path }) => ({
      number, path, title: 'Fixture roadmap', external: [],
      issues: [
        makeIssue(1, [], { status: 'pr', open: [pull], pull }),
        makeIssue(2),
        makeIssue(3, [], { status: 'pr', open: [{ ...pull, ci: 'FAILURE' }] }),
      ],
    }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const width of [1280, 375]) {
    const page = await browser.newPage({
      viewport: { width, height: 812 }, hasTouch: width === 375,
      reducedMotion: width === 375 ? 'reduce' : 'no-preference',
    });
    page.setDefaultTimeout(10000);
    const pending = Promise.withResolvers();
    t.after(pending.resolve);
    let merges = 0;
    await page.route('**/pull-request-merges/preview', (route) => route.fulfill({
      json: { ...route.request().postDataJSON(), title: 'Review ' + 'x'.repeat(70), methods: ['merge'] },
    }));
    await page.route('**/pull-request-merges', async (route) => {
      merges++;
      await pending.promise;
      await route.fulfill({ status: 403, json: { code: 'unauthorized', error: 'Access expired.' } });
    });
    await page.route('**/codex-runs?*', (route) => route.fulfill({ json: { available: true } }));
    await page.route('**/codex-issue-settings?*', (route) => route.fulfill({
      json: { effective: {}, trackerDefault: {}, override: {} },
    }));
    await page.goto('http://localhost:' + server.address().port);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const primary = async (control) => {
      await expect(control).toBeEnabled();
      await expect(control).toHaveCSS('background-color', 'rgb(180, 173, 255)');
      await expect(control).toHaveCSS('color', 'rgb(16, 17, 21)');
      await expect(control.locator('svg[aria-hidden="true"]')).toHaveCSS('width', '16px');
      assert.ok((await control.boundingBox()).height >= 44);
    };
    const start = button('Start with Codex');
    await page.locator('[data-issue="3"]').press('Enter');
    await expect(page.locator('#info .pr')).toContainText('Checks failed');
    await expect(page.getByRole('button', { name: /^Merge PR/ })).toHaveCount(0);
    await primary(page.getByRole('link', { name: 'View PR on GitHub' }));
    await page.keyboard.press('Escape');
    await page.locator('[data-issue="1"]').press('Enter');
    const merge = button('Merge PR · example/demo PR #50');
    await primary(merge);
    await page.locator('#detail-toggle').click();
    await page.mouse.move(0, 0);
    await expect(start).toHaveCSS('background-color', 'rgb(28, 29, 35)');
    await expect(page.getByRole('link', { name: 'Review PR on GitHub' })).toHaveCSS('background-color', 'rgb(28, 29, 35)');
    await button('Issue settings').click();
    await primary(button('Save overrides'));
    await expect(merge).toHaveCSS('background-color', 'rgb(28, 29, 35)');
    await expect(merge).toBeEnabled();
    await button('Cancel').click();
    await primary(merge);
    await merge.hover();
    await expect(merge).not.toHaveCSS('filter', 'none');
    await merge.press('Enter');
    const confirm = button('Confirm merge');
    await primary(confirm);
    const dialog = page.getByRole('dialog', { name: 'Merge pull request' });
    const cancel = button('Cancel');
    const cleanup = dialog.getByRole('checkbox');
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(cleanup).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(confirm).toBeFocused();
    assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth));
    await page.keyboard.press('Escape');
    await expect(merge).toBeFocused();
    await page.route('**/settings?*', (route) => route.abort(), { times: 1 });
    await merge.press('Enter');
    await expect(dialog.getByRole('alert')).toContainText('Could not load the merge method');
    await expect(confirm).toBeDisabled();
    await cancel.click();
    await merge.press('Enter');
    await expect(confirm).toBeEnabled();
    if (width === 375) {
      for (const viewport of [{ width: 568, height: 320 }, { width: 320, height: 568 }]) {
        await page.setViewportSize(viewport);
        await expect(confirm).toBeInViewport({ ratio: 1 });
        await expect(cancel).toBeInViewport({ ratio: 1 });
        const summary = dialog.locator('.merge-review');
        assert.ok(await summary.evaluate((node) => node.scrollWidth <= node.clientWidth));
        await summary.press('End');
        await expect(dialog.locator('#cleanup-help')).toBeInViewport();
      }
    }
    const bounds = await confirm.boundingBox();
    assert.equal(merges, 0);
    await confirm.click();
    const busy = button('Merging…');
    await expect(busy).toBeDisabled();
    assert.deepEqual(await busy.boundingBox(), bounds);
    await expect(busy).toHaveAttribute('aria-busy', 'true');
    await expect(busy).toHaveCSS('cursor', 'progress');
    assert.equal(await busy.evaluate((node) => getComputedStyle(node, '::before').animationName),
      width === 375 ? 'none' : 'issue-in-progress');
    pending.resolve();
    await expect(page.getByRole('alert')).toHaveText('Access expired.');
    await expect(confirm).toBeDisabled();
    await expect(confirm).toHaveCSS('cursor', 'not-allowed');
    assert.deepEqual(await confirm.boundingBox(), bounds);
    assert.equal(merges, 1);
    await button('Cancel').click();
    await expect(merge).toHaveCount(0);
    await primary(page.getByRole('link', { name: 'Review PR on GitHub' }));
    await page.keyboard.press('Escape');
    await page.locator('[data-issue="2"]').press('Enter');
    await primary(start);
    const shield = page.getByRole('img', { name: 'Full access' });
    await shield.hover();
    await expect(page.getByRole('tooltip')).toHaveText('Full access');
    await start.hover();
    await expect(page.getByRole('tooltip')).toBeHidden();
    await start.focus();
    await page.keyboard.press('Tab');
    await expect(shield).toBeFocused();
    await expect(page.getByRole('tooltip')).toBeVisible();
    assert.equal(await page.locator('#info').evaluate((node) => node.scrollWidth <= node.clientWidth), true);
    await page.close();
  }
});

test('merge results respect board selection, filters, scroll and focus across refreshes', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-merge-context-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const roadmaps = [285, 286].map((number) => 'https://github.com' + path + number);
  const server = service({ roadmaps, cacheDir: dir });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(10000);
  const issues = Array.from({ length: 24 }, (_, index) => {
    const number = index + 1;
    const pull = { number, path: '/example/demo/pull/' + number, head: 'a'.repeat(40),
      base: 'main', stage: 'In review', ci: 'SUCCESS' };
    return makeIssue(number, [], { status: 'pr', open: [pull], pull });
  });
  const refresh = Promise.withResolvers();
  t.after(refresh.resolve);
  await page.route('**/snapshot?*', async (route) => {
    const url = new URL(route.request().url()).searchParams.get('roadmap');
    const number = Number(url.split('/').at(-1));
    if (issues[9].closed) await refresh.promise;
    await route.fulfill({ json: { roadmap: { path: path + number, number, title: 'Board ' + number, issues, external: [] } } });
  });
  await page.route('**/pull-request-merges/preview', (route) => route.fulfill({
    json: { ...route.request().postDataJSON(), methods: ['merge'] },
  }));
  await page.goto('http://localhost:' + server.address().port);
  const card = (number) => page.locator('[data-issue="' + number + '"]');
  const tab = (index) => page.locator('#roadmaps [data-board="' + roadmaps[index] + '"]');
  const info = page.locator('#info');
  const filter = page.locator('#filter-needs');
  const dialog = page.locator('#merge-dialog');
  const submit = async () => {
    await page.locator('[data-merge-pull]').click();
    await page.locator('#confirm-merge').click();
  };
  function checksPending(number) {
    const pending = { ...issues[number - 1].pull, ci: 'PENDING' };
    issues[number - 1] = makeIssue(number, [], { status: 'pr', open: [pending], pull: pending });
  }
  await filter.click();
  await card(7).click();
  await page.locator('[data-merge-pull]').click();
  await page.locator('#cancel-merge').click();
  await expect(page.locator('[data-merge-pull]')).toBeFocused();
  checksPending(7);
  await page.locator('#refresh').evaluate((node) => node.click());
  await expect(card(7)).toBeHidden();
  await expect(page.locator('#detail-link')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(filter).toBeFocused();

  await card(8).click();
  await page.route('**/pull-request-merges', (route) => {
    checksPending(8);
    return route.fulfill({ status: 502, json: { code: 'merge_outcome_unknown', error: 'Unknown outcome' } });
  }, { times: 1 });
  await submit();
  await expect(dialog.getByRole('alert')).toHaveText('Unknown outcome');
  await expect(card(8)).toBeHidden();
  await page.locator('#cancel-merge').click();
  await expect(info).toBeVisible();
  await expect(info.locator('.pr')).toContainText('Checks running');
  await expect(page.locator('#detail-link')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(filter).toBeFocused();
  await expect(filter).toHaveAttribute('aria-pressed', 'true');

  await card(10).click();
  await page.route('**/pull-request-merges', (route) => {
    issues[9] = makeIssue(10, [], { status: 'done', closed: true });
    return route.fulfill({ json: { status: 'merged' } });
  }, { times: 1 });
  const top = await page.evaluate(() => scrollY);
  assert.ok(top > 0);
  await submit();
  await expect(dialog).toBeHidden();
  await expect(info).toBeHidden();
  await expect(card(10)).toBeFocused();
  assert.equal(await page.evaluate(() => scrollY), top);
  refresh.resolve();
  await expect(card(10)).toBeHidden();
  await expect(filter).toBeFocused();
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  assert.equal(await page.evaluate(() => scrollY), top);

  // A background refresh can also hide the card before confirmation returns.
  const confirmed = Promise.withResolvers();
  t.after(confirmed.resolve);
  await page.route('**/pull-request-merges', async (route) => {
    await confirmed.promise;
    await route.fulfill({ json: { status: 'merged' } });
  }, { times: 1 });
  await card(9).click();
  await submit();
  issues[8] = makeIssue(9, [], { status: 'done', closed: true });
  await page.locator('#refresh').evaluate((node) => node.click());
  await expect(card(9)).toBeHidden();
  await expect(info).toBeVisible();
  confirmed.resolve();
  await expect(dialog).toBeHidden();
  await expect(filter).toBeFocused();
  await expect(info).toBeHidden();

  for (const switchTabs of [false, true]) {
    const finish = Promise.withResolvers();
    t.after(finish.resolve);
    await page.route('**/pull-request-merges', async (route) => {
      await finish.promise;
      await route.fulfill({ json: { status: 'already_merged' } });
    }, { times: 1 });
    await card(switchTabs ? 12 : 11).click();
    await submit();
    // Simulate navigation while the modal makes ordinary clicks inert.
    if (switchTabs) await tab(1).evaluate((node) => node.click());
    const other = card(switchTabs ? 12 : 13);
    await other.evaluate((node) => node.click());
    await expect(other).toHaveAttribute('aria-expanded', 'true');
    finish.resolve();
    await expect(dialog).toBeHidden();
    await expect(other).toHaveAttribute('aria-expanded', 'true');
    if (switchTabs) {
      await tab(0).click();
      await expect(info).toBeHidden();
    }
  }
});

test('issue details confirm an exact green pull request and refresh after a merge', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-pr-merge-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const roadmap = 'https://github.com/example/demo/issues/285';
  const repository = { nameWithOwner: 'example/demo', visibility: 'PUBLIC' };
  const firstHead = 'a'.repeat(40);
  const newHead = 'b'.repeat(40);
  const authorization = { userId: 42, login: 'approved-user', token: 'ghu_merge_fixture' };
  let inspections = 0;
  let squashMergeAllowed = true;
  let failNextPreview = false;
  const previews = [];
  const mutations = [];
  let head = firstHead;
  let closed = false;
  const finishRefresh = Promise.withResolvers();
  t.after(finishRefresh.resolve);
  const server = service({
    roadmaps: [roadmap],
    cacheDir: dir,
    refreshInterval: 600000,
    mergePullRequests: true,
    githubAuth: {
      authorizeMerge: async (req) => req.headers.cookie === 'fixture-auth=ok' ? authorization : null,
      isCurrentMergeSession: (_req, session) => session === authorization,
      handle(req, res, url) {
        if (url.pathname !== '/github-auth/status') return false;
        const signedIn = req.headers.cookie === 'fixture-auth=ok';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ available: true, login: signedIn ? authorization.login : null, authorized: signedIn }));
        return true;
      },
    },
    read: async ({ number, path }) => {
      const pulls = [50, 512345678, 52, 53, 54].map((number) => ({
        number, path: '/example/demo/pull/' + number, head: number === 512345678 ? head : firstHead, base: 'main',
        stage: number === 52 ? 'Draft' : 'In review', ci: number === 53 ? 'PENDING' : 'SUCCESS',
      }));
      if (closed) await finishRefresh.promise;
      const issue = closed ? makeIssue(10, [], { status: 'done', pull: pulls[1] }) :
        makeIssue(10, [], { status: 'pr', open: pulls, pull: pulls[0] });
      return { number, path, title: 'Fixture roadmap', issues: [issue], external: [] };
    },
    githubMergeFetch: async (url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer ' + authorization.token);
      if (url === 'https://api.github.com/graphql') {
        const { number, ref } = JSON.parse(options.body).variables;
        assert.equal(options.method, 'POST');
        if (ref) {
          assert.equal(ref, 'refs/heads/task');
          if (++inspections === 1) return new Response(null, { status: 503 });
          return Response.json({ data: { node: { ...repository, defaultBranchRef: { name: 'main' }, ref: null } } });
        }
        if (failNextPreview) {
          failNextPreview = false;
          return new Response(null, { status: 503 });
        }
        previews.push(number);
        const oid = number === 512345678 ? head : firstHead;
        const pullRequest = {
          number, title: 'Improve issue links', state: 'OPEN', isDraft: false, headRefOid: oid, baseRefName: 'main',
          headRepository: { ...repository, id: 'repo' }, headRefName: 'task',
          baseRepository: repository, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
          reviewDecision: number === 54 ? 'REVIEW_REQUIRED' : null,
          statusCheckRollup: { state: 'SUCCESS', commit: { oid }, contexts: { totalCount: 2 } },
          closingIssuesReferences: {
            pageInfo: { hasNextPage: false },
            nodes: [{ number: 10, repository, parent: { number: 285, repository } }],
          },
        };
        return Response.json({ data: { repository: {
          ...repository, defaultBranchRef: { name: 'main' }, squashMergeAllowed, pullRequest,
        } } });
      }
      assert.equal(options.method, 'PUT');
      mutations.push({ url, ...JSON.parse(options.body) });
      closed = true;
      return Response.json({ merged: true, sha: 'c'.repeat(40) });
    },
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const origin = 'http://localhost:' + server.address().port;
  const card = page.locator('[data-issue="10"]');
  const actions = page.getByRole('button', { name: /^Merge PR/ });
  const selected = page.getByRole('button', { name: /^Merge PR.*#512345678$/ });
  const dialog = page.getByRole('dialog', { name: 'Merge pull request' });

  const anonymous = await browser.newPage();
  anonymous.setDefaultTimeout(10000);
  await anonymous.goto(origin);
  const denied = anonymous.waitForResponse((response) => response.url().endsWith('/pull-request-merges/preview'));
  await anonymous.locator('[data-issue="10"]').click();
  assert.equal((await denied).status(), 403);
  assert.equal(await anonymous.getByRole('button', { name: /^Merge PR/ }).count(), 0);
  assert.deepEqual(previews, []);
  const firstRow = anonymous.locator('.pr').first();
  await expect(firstRow).toContainText('Check GitHub sign-in');
  await expect(anonymous.locator('.pr .warning')).toHaveCount(3);
  await anonymous.context().addCookies([{ name: 'fixture-auth', value: 'ok', url: origin }]);
  failNextPreview = true;
  await firstRow.getByRole('button', { name: 'Retry merge check' }).click();
  await expect(firstRow.getByRole('button', { name: /^Merge PR/ })).toBeVisible();
  await anonymous.close();
  previews.length = 0;

  await page.context().addCookies([{ name: 'fixture-auth', value: 'ok', url: origin }]);
  await page.goto(origin);
  const checkedReview = page.waitForResponse((response) => {
    if (!response.url().endsWith('/pull-request-merges/preview')) return false;
    const { pullRequest } = response.request().postDataJSON();
    return pullRequest.endsWith('/54');
  });
  await card.click();
  await page.locator('#detail-toggle').click();
  assert.equal((await checkedReview).status(), 409);
  await expect(actions).toHaveCount(2);
  await expect(page.getByText('GitHub requires approval before merging.')).toBeVisible();
  assert.deepEqual(previews, [50, 512345678, 54]);
  assert.deepEqual(mutations, []);

  await selected.click();
  await expect(dialog.getByRole('link')).toHaveAttribute('href', 'https://github.com/example/demo/pull/512345678');
  await expect(dialog.getByRole('link')).toHaveText('Improve issue links #512345678');
  await expect(dialog.getByText('example/demo', { exact: true })).toBeVisible();
  await expect(dialog.getByText('main', { exact: true })).toBeVisible();
  await expect(dialog.getByText(firstHead, { exact: true })).toBeVisible();
  await expect(dialog.getByRole('combobox')).toHaveCount(0);
  const confirm = dialog.getByRole('button', { name: 'Confirm merge' });
  await expect(dialog.getByRole('alert')).toHaveText(/Merge commit.*Settings → Pull requests/);
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(selected).toBeFocused();
  await page.locator('#open-settings').click();
  const method = page.getByRole('combobox', { name: 'Default merge method' });
  await expect(method).toHaveValue('merge');
  assert.deepEqual(await method.locator('option').allTextContents(), ['Merge commit', 'Squash and merge', 'Rebase and merge']);
  await method.selectOption('squash');
  await page.getByRole('button', { name: 'Save merge method' }).click();
  await page.getByText('Settings saved.').waitFor();
  await page.reload();
  await page.locator('#open-settings').click();
  await expect(method).toHaveValue('squash');
  await page.locator('#close-settings').click();
  await selected.click();
  const cleanup = dialog.getByRole('checkbox', { name: 'Clean up after merge' });
  await expect(cleanup).toBeEnabled();
  await expect(cleanup).not.toBeChecked();
  await cleanup.check();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  assert.deepEqual(mutations, []);

  await selected.click();
  await expect(cleanup).toBeEnabled();
  await expect(cleanup).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page.locator('#open-settings').click();
  const preference = page.getByLabel('Clean up after merge by default');
  await expect(preference).toBeEnabled();
  await expect(preference).not.toBeChecked();
  await preference.check();
  await page.getByRole('button', { name: 'Save cleanup preference' }).click();
  await page.getByText('Settings saved.').waitFor();
  await page.locator('#close-settings').click();

  await selected.click();
  await expect(cleanup).toBeChecked();
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 568, height: 320 });
  const reminder = dialog.getByText(/Cleanup on.*Uncommitted and ignored/);
  await expect(dialog.locator('#cleanup-help')).not.toBeInViewport();
  await expect(reminder).toBeInViewport({ ratio: 1 });
  const bounds = await confirm.boundingBox();
  await cleanup.uncheck();
  await expect(reminder).toBeHidden();
  assert.deepEqual(await confirm.boundingBox(), bounds);
  await cleanup.check();
  await expect(reminder).toBeInViewport({ ratio: 1 });
  squashMergeAllowed = false;
  await confirm.click();
  await expect(dialog.getByRole('alert')).toHaveText(/Squash and merge.*Settings → Pull requests/);
  await expect(reminder).toBeHidden();
  assert.deepEqual(await confirm.boundingBox(), bounds);
  await page.setViewportSize(viewport);
  await expect(confirm).toBeDisabled();
  assert.deepEqual(mutations, []);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  squashMergeAllowed = true;
  await selected.click();
  await expect(cleanup).toBeEnabled();
  await cleanup.uncheck();
  head = newHead;
  const refreshed = page.waitForResponse((response) => {
    if (!response.url().endsWith('/pull-request-merges/preview')) return false;
    const target = response.request().postDataJSON();
    return target.pullRequest.endsWith('/512345678') && target.head === newHead && response.ok();
  });
  const stale = page.waitForRequest('**/pull-request-merges');
  await confirm.click();
  assert.equal((await stale).postDataJSON().cleanup, false);
  await expect(dialog.getByRole('alert')).toHaveText(/pull request head has changed/);
  await expect(confirm).toBeDisabled();
  assert.deepEqual(mutations, []);
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await refreshed;
  await selected.click();
  await expect(dialog.getByText(newHead, { exact: true })).toBeVisible();
  await expect(cleanup).toBeChecked();
  const boardTop = () => page.locator('#content').evaluate((node) => node.offsetTop);
  const before = await boardTop();
  await confirm.click();
  const toast = page.locator('#merge-status button');
  await expect(toast).toContainText('PR #512345678 merged.');
  await expect(toast).toContainText('Check cleanup');
  await expect(dialog).toBeHidden();
  await expect(page.locator('#info')).toBeHidden();
  await expect(card).toBeFocused();
  await expect(card).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#merge-status')).toHaveAttribute('role', 'status');
  await expect(selected).toHaveCount(0);
  assert.equal(await boardTop(), before);

  const ring = toast.locator('circle');
  const playState = () => ring.evaluate((node) => node.getAnimations()[0].playState);
  await expect.poll(() => ring.evaluate((node) => parseFloat(getComputedStyle(node).strokeDashoffset))).toBeGreaterThan(0);
  // Slow both animations so the layout checks are independent of runner speed.
  await toast.evaluate((node) => {
    for (const animation of node.getAnimations({ subtree: true })) animation.playbackRate = 0.1;
  });
  await toast.hover();
  await expect.poll(playState).toBe('paused');
  await toast.focus();
  await page.mouse.move(0, 0);
  await expect.poll(playState).toBe('paused');
  await toast.press('Enter');
  const results = page.getByRole('dialog', { name: 'Merge results' });
  await expect(results).toContainText('Remote branch · Could not confirm branch deletion.');
  await expect(results).toContainText('Worktree · Skipped');
  await expect(results).toContainText('Codex chat · Skipped');
  await page.keyboard.press('Escape');
  await expect(toast).toBeFocused();
  await page.keyboard.press('Tab');
  await expect.poll(playState).toBe('running');

  // A second merge finishes before the first toast expires.
  await page.route('**/pull-request-merges', (route) => route.fulfill({ json: { status: 'already_merged' } }));
  await card.click();
  await page.getByRole('button', { name: /^Merge PR.*#50$/ }).click();
  await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#info')).toBeHidden();
  await expect(card).toBeFocused();
  await card.click();
  await expect(actions).toHaveCount(0);
  await expect(toast).toContainText('PR #512345678 merged.');
  for (const [width, height] of [[1280, 720], [320, 568]]) {
    await page.setViewportSize({ width, height });
    const box = await toast.boundingBox();
    assert.ok(await page.locator('#refresh').evaluate((button) => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }));
    assert.ok(box.x >= 0 && box.x + box.width <= width);
    assert.ok(box.y >= (await page.locator('.roadmap-bar').boundingBox()).height);
    assert.ok(box.y + box.height <= (await page.locator('#info').boundingBox()).y);
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(ring).toBeHidden();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(ring).toBeVisible();
  const drift = await toast.evaluate((node) => {
    const timer = node.getAnimations()[0];
    const countdown = node.querySelector('circle').getAnimations()[0];
    return Math.abs(timer.currentTime - countdown.currentTime);
  });
  assert.ok(drift < 1, 'Changing motion preferences keeps the countdown in sync with expiry');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(ring).toBeHidden();
  await toast.evaluate((node) => { node.getAnimations()[0].playbackRate = 10; });
  await expect(toast).toContainText('PR #50 was already merged.', { timeout: 8000 });
  await expect(toast).toHaveCSS('animation-timing-function', 'steps(1)');
  await toast.evaluate((node) => node.getAnimations()[0].finish());
  await expect(toast).toHaveCount(0);
  await page.locator('#open-merges').press('Enter');
  await expect(results).toContainText('PR #50 was already merged.');
  await expect(results).toContainText('PR #512345678 merged.');
  const retry = results.getByRole('button', { name: 'Retry cleanup' });
  await page.route('**/pull-request-merges/cleanup', (route) => route.fulfill({
    status: 409, json: { error: 'Cleanup is busy.' },
  }), { times: 1 });
  await retry.press('Enter');
  await expect(results.locator('[data-tone="failure"]')).toHaveText('Cleanup is busy.');
  await retry.click();
  await expect(results).toContainText('Remote branch · Already deleted.');
  assert.equal(inspections, 2);
  await expect(retry).toHaveCount(0);
  await results.getByRole('button', { name: 'Close' }).click();
  await expect(card).toHaveAttribute('data-s', 'pr');
  finishRefresh.resolve();
  await expect(actions).toHaveCount(0);
  await expect(card).toHaveAttribute('data-s', 'done');
  assert.deepEqual(mutations, [{
    url: 'https://api.github.com/repos/example/demo/pulls/512345678/merge', sha: newHead, merge_method: 'squash',
  }]);
});

test('cards show full GitHub label names and refresh them without losing issue details', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-labels-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const longLabel = 'unusually-long-project-specific-classification';
  const initial = ['bug', 'docs', 'enhancement', 'in-progress', 'custom: review', 'needs triage', longLabel];
  let labels = initial;
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285'],
    cacheDir: dir,
    refreshInterval: 1000,
    read: async ({ number, path }) => ({
      number, path, title: 'Fixture roadmap',
      issues: [makeIssue(1, [], { labels }), makeIssue(2)],
      external: [],
    }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(10000);
  await page.clock.install();
  await page.goto('http://localhost:' + server.address().port);

  const card = page.getByRole('button', { name: /^#1\b/ });
  await expect(card).toHaveAccessibleDescription(initial.join(' '));
  const chips = card.locator('.issue-label');
  assert.deepEqual(await chips.allTextContents(), initial);
  assert.equal(await page.locator('[data-issue="2"] .issue-labels').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
  assert.ok(await chips.evaluateAll((nodes) =>
    nodes.every((node) => node.scrollWidth <= node.clientWidth)));

  await card.focus();
  await page.keyboard.press('Enter');
  const detail = page.getByRole('region', { name: 'Issue details' });
  await page.locator('#detail-toggle').click();
  assert.equal(await detail.getByText(longLabel, { exact: false }).isVisible(), true);

  labels = ['enhancement', 'custom: verified'];
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await page.clock.fastForward(60000);
  await expect(card).toHaveAccessibleDescription(labels.join(' '));
  assert.deepEqual(await chips.allTextContents(), labels);
  assert.equal(await detail.getByText('Labels · enhancement, custom: verified').isVisible(), true);
});

test('release dividers split wave history without duplicating cards or moving dependencies', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-browser-release-waves-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const first = { repository: 'example/demo', tag: 'v1.0.0', publishedAt: '2026-01-01T00:00:00Z' };
  const second = { repository: 'example/other', tag: 'v1.1.0-rc.1', publishedAt: '2026-01-02T00:00:00Z' };
  const later = { repository: 'example/demo', tag: 'v1.2.0', publishedAt: '2026-01-03T00:00:00Z' };
  let title = 'Fixture roadmap';
  const fact = (number, state, release) => ({
    repository: release?.repository ?? 'example/demo', number, state, release,
  });
  let releaseAttributions = {
    1: [fact(12, 'released', second), fact(11, 'released', first)],
    2: [fact(21, 'released', first), fact(22, 'unreleased'), fact(23, 'unknown'), fact(24, 'unmerged')],
    4: [fact(41, 'released', second)],
    5: [fact(51, 'released', first)],
  };
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285'],
    cacheDir: dir,
    refreshInterval: 1000,
    read: async ({ number, path }) => ({
      number, path, title,
      issues: [
        makeIssue(1, [], { closed: true, status: 'done' }),
        makeIssue(2, [], { status: 'done' }),
        makeIssue(3, [], { closed: true, status: 'done' }),
        makeIssue(4, [], { closed: true, status: 'done' }),
        makeIssue(5, [], { status: 'done' }),
        makeIssue(6, [1, 2, 4]),
        makeIssue(7, [6]),
      ],
      external: [], releaseAttributions,
    }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
  page.setDefaultTimeout(10000);
  await page.clock.install();
  await page.goto('http://localhost:' + server.address().port);

  const wave = page.locator('[data-wave="1"]');
  const dividers = wave.locator('.release-divider');
  const group = (index) => wave.locator('.track').nth(index);
  const ids = (track) => track.locator('.node').evaluateAll((nodes) => nodes.map((node) => node.dataset.issue));
  const card = wave.getByRole('button', { name: /^#2\b/ });
  const refresh = async () => {
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await page.clock.fastForward(60000);
  };
  await expect(dividers).toHaveText([
    'Release v1.0.0 · example/demo', 'Release v1.1.0-rc.1 · example/other', 'Remaining work',
  ]);
  assert.equal(await page.getByText('3 waves · 7 issues · Max 5 per wave').count(), 1);
  assert.deepEqual(await page.locator('.wave-divider').allTextContents(), ['Current wave', 'Future waves']);
  assert.equal(await wave.getByRole('heading', { name: 'Wave 01', exact: true }).count(), 1);
  assert.equal(await wave.getByRole('link', { name: 'Release v1.0.0 · example/demo' }).getAttribute('href'),
    'https://github.com/example/demo/releases/tag/v1.0.0');
  assert.deepEqual(await ids(group(0)), []);
  assert.deepEqual(await ids(group(1)), ['1', '4']);
  assert.deepEqual(await ids(group(2)), ['2', '3', '5']);
  await expect(group(0).getByRole('link', { name: 'PR #21 · Released' })).toHaveAttribute('href', 'https://github.com/example/demo/pull/21');
  await expect(group(0).getByRole('link', { name: 'PR #51 · Released' })).toBeVisible();
  await expect(card).toHaveAccessibleName(/PR #22 · Merged · unreleased.*PR #23 · Release unknown.*PR #24 · Not merged/);
  assert.equal(await page.locator('.node').count(), 7);
  const wires = page.locator('.links g[data-from][data-to]');
  assert.deepEqual((await wires.evaluateAll((nodes) => nodes.map((node) => node.dataset.from + '>' + node.dataset.to))).sort(),
    ['1>6', '2>6', '4>6', '6>7']);
  const routed = await page.locator('.links g[data-from="1"][data-to="6"] > path').first().getAttribute('d');
  assert.equal(routed.match(/H/g).length, 2);

  const focusTargets = [
    wave.getByRole('link', { name: 'Release v1.0.0 · example/demo' }),
    group(0).getByRole('link', { name: '#2 · Fixture issue 2' }),
    group(0).getByRole('link', { name: 'PR #21 · Released' }),
  ];
  for (const [index, target] of focusTargets.entries()) {
    await target.focus();
    title = 'Refreshed release board ' + (index + 1);
    await refresh();
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await expect(target).toBeFocused();
  }

  await page.setViewportSize({ width: 375, height: 812 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
  await card.focus();
  await page.keyboard.press('Enter');
  const detail = page.getByRole('region', { name: 'Issue details' });
  await page.locator('#detail-toggle').click();
  await expect(detail.getByText('Released in v1.0.0', { exact: true })).toBeVisible();
  await expect(detail.getByText('Release unknown', { exact: true })).toBeVisible();
  await expect(detail.getByText('Not merged', { exact: true })).toBeVisible();

  const detailPull = detail.getByRole('link', { name: 'PR #22', exact: true });
  await detailPull.focus();
  releaseAttributions = { ...releaseAttributions, 2: [
    fact(21, 'released', first), fact(22, 'released', later), fact(23, 'unknown'), fact(24, 'unmerged'),
  ] };
  await refresh();
  await expect(wave.getByRole('link', { name: 'Release v1.2.0 · example/demo' })).toBeVisible();
  await expect(detail.getByText('Released in v1.2.0', { exact: true })).toBeVisible();
  await expect(detailPull).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(card).toBeFocused();
  assert.equal(await wave.locator('.node').count(), 5);

  releaseAttributions = {};
  await refresh();
  await expect(dividers).toHaveCount(0);
  assert.equal(await wave.locator('.track').count(), 1);
  assert.deepEqual(await ids(group(0)), ['1', '2', '3', '4', '5']);
});

async function codexBrowserIngress(t, dir) {
  const socketPath = join(dir, 'serve.sock');
  const operator = 'owner@example.com';
  let login = operator;
  const proxy = http.createServer((req, res) => {
    const headers = { ...req.headers };
    // Emulate Serve adding the verified login and forwarding the HTTPS origin.
    delete headers['tailscale-user-login'];
    if (login) headers['tailscale-user-login'] = login;
    if (headers.origin === 'http://' + headers.host) headers.origin = 'https://' + headers.host;
    headers['x-forwarded-host'] = headers.host;
    headers['x-forwarded-proto'] = 'https';
    headers.host = 'localhost';
    const upstream = http.request({ socketPath, path: req.url, method: req.method, headers }, (response) => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  await new Promise((resolve) => proxy.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(proxy));
  const host = 'localhost:' + proxy.address().port;
  return { host, socketPath, operator, setLogin: (value) => { login = value; } };
}

test('issue details authorize a Codex start and recover the exact run without relaunching', { timeout: 40000 }, async (t) => {
  const dir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'roadmap-browser-codex-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { host, socketPath, operator } = await codexBrowserIngress(t, dir);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let threadAttempts = 0;
  const app = await appServerFixture(t, dir, {
    threadStarted(_result, _params, reject) {
      if (++threadAttempts === 2) {
        reject();
        return false;
      }
    },
  });
  const server = service({
    host, roadmaps: ['https://github.com/example/demo/issues/285'],
    cacheDir: dir,
    read: async ({ number, path }) => ({
      number, path, title: 'Fixture roadmap',
      issues: [
        makeIssue(1),
        makeIssue(2),
        makeIssue(3, [], { id: 'example/other#3', path: '/example/other/issues/3' }),
        makeIssue(4, [], { closed: true, status: 'done' }),
      ],
      external: [],
    }),
    codex: {
      tailscale: { socketPath, users: [operator] }, appServerSocket: app.socketPath,
      repositories: { 'example/demo': { checkout: dir, base: 'main' } },
    },
    lookupIssue: async ({ repository, number }) => {
      if (number === 1) {
        entered.resolve();
        await release.promise;
      }
      return {
        nameWithOwner: repository, visibility: 'PUBLIC',
        issueOrPullRequest: { __typename: 'Issue', number, state: 'OPEN' },
      };
    },
    codexRuntime: {
      git: async (cwd, [verb, arg]) => {
        if (verb === 'rev-parse') return arg === '--show-toplevel' ? cwd : 'a'.repeat(40);
        if (verb === 'remote') return 'https://github.com/example/demo.git';
        if (verb === 'ls-tree') return '100644 blob fixture';
        return '';
      },

    },
  });
  await server.listenTailscale();
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(10000);
  const requests = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/codex-runs')
      requests.push({ body: req.postDataJSON(), authorization: req.headers().authorization });
  });
  await page.goto('http://' + host);
  const detail = page.getByRole('region', { name: 'Issue details' });
  const start = detail.getByRole('button', { name: 'Start with Codex' });
  const feedback = detail.getByRole('status');
  const openCard = (id) => page.locator('[data-issue="' + id + '"]').press('Enter');

  const unavailable = page.waitForResponse((response) =>
    new URL(response.url()).searchParams.get('issue') === 'https://github.com/example/other/issues/3');
  await openCard('example/other#3');
  assert.deepEqual(await (await unavailable).json(), { available: false });
  await expect(start).toBeHidden();
  await openCard(4);
  await expect(start).toBeHidden();

  await openCard(1);
  await start.press('Enter');
  await start.evaluate((button) => button.click());
  await expect(detail.getByRole('button', { name: /Confirm start|Check run/ })).toHaveCount(0);
  await expect(feedback).toHaveText('Codex is starting…');
  await entered.promise;
  await expect(start).toHaveAttribute('aria-busy', 'true');
  await openCard(2);
  await expect(start).toBeEnabled();
  await openCard(1);
  await expect(feedback).toHaveText('Codex is starting…');
  await expect(start).toBeDisabled();
  await expect(start).toHaveAttribute('aria-busy', 'true');
  await openCard(2);
  release.resolve();
  await expect.poll(() => app.turns.length).toBe(1);
  await expect(detail.getByRole('link', { name: /Fixture issue 2/ })).toBeVisible();
  await expect(feedback).toBeHidden();

  await openCard(1);
  await expect(feedback).toContainText('Codex is already running');
  const running = await feedback.textContent();
  assert.match(running, /· Run [a-f0-9-]{36} · Desktop chat: Roadmap Tracker · example\/demo#1 · [a-f0-9]{8}$/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.issue, 'https://github.com/example/demo/issues/1');

  await page.reload();
  await expect(feedback).toHaveText(running);
  assert.equal(requests.length, 1);
  assert.equal(app.turns.length, 1);

  await openCard(2);
  await start.click();
  await expect(feedback).toHaveText(/Could not start Codex.*· Run /);

  // A busy launch writes no run record. Switching cards must not replace this
  // attempt's error with the older failed run returned by the status endpoint.
  const busyEntered = Promise.withResolvers();
  const releaseBusy = Promise.withResolvers();
  t.after(() => releaseBusy.resolve());
  await page.route((url) => url.pathname === '/codex-runs' && !url.searchParams.has('issue'), async (route) => {
    busyEntered.resolve();
    await releaseBusy.promise;
    await route.fulfill({ status: 503, json: { error: 'The Codex launcher is busy.' } });
  }, { times: 1 });
  await start.click();
  await busyEntered.promise;
  await openCard(1);
  await expect(feedback).toHaveText(running);
  await openCard(2);
  await expect(feedback).toHaveText('Codex is starting…');
  await expect(start).toBeDisabled();
  releaseBusy.resolve();
  await expect(feedback).toHaveText('The Codex launcher is busy.');
  await expect(start).toBeEnabled();
  assert.equal(threadAttempts, 2);

  // The server accepted the launch but the response never reached the panel.
  await page.route((url) => url.pathname === '/codex-runs' && !url.searchParams.has('issue'), async (route) => {
    await route.fetch();
    if (app.turns.length === 3) app.finish(2);
    await route.abort();
  }, { times: 2 });
  await start.click();
  await expect(feedback).toHaveText(/Codex is already running · Run /);
  assert.equal(threadAttempts, 3);
  assert.equal(app.turns.length, 2);
  // A second lost response can be followed by a terminal first lookup.
  app.finish(1);
  await expect(start).toBeEnabled();
  await start.click();
  await expect(feedback).toContainText('Could not reach the Codex launcher.');
  await expect(feedback).toContainText('Codex turn finished');
  await expect(feedback).toContainText(app.turns[2].thread.name);
  await expect(start).toBeEnabled();
  assert.deepEqual(requests.map(({ body }) => body.issue), [1, 2, 2, 2, 2].map((id) =>
    'https://github.com/example/demo/issues/' + id));
  assert.ok(requests.every(({ authorization }) => authorization === undefined));
});

test('Tailscale operators launch once, recover and confirm Stop by keyboard and touch', async (t) => {
  const dir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'tracker-browser-serve-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { host, socketPath, operator, setLogin } = await codexBrowserIngress(t, dir);
  const roadmap = 'https://github.com/example/demo/issues/285';
  const app = await appServerFixture(t, dir, {
    listModels({ reply }) {
      reply({ data: [{ model: 'demo-v2', displayName: 'Demo Two' }], nextCursor: null });
    },
  });
  const server = service({
    host, roadmaps: [roadmap], cacheDir: dir,
    read: async ({ number, path }) => ({ number, path, issues: [makeIssue(1)], external: [] }),
    codex: {
      tailscale: { socketPath, users: [operator] }, appServerSocket: app.socketPath,
      repositories: { 'example/demo': { checkout: dir, base: 'main' } },
    },
    lookupIssue: async ({ repository, number }) => ({
      nameWithOwner: repository, visibility: 'PUBLIC',
      issueOrPullRequest: { __typename: 'Issue', number, state: 'OPEN' },
    }),
    codexRuntime: {
      git: async (cwd, [verb, arg]) => {
        if (verb === 'rev-parse') return arg === '--show-toplevel' ? cwd : 'a'.repeat(40);
        if (verb === 'remote') return 'https://github.com/example/demo.git';
        if (verb === 'ls-tree') return '100644 blob fixture';
        return '';
      },

    },
  });
  await server.listenTailscale();
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 }, hasTouch: true });
  const starts = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/codex-runs') starts.push(req);
  });

  await page.goto('http://' + host);
  const card = page.locator('[data-issue="1"]');
  const detail = page.getByRole('region', { name: 'Issue details' });
  const action = detail.getByRole('button', { name: 'Start with Codex' });
  const feedback = detail.getByRole('status');
  await page.evaluate(async () => {
    await fetch('/codex-settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'default-model', reasoningEffort: 'high' }),
    });
  });
  await card.press('Enter');
  const edit = detail.getByRole('button', { name: 'Issue settings' });
  const model = detail.getByLabel('Issue model');
  const effort = detail.getByLabel('Issue reasoning effort');
  const save = detail.getByRole('button', { name: 'Save overrides' });
  await edit.click();
  await expect(detail.getByText('Inherited · Model: default-model · Reasoning effort: high')).toBeVisible();
  await expect(model.locator('option')).toHaveText(['Inherit · default-model', 'Demo Two']);
  await model.selectOption('demo-v2');
  await effort.selectOption('medium');
  await save.click();
  await expect(edit).toBeVisible();
  await page.reload();
  await edit.click();
  await expect(model).toHaveValue('demo-v2');
  await expect(effort).toHaveValue('medium');
  await effort.selectOption('');
  await save.click();
  await expect(detail.getByLabel('Codex operator token')).toHaveCount(0);
  await expect(detail.getByText(/full access to host files/)).toHaveCount(0);
  await action.tap();
  await expect(feedback).toHaveText(/Codex started · Run /);
  const runReference = (await feedback.textContent()).split(' · Run ')[1];
  assert.equal(app.turns.length, 1);
  assert.equal(app.turns[0].params.model, 'demo-v2');
  assert.equal(app.turns[0].params.effort, 'high');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].headers().authorization, undefined);
  assert.equal(new URL(starts[0].url()).searchParams.get('roadmap'), roadmap);
  assert.deepEqual(starts[0].postDataJSON(), { issue: 'https://github.com/example/demo/issues/1' });

  await page.reload();
  await expect(feedback).toHaveText('Codex is already running · Run ' + runReference);
  assert.equal(starts.length, 1);
  assert.equal(app.turns.length, 1);

  await edit.click();
  await detail.getByRole('button', { name: 'Clear overrides' }).click();
  await edit.click();
  await expect(model).toHaveValue('');
  await expect(effort).toHaveValue('');
  await expect(feedback).toHaveText('Codex is already running · Run ' + runReference);
  assert.equal(app.turns.length, 1);

  await detail.getByRole('button', { name: 'Cancel' }).click();
  const stop = detail.getByRole('button', { name: 'Stop', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Stop Codex?' });
  const cancel = dialog.getByRole('button', { name: 'Cancel' });
  const confirm = dialog.getByRole('button', { name: 'Stop', exact: true });
  const interrupts = () => app.requests.filter(({ method }) => method === 'turn/interrupt');
  await stop.press('Enter');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(stop).toBeFocused();
  await stop.tap();
  await cancel.tap();
  await expect(stop).toBeFocused();
  assert.equal(interrupts().length, 0);

  await stop.tap();
  app.finish(0);
  await confirm.tap();
  await expect(feedback).toContainText('Codex turn finished');
  assert.equal(interrupts().length, 0);

  await action.tap();
  await stop.tap();
  const releaseStop = Promise.withResolvers();
  t.after(releaseStop.resolve);
  await page.route('**/codex-runs/stop?*', async (route) => {
    await releaseStop.promise;
    await route.fulfill({ status: 503, json: { error: 'Could not confirm Stop.' } });
  }, { times: 1 });
  await confirm.tap();
  await expect(feedback).toHaveText('Stopping Codex…');
  await expect(stop).toBeDisabled();
  await page.route('**/codex-runs?*', (route) => route.abort(), { times: 1 });
  releaseStop.resolve();
  await expect(feedback).toContainText('Codex turn status is unconfirmed.');
  await expect(feedback).toContainText('Could not confirm Stop.');
  await expect(stop).toBeEnabled();
  await expect(feedback).toContainText('Could not confirm Stop.');
  await stop.press('Enter');
  await confirm.press('Enter');
  await expect(feedback).toContainText('Codex turn interrupted');
  await expect(feedback).not.toContainText('Could not confirm Stop.');
  await expect(stop).toBeHidden();
  await expect(action).toBeEnabled();
  assert.deepEqual(interrupts().map(({ params }) => params), [{ threadId: 'thread-2', turnId: 'turn-2' }]);

  setLogin('outsider@example.com');
  const unavailable = page.waitForResponse((response) => new URL(response.url()).pathname === '/codex-runs');
  await page.reload();
  await expect(card).toBeVisible();
  assert.deepEqual(await (await unavailable).json(), { available: false });
  await expect(action).toBeHidden();
  await expect(edit).toBeHidden();
  await expect(feedback).toBeHidden();
});

test('authorized run evidence updates the card, filter and tab together and expires in memory', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-attention-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285'],
    cacheDir: dir,
    read: async ({ number, path }) => ({
      number, path, title: 'Fixture roadmap', issues: [makeIssue(1), makeIssue(2)], external: [],
    }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.install();
  let status = 'failed';
  await page.route('**/codex-runs?*', (route) => status === 'offline' ? route.abort() : route.fulfill({
    json: { available: Boolean(status), run: status && { status, id: 'fixture-run' } },
  }));
  await page.goto('http://localhost:' + server.address().port);
  const card = page.locator('[data-issue="1"]');
  const badge = page.locator('#roadmaps .badge');
  const needs = page.locator('#filter-needs b');
  await card.click();
  await expect(card).toContainText('Run failed');
  await expect(needs).toHaveText('1');
  await expect(badge).toHaveText('1');
  await page.keyboard.press('Escape');
  await page.locator('#filter-needs').click();
  await expect(card).toBeVisible();
  await expect(page.locator('[data-issue="2"]')).toBeHidden();
  await page.clock.fastForward(121000);
  await expect(needs).toHaveText('0');
  await expect(card).toBeHidden();
  await expect(page.getByText('No matching issues.')).toBeVisible();
  await page.locator('#filter-needs').click();
  await expect(card).toContainText('Ready');
  status = 'running';
  await card.click();
  await expect(card).toContainText('Active');
  await expect(page.locator('#filter-active b')).toHaveText('1');
  const start = page.getByRole('button', { name: 'Start with Codex' });
  const ready = page.locator('#filter-ready b');
  status = 'offline';
  await page.clock.fastForward(3000);
  await expect(card).toContainText('Run unconfirmed');
  await expect(ready).toHaveText('1');
  await expect(page.locator('#filter-active b')).toHaveText('0');
  await expect(start).toBeDisabled();
  await page.keyboard.press('Escape');
  await card.click();
  await expect(start).toBeDisabled();
  await expect(page.locator('#info')).not.toContainText('fixture-run');
  status = 'running';
  await page.clock.fastForward(3000);
  await expect(card).toContainText('Active');
  await expect(start).toBeDisabled();
  status = 'completed';
  await page.clock.fastForward(3000);
  await expect(start).toBeEnabled();
  await expect(ready).toHaveText('2');
  await expect(card).toContainText('Ready');
  status = 'running';
  await page.keyboard.press('Escape');
  await card.click();
  await expect(start).toBeDisabled();
  status = null;
  await page.clock.fastForward(3000);
  await expect(start).toBeHidden();
  await expect(card).toContainText('Ready');
  await expect(page.locator('#filter-active b')).toHaveText('0');
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])), /fixture-run/);
});

test('issue descriptions preview, expand, scroll and refresh on desktop and mobile', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-description-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const long = [
    '## Plan', '**Read** the [guide](https://example.org/guide).', '- First', '- Second',
    '<img src=x onerror=alert(1)>', '![image](https://example.org/image)',
    '[unsafe](javascript:alert(1)) [local](/settings) [data](data:text/html,test)',
    '```', 'code'.repeat(400), '```', 'Details\n'.repeat(80), 'Last line',
  ].join('\n');
  const issues = [
    makeIssue(1, [], { body: long }),
    makeIssue(2, [], { body: 'A *short* note.' }),
    makeIssue(3, [], { body: '  ' }),
    makeIssue(4),
    ...Array.from({ length: 28 }, (_, i) => makeIssue(i + 5)),
  ];
  const server = service({
    roadmaps: ['https://github.com/example/demo/issues/285'],
    cacheDir: dir,
    read: async ({ number, path }) => ({ number, path, title: 'Roadmap', issues, external: [] }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const width of [1280, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 720 }, hasTouch: width === 320 });
    page.setDefaultTimeout(5000);
    await page.goto('http://localhost:' + server.address().port);
    const sheet = page.locator('#info');
    const description = sheet.locator('.description');
    const more = sheet.locator('.more-description');
    const toggle = page.locator('#detail-toggle');
    const card = (id) => page.locator('[data-issue="' + id + '"]');
    const activate = (target) => width === 320 ? target.tap() : target.click();
    const scrollTop = () => sheet.evaluate((node) => node.scrollTop);
    const boardY = () => page.evaluate(() => scrollY);
    await activate(card(1));
    await expect(more).toBeVisible();
    await expect(description.locator('strong')).toHaveText('Read');
    await expect(description.getByRole('link', { name: 'guide' })).toBeVisible();
    await expect(sheet.locator('.sheet-actions > a')).toBeInViewport();
    assert.ok((await description.boundingBox()).height <= 60);
    const position = await boardY();
    await activate(toggle);
    await expect(more).toBeHidden();
    await expect(description.locator('li')).toHaveCount(2);
    await expect(description.locator('pre code')).toHaveText('code'.repeat(400));
    await expect(description.locator('img, script')).toHaveCount(0);
    await expect(description).toContainText('<img src=x onerror=alert(1)>');
    const guide = description.getByRole('link', { name: 'guide' });
    await expect(guide).toHaveAttribute('href', 'https://example.org/guide');
    await expect(guide).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(description.locator('a:not([href^="https://example.org/"])')).toHaveCount(0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.equal(await sheet.evaluate((node) => node.scrollWidth - node.clientWidth), 0);
    const refreshDescription = async (index, body) => {
      issues[index].body = body;
      await page.locator('#refresh').evaluate((button) => button.click());
      await expect(page.locator('#refresh')).toBeEnabled();
    };
    await guide.focus();
    await expect(guide).toBeFocused();
    await refreshDescription(0, long + '\nRevision ' + width);
    await expect(description).toContainText('Revision ' + width);
    await expect(guide).toBeFocused();
    await sheet.evaluate((node) => { node.onscrollend = () => { node.dataset.scrolled = 'yes'; }; });
    await page.keyboard.press('PageDown');
    await expect(sheet).toHaveAttribute('data-scrolled', 'yes');
    assert.ok(await scrollTop() > 0);
    await page.keyboard.press('End');
    await expect(sheet.locator('.sheet-actions > a')).toBeInViewport();
    assert.equal(await boardY(), position);
    await activate(toggle);
    await expect(more).toBeVisible();
    await expect(card(1)).toHaveAttribute('aria-expanded', 'true');
    assert.equal(await scrollTop(), 0);
    assert.equal(await boardY(), position);
    await activate(toggle);
    await page.keyboard.press('End');
    await expect(sheet.locator('.sheet-actions > a')).toBeInViewport();
    await card(2).press('Enter');
    await expect(description.locator('em')).toHaveText('short');
    await expect(more).toBeHidden();
    assert.equal(await scrollTop(), 0);
    issues[1].body = 'A *short* update for ' + width;
    await page.locator('#refresh').click();
    await expect(description).toHaveText('A short update for ' + width);
    const note = 'A *short* [guide](https://example.org/guide).';
    await refreshDescription(1, note);
    await guide.focus();
    await expect(guide).toBeFocused();
    await refreshDescription(1, 'Extra lines\n'.repeat(6) + note);
    await expect(description.locator('a')).toHaveAttribute('inert', '');
    await expect(sheet).toBeFocused();
    await activate(toggle);
    await expect(description.locator('a')).not.toHaveAttribute('inert', '');
    await guide.focus();
    await expect(guide).toBeFocused();
    await refreshDescription(1, 'A *short* note.');
    await expect(description.locator('a')).toHaveCount(0);
    await expect(sheet).toBeFocused();
    await card(3).press('Enter');
    await expect(description).toHaveText('No description provided');
    await card(4).press('Enter');
    await expect(description).toHaveText('Description unavailable');
    await page.close();
  }
});

test('dense boards wrap, preserve paths and navigate history behind the issue sheet', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'roadmap-dense-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const issues = Array.from({ length: 12 }, (_, index) =>
    makeIssue(index + 1, index ? [index] : [], { closed: true, status: 'done' }));
  for (let n = 13; n <= 17; n++)
    issues.push(makeIssue(n, [12], { title: n === 17 ? 'Long'.repeat(45) : 'Current task ' + n }));
  for (let n = 18; n <= 32; n++) issues.push(makeIssue(n, [n - 5]));
  const server = service({
    roadmaps: Array.from({ length: 12 }, (_, index) => 'https://github.com/example/demo/issues/' + (100 + index)),
    cacheDir: dir,
    read: async ({ number, path }) => ({ number, path, title: 'Dense board ' + number, issues, external: [] }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 750 }, hasTouch: true });
  page.setDefaultTimeout(7000);
  await page.goto('http://localhost:' + server.address().port);
  const card = (id) => page.locator('[data-issue="' + id + '"]');
  const history = page.locator('#wave-12');
  const sheet = page.locator('#info');
  await expect(card(13)).toBeInViewport();
  await expect(card(12)).toBeHidden();
  const toggle = page.locator('#history-toggle');
  await expect(toggle).toHaveText('12 completed waves');
  await expect(history).toBeHidden();
  await expect(page.locator('.links [data-from="12"]')).toHaveCount(0);
  await toggle.click();
  await expect(history).toHaveAttribute('aria-expanded', 'false');
  await history.click();
  await expect(card(12)).toBeVisible();
  await history.click();
  await expect(card(12)).toBeHidden();
  await toggle.click();
  for (const [width, columns] of [[320, 1], [390, 1], [480, 2], [560, 2], [768, 3], [1280, 5]]) {
    await page.setViewportSize({ width, height: 750 });
    await expect.poll(() => page.locator('[data-wave="13"] .node').evaluateAll((cards) =>
      cards.filter((card) => card.getBoundingClientRect().top === cards[0].getBoundingClientRect().top).length,
    )).toBe(columns);
    const last = await card(17).boundingBox();
    const first = await card(17 - (4 % columns)).boundingBox();
    assert.ok(Math.abs(width - first.x - last.x - last.width) < 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    const edge = page.locator('.links [data-from="13"][data-to="18"]');
    if (columns === 1) await expect(edge).toBeHidden();
    await card(13).focus();
    await expect(edge).toBeVisible();
    await expect.poll(() => page.locator('.links [data-from="13"][data-to="18"] path').first()
      .evaluate((edge) => {
        const point = edge.getPointAtLength(edge.getTotalLength());
        const tip = new DOMPoint(point.x, point.y).matrixTransform(edge.getScreenCTM());
        const target = document.querySelector('[data-issue="18"]').getBoundingClientRect();
        return Math.min(Math.abs(tip.x - target.left), Math.abs(tip.y - target.top));
      })).toBeLessThan(6);
    await card(13).blur();
  }
  await page.setViewportSize({ width: 390, height: 750 });
  await page.locator('#filter-ready').click();
  await expect(page.locator('.node:visible')).toHaveCount(5);
  await expect(page.locator('.r:visible')).toHaveCount(1);
  await expect(page.locator('.links g')).toHaveCount(0);
  await expect(card(18)).toBeHidden();
  await page.locator('#filter-ready').click();
  await expect(card(18)).toBeVisible();
  await page.locator('#filter-active').click();
  await expect(page.locator('.node:visible')).toHaveCount(0);
  await page.locator('#filter-ready').click();
  await card(13).press('Space');
  await expect(sheet).toBeVisible();
  await expect(page.locator('#detail-link')).toBeFocused();
  await sheet.getByRole('button', { name: 'Show #12 on board' }).tap();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#filter-ready')).toHaveAttribute('aria-pressed', 'false');
  await expect(history).toHaveAttribute('aria-expanded', 'true');
  await expect(card(12)).toHaveAttribute('aria-expanded', 'true');
  await expect(card(12)).toBeInViewport();
  await card(14).scrollIntoViewIfNeeded();
  await card(14).tap();
  await expect(page.locator('#detail-link')).toContainText('Current task 14');
  const touch = await page.context().newCDPSession(page);
  const drag = async (delta) => {
    const handle = await page.locator('#detail-toggle').boundingBox();
    const x = handle.x + handle.width / 2;
    const y = handle.y + handle.height / 2;
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + delta }] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  await drag(-80);
  await expect(page.locator('#detail-toggle')).toHaveAttribute('aria-expanded', 'true');
  await drag(80);
  await expect(page.locator('#detail-toggle')).toHaveAttribute('aria-expanded', 'false');
  // Click in viewport coordinates. Locator.click scrolls the sticky strip before clicking it.
  const switchTo = async (index) => {
    const { x, y } = await page.locator('#roadmaps a').nth(index).boundingBox();
    await page.mouse.click(x + 10, y + 10);
  };
  const y = await page.evaluate(() => scrollY);
  await switchTo(1);
  await expect(page.locator('.head h1')).toHaveText('Dense board 101');
  await expect(sheet).toBeHidden();
  await switchTo(0);
  await expect(page.locator('#detail-link')).toContainText('Current task 14');
  await expect(history).toHaveAttribute('aria-expanded', 'true');
  assert.equal(await page.evaluate(() => scrollY), y);
  await page.keyboard.press('Escape');
  await expect(card(14)).toBeFocused();
});

test('roadmap chat survives tab switches and a lost turn response and publishes only after approval', async (t) => {
  const dir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'roadmap-chat-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { host, socketPath, operator, setLogin } = await codexBrowserIngress(t, dir);
  const repo = 'https://github.com/example/demo/issues/';
  const roadmaps = [repo + '1', repo + '2'];
  const drafts = [
    { title: 'Export data', body: 'Implement CSV.', blockedBy: [] },
    { title: 'Download', body: 'Offer a link.', blockedBy: ['P1'] },
  ];
  const app = await appServerFixture(t, dir, {
    threadStarted(result) {
      result.sandbox = { type: 'readOnly', networkAccess: false };
    },
    turnStarted({ accept, thread, turn, socket }) {
      const first = thread.turns.length === 0;
      const response = first ? { reply: 'Which format?', issues: [] } : { reply: 'Review these', issues: drafts };
      turn.items.push({ type: 'agentMessage', text: JSON.stringify(response) });
      turn.status = 'completed';
      if (first) {
        accept();
        socket.terminate();
        return false;
      }
    },
  });
  const item = (number) => ({ id: number + 100, number, html_url: repo + number });
  const children = [];
  const blockers = [];
  let creations = 0;
  let writes = 0;
  let signedIn = false;
  let reads = 0;
  const server = service({
    host, roadmaps, cacheDir: dir,
    codex: {
      tailscale: { socketPath, users: [operator] }, appServerSocket: app.socketPath,
      repositories: { 'example/demo': { checkout: dir, base: 'main' } },
    },
    codexRuntime: { git: async (cwd, args) => args[0] === 'remote' ? 'git@github.com:example/demo.git' : cwd },
    read: async ({ number, path }) => {
      reads++;
      return { number, path, title: 'Board ' + number, issues: children.map((child) => makeIssue(child.number)), external: [] };
    },
    githubAuth: {
      handle: () => false,
      authorizeMerge: async () => signedIn && { token: 'fixture', userId: 1 },
      isCurrentMergeSession: () => true,
    },
    githubMergeFetch: async (url, options) => {
      const path = new URL(url).pathname;
      if (options.method === 'POST') {
        writes++;
        const body = JSON.parse(options.body);
        if (path.endsWith('/issues')) return Response.json(item(20 + ++creations));
        if (path.endsWith('/1/sub_issues')) children.push(item(body.sub_issue_id - 100));
        else if (path.endsWith('/22/dependencies/blocked_by')) blockers.push(body.issue_id);
        else throw Error('Unexpected write');
        return Response.json({});
      }
      if (path.endsWith('/issues/1')) return Response.json(item(1));
      if (path.endsWith('/sub_issues')) return Response.json(children);
      return Response.json(blockers.map((id) => ({ id })));
    },
  });
  await server.listenTailscale();
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => closeTestServer(server));
  const endpoint = '/roadmap-chat?roadmap=' + encodeURIComponent(roadmaps[0]);
  const origin = 'http://' + host;
  assert.equal((await fetch('http://localhost:' + server.address().port + endpoint)).status, 403);
  setLogin(null);
  assert.equal((await fetch(origin + endpoint)).status, 403);
  setLogin(operator);
  assert.equal((await fetch(origin + endpoint, { method: 'POST', headers: { Origin: 'https://other.example' } })).status, 403);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(origin);
  const panel = page.locator('#planner');
  const toggle = page.locator('#chat-toggle');
  const input = page.locator('#chat-input');
  await toggle.click();
  await expect(panel).toContainText('example/demo #1');
  await page.locator('#chat-workflow').selectOption('build-a-plan');
  let interrupt = true;
  await page.route('**/roadmap-chat?*', async (route) => {
    if (interrupt && route.request().method() === 'POST') {
      interrupt = false;
      await route.fetch();
      return route.abort();
    }
    await route.continue();
  });
  await input.fill('Export the list');
  await input.press('Enter');
  await panel.getByRole('button', { name: 'Reconnect' }).click();
  await expect(input).toHaveValue('');
  await expect(panel).toContainText('Which format?');
  await expect(panel).toContainText('built-in planning guide');
  assert.equal(app.turns.length, 1);
  assert.deepEqual(app.turns[0].params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  const start = app.requests.find((request) => request.method === 'thread/start');
  assert.equal(start.params.config.mcp_servers.example.enabled, false);
  assert.equal(start.params.config.features.apps, false);
  await page.locator('#roadmaps a').nth(1).click();
  await expect(panel).toContainText('example/demo #2');
  await expect(panel).not.toContainText('Which format?');
  await page.locator('#roadmaps a').first().click();
  await expect(panel).toContainText('Which format?');
  await input.press('Escape');
  await expect(panel).toBeHidden();
  await expect(toggle).toBeFocused();
  await page.setViewportSize({ width: 375, height: 720 });
  await toggle.click();
  await expect(panel).toContainText('Which format?');
  await page.locator('#chat-workflow').selectOption('manage-roadmap');
  await input.fill('CSV');
  await input.press('Enter');
  await expect(panel).toContainText('Blocked by P1');
  assert.equal(app.turns[0].thread.id, app.turns[1].thread.id);
  assert.equal(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  const publish = panel.getByRole('button', { name: 'Approve & publish to GitHub' });
  await publish.click();
  await expect(panel).toContainText('Sign in with an authorized GitHub account');
  assert.equal(writes, 0);
  signedIn = true;
  await panel.getByRole('button', { name: 'Reconnect' }).click();
  await expect(page.locator('#chat-progress')).toHaveText('');
  const previousReads = reads;
  interrupt = true;
  await publish.click();
  await panel.getByRole('button', { name: 'Reconnect' }).waitFor();
  await expect(publish).toBeDisabled();
  await panel.getByRole('button', { name: 'Reconnect' }).click();
  await expect(panel).toContainText('Published to GitHub');
  await expect(panel.getByRole('link', { name: '#21' })).toHaveAttribute('href', repo + '21');
  assert.equal(creations, 2);
  assert.deepEqual(blockers, [121]);
  await expect.poll(() => reads).toBeGreaterThan(previousReads);

  app.forgetThread(app.turns[1].thread.id);
  await input.fill('Another export');
  await input.press('Enter');
  await panel.getByRole('button', { name: 'Start fresh' }).click();
  await expect(panel).toContainText('Your next message starts a new conversation');
  await expect(input).toHaveValue('Another export');
  assert.equal(app.turns.length, 2);
  await input.press('Enter');
  await expect(panel.getByText('Which format?', { exact: true })).toHaveCount(2);
  assert.equal(app.turns.length, 3);
  assert.notEqual(app.turns[2].thread.id, app.turns[1].thread.id);
  assert.equal(creations, 2);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-issue="22"]')).toBeVisible();
});
