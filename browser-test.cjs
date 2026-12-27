/* global document, scrollY */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('@playwright/test');
const { service } = require('./server.cjs');
const { read } = require('./github.cjs');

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
              subIssues: connection([first, cancelled, third, stillOpen, cyclic, otherCyclic]),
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
        ],
      };
    }),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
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

  first.state = 'OPEN';
  first.stateReason = 'REOPENED';
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await page.clock.fastForward(60000);
  await page.getByRole('heading', { name: 'Wave 01', exact: true }).waitFor();
  assert.equal(await complete.count(), 0);
  assert.equal(await page.locator('[data-issue="1"][data-s="done"]').count(), 1);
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
  t.after(() => new Promise((resolve) => server.close(resolve)));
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
      .getByText(/Human approval is outstanding/)
      .count(),
    1,
  );
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[data-issue="25"]:focus').count(), 1);
  assert.equal(await page.locator('#info').isVisible(), false);

  await page.setViewportSize({ width: 375, height: 812 });
  await page.locator('[data-issue="31"]').click();
  assert.equal(await page.locator('#info').getByText('Draft · CI PENDING').count(), 1);
  assert.equal(await page.locator('.links').isVisible(), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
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
  t.after(() => new Promise((resolve) => server.close(resolve)));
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
