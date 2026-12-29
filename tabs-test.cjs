const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chromium, expect } = require('@playwright/test');
const { service } = require('./server.cjs');
const { mkdtemp, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

const board = (n) => 'https://github.com/example/studio/issues/' + n;
const direct = (n) => '/?' + new URLSearchParams({ roadmap: board(n) });
function snapshot(n, reviewRequired = false) {
  return {
    version: String(n) + reviewRequired, at: new Date().toISOString(), waveLimit: 5,
    roadmap: {
      title: 'Board ' + n, number: n, path: new URL(board(n)).pathname, external: [],
      issues: [{
        id: '20', number: 20, title: 'First task', path: new URL(board(20)).pathname,
        after: [], status: 'todo', reviewRequired, labels: [], open: [],
      }],
    },
  };
}

async function fixture(t, size = 3, buildSha = 'abcdef123456') {
  const cacheDir = await mkdtemp(join(tmpdir(), 'tabs-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const server = service({
    cacheDir, buildSha,
    roadmaps: Array.from({ length: size }, (_, i) => board(i + 1)),
  });
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 720 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(5000);
  await page.route('**/snapshot?*', (route) => {
    const url = new URL(route.request().url()).searchParams.get('roadmap');
    return route.fulfill({ json: snapshot(Number(url.split('/').at(-1))) });
  });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));
  return { page, origin: 'http://localhost:' + server.address().port };
}

test('tab shortcuts, dialog controls, direct links and reopening keep local context', async (t) => {
  const { page, origin } = await fixture(t);
  const links = page.locator('#roadmaps a');
  const current = page.locator('#roadmaps [aria-current]');
  await page.goto(origin);
  await expect(page.locator('#build-sha')).toHaveText('abcdef1');
  await expect(page.locator('#build a')).toHaveAttribute('href', 'https://github.com/harvey-cash/roadmap-tracker');
  await page.locator('[data-issue="20"]').click();
  await links.first().press('End');
  await expect(links.last()).toBeFocused();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Space');
  await expect(page.locator('h1:visible')).toHaveText('Board 2');
  await expect(page.locator('#info')).toBeHidden();
  await page.keyboard.press('F2');
  await page.locator('#tab-name').fill('Platform');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Shift+ArrowLeft');
  await expect(links.first()).toContainText('Platform');
  await page.reload();
  await expect(current).toContainText('Platform');
  await links.first().press('ArrowRight');
  await page.keyboard.press('Enter');
  await expect(page.locator('#info')).toBeVisible();
  await page.locator('#manage-tabs').click();
  await page.getByRole('button', { name: 'Right →' }).click();
  await page.getByRole('button', { name: 'Close tab' }).click();
  await expect(links).toHaveCount(2);
  await page.keyboard.press('Escape');
  await current.press('Delete');
  await expect(links.first()).toBeFocused();
  await page.keyboard.press('Delete');
  await expect(page.locator('#empty-tabs')).toBeVisible();
  await expect(page.locator('#manage-tabs')).toBeFocused();
  await page.reload();
  await expect(page.locator('#empty-tabs')).toBeVisible();
  await page.locator('#reopen').click();
  await page.getByRole('button', { name: /Platform/ }).click();
  await expect(current).toContainText('Platform');
  await page.goto(origin + direct(1));
  await expect(current).toHaveAttribute('data-board', board(1));
  await expect(links).toHaveCount(2);
  await page.goto(origin + direct(4));
  await page.getByRole('link', { name: 'Open workspace' }).click();
  await expect(current).toHaveAttribute('data-board', board(1));
});

test('missing registrations and unavailable storage leave switching and reordering usable', async (t) => {
  const { page, origin } = await fixture(t, 12, 'unknown');
  await page.addInitScript(() => {
    if (!location.search) localStorage.setItem('roadmap-tracker:tabs:v1', JSON.stringify({ active: 'missing', open: ['missing', 'missing'] }));
  });
  await page.goto(origin);
  await expect(page.locator('#empty-tabs')).toBeVisible();
  await expect(page.locator('#build-sha')).toHaveText('Unknown build');
  await page.addInitScript(() => {
    for (const name of ['localStorage', 'sessionStorage'])
      Object.defineProperty(window, name, { get() { throw new Error('Blocked'); } });
  });
  await page.goto(origin + direct(12));
  const tabs = page.locator('#roadmaps a');
  await expect(tabs).toHaveCount(12);
  const visible = await tabs.last().evaluate((tab) =>
    tab.getBoundingClientRect().right <= tab.parentElement.getBoundingClientRect().right + 1);
  assert.ok(visible);
  await page.setViewportSize({ width: 1280, height: 720 });
  await tabs.first().press('Home');
  await tabs.first().dragTo(tabs.nth(1));
  await expect(tabs.first()).toHaveAttribute('data-board', board(2));
  await tabs.first().click();
  await expect(page.locator('h1:visible')).toHaveText('Board 2');
  await tabs.first().press('Delete');
  await expect(tabs.first()).toBeFocused();
});

test('foreground switches cancel slow work, rotate background reads and preserve saved evidence', async (t) => {
  const { page, origin } = await fixture(t, 12);
  await page.clock.install();
  const requests = [];
  const delayed = Promise.withResolvers();
  let mode = 'slow';
  await page.route('**/snapshot?*', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const n = Number(params.get('roadmap').split('/').at(-1));
    requests.push({ n, background: params.has('background'), version: params.get('version') });
    if (mode === 'slow' && n === 1) await delayed.promise;
    if (mode === 'denied') return route.fulfill({ status: 403 });
    if (mode === 'offline') return route.abort();
    if (n === 3 && params.has('background')) return route.fulfill({ json: { refreshing: true } });
    const data = snapshot(n, n === 1);
    data.at = await page.evaluate(() => new Date().toISOString());
    return route.fulfill({ json: data });
  });
  await page.goto(origin);
  const links = page.locator('#roadmaps a');
  await expect.poll(() => requests.length).toBe(1);
  await expect(page.locator('#sync')).toContainText('Checking GitHub');
  assert.equal(await page.locator('#sync').evaluate((node) =>
    getComputedStyle(node, '::before').animationName), 'none');
  await links.nth(1).click();
  await expect(page.locator('h1:visible')).toHaveText('Board 2');
  mode = 'normal';
  delayed.resolve();
  await page.clock.fastForward(5000);
  await expect(links.first().locator('.badge')).toHaveText('1');
  assert.equal(requests.length, 3);
  await page.locator('#manage-tabs').click();
  await expect(page.locator('#tab-list .badge').first()).toHaveText('1');
  await page.keyboard.press('Escape');
  for (let tick = 0; tick < 14; tick++) {
    await page.clock.fastForward(5000);
    await page.waitForTimeout(25);
  }
  assert.ok(requests.filter((request) => request.background).length <= 15);
  assert.ok(requests.some(({ n, background }) => background && n === 12));
  assert.ok(requests.some(({ n, version }) => n === 2 && version === '2false'));
  await expect(page.locator('h1:visible')).toHaveText('Board 2');
  mode = 'denied';
  await page.clock.fastForward(60000);
  await expect(page.locator('#sync')).toContainText('Access denied');
  await expect(page.locator('#sync')).toContainText('Saved snapshot');
  mode = 'offline';
  await page.locator('#refresh').click();
  await expect(page.locator('#sync')).toContainText('Tracker unavailable');
  await expect(page.locator('h1:visible')).toHaveText('Board 2');
  mode = 'normal';
  await page.locator('#refresh').click();
  await expect(page.locator('#sync')).toContainText('Last sync');
});

test('settings show permissions for the active board and recover from rejected GitHub sign-in', async (t) => {
  const { page, origin } = await fixture(t);
  let login = 'fixture';
  await page.route('**/github-auth/**', (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname.endsWith('/sign-out')) login = null;
    if (pathname.endsWith('/start')) return route.fulfill({ status: 403 });
    return route.fulfill({ json: { available: true, login, authorized: searchParams.get('roadmap') === board(1) } });
  });
  await page.goto(origin);
  await page.locator('#open-settings').click();
  const status = page.locator('#github-auth-status');
  await expect(status).toContainText('authorized for this repository');
  await page.locator('#close-settings').click();
  await page.locator('#roadmaps a').nth(1).click();
  await page.locator('#open-settings').click();
  await expect(status).toContainText('read-only on this repository');
  await page.locator('#github-sign-out').click();
  await expect(status).toContainText('Signed out');
  await page.locator('#github-sign-in').click();
  await expect(status).toContainText('Could not start');
  await expect(page.locator('#github-sign-in')).toBeEnabled();
});

test('selecting a board with a pending inactive read supersedes its delayed response', async (t) => {
  const { page, origin } = await fixture(t);
  let started = false;
  const release = Promise.withResolvers();
  await page.clock.install();
  await page.route('**/snapshot?*', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has('background')) return route.fallback();
    started = true;
    await release.promise;
    return route.fulfill({ json: snapshot(2, true) });
  });
  await page.goto(origin);
  await expect(page.locator('h1:visible')).toHaveText('Board 1');
  await page.clock.fastForward(5000);
  await expect.poll(() => started).toBe(true);
  const cancelled = page.waitForEvent('requestfailed', (req) => req.url().includes('background=1'));
  await page.locator('#roadmaps a').nth(1).click();
  await cancelled;
  release.resolve();
  await expect(page.locator('h1:visible')).toHaveText('Board 2');
  await expect(page.locator('#filter-needs b')).toHaveText('0');
  await expect(page.locator('#roadmaps [aria-current] .badge')).toHaveText('');
});

test('one private summary read updates inactive tabs and rejects an older response after a sheet lookup', async (t) => {
  const { page, origin } = await fixture(t);
  await page.clock.install();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const reads = [];
  const run = { id: 'private-fixture', issue: board(20), status: 'awaiting-input' };
  await page.route('**/snapshot?*', async (route) => {
    const request = route.request();
    assert.equal(request.headers()['x-tracker-runs'], '1');
    const params = new URL(request.url()).searchParams;
    const n = Number(params.get('roadmap').split('/').at(-1));
    reads.push(n);
    const data = snapshot(n);
    data.runs = [{ ...run }];
    if (n === 2) await release.promise;
    return route.fulfill({ json: data });
  });
  await page.route('**/codex-runs?*', (route) => route.fulfill({ json: { available: true, run } }));
  await page.goto(origin);
  const links = page.locator('#roadmaps a');
  const card = page.locator('[data-issue="20"]');
  const sheet = page.locator('.sheet-status');
  await expect(card).toContainText('Input requested');
  await card.click();
  await expect(sheet).toContainText('Reply in Desktop');
  await expect(page.getByRole('button', { name: 'Start with Codex' })).toBeDisabled();
  await page.clock.fastForward(5000);
  await expect.poll(() => reads).toEqual([1, 2]);
  run.status = 'running';
  await page.getByRole('button', { name: 'Check run' }).click();
  await expect(card).toContainText('Active');
  release.resolve();
  await expect(links.nth(1).locator('.badge')).toHaveText('');
  run.status = 'failed';
  await page.clock.fastForward(5000);
  await expect(links.nth(2).locator('.badge')).toHaveText('1');
  await expect(links.nth(1).locator('.badge')).toHaveText('1');
  await expect(sheet).toContainText('Inspect the run in Desktop');
  await expect(card).toContainText('Run failed');
  assert.deepEqual(reads, [1, 2, 3]);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])), /private-fixture/);
});
