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

async function fixture(t, size = 3, buildSha = 'abcdef123456', hasTouch = false) {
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
  const page = await browser.newPage({ hasTouch, viewport: { width: 320, height: 720 }, reducedMotion: 'reduce' });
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
  const manifest = page.waitForResponse(origin + '/roadmaps');
  await page.goto(origin);
  assert.equal((await manifest).headers()['x-tracker-build'], 'abcdef1');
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

test('desktop tab actions target the chosen board and preserve the active board across reload', async (t) => {
  const { page, origin } = await fixture(t, 4);
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto(origin);
  const links = page.locator('#roadmaps a');
  const current = page.locator('#roadmaps [aria-current]');
  const menu = page.getByRole('menu');
  const item = (name) => menu.getByRole('menuitem', { name });
  const second = links.nth(1);
  await page.locator('[data-issue="20"]').click();
  await second.click({ button: 'right' });
  await expect(menu).toHaveAccessibleName('example/studio #2');
  await expect(item('Rename')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(second).toBeFocused();
  await expect(page.locator('#info')).toBeVisible();
  await second.press('Shift+F10');
  await page.locator('#build-sha').click();
  await expect(menu).toBeHidden();
  await expect(second).toBeFocused();
  await second.press('ContextMenu');
  await item('Rename').click();
  await page.keyboard.press('Escape');
  await expect(second).toBeFocused();
  await second.press('Shift+F10');
  await page.keyboard.press('Enter');
  const name = 'A'.repeat(60);
  await page.locator('#tab-name').fill(name);
  await page.keyboard.press('Enter');
  await expect(second).toBeFocused();
  await second.click({ button: 'right' });
  await page.keyboard.press('ArrowDown');
  await expect(item('Move left')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(links.first()).toBeFocused();
  await expect(links.first()).toContainText(name);
  await links.first().press('Shift+F10');
  await expect(item('Move left')).toBeDisabled();
  await item('Move right').click();
  await expect(second).toContainText(name);
  await links.last().click({ button: 'right' });
  await expect(item('Move right')).toBeDisabled();
  await item('Close').click();
  await page.getByRole('button', { name: 'Close example/studio #3' }).click();
  await expect(current).toHaveAttribute('data-board', board(1));
  await expect(page.locator('#info')).toBeVisible();
  await expect(links).toHaveCount(2);
  await second.press('Shift+ArrowLeft');
  await page.reload();
  await expect(links).toHaveCount(2);
  await expect(current).toHaveAttribute('data-board', board(1));
  await expect(links.first()).toContainText(name);
  assert.ok(await links.first().locator('span').first().evaluate((label) => label.scrollWidth > label.clientWidth));
  await page.getByRole('button', { name: 'Close ' + name }).click();
  await page.getByRole('button', { name: 'Close example/studio #1' }).click();
  await expect(page.locator('#manage-tabs')).toBeFocused();
  await expect(page.locator('#empty-tabs')).toBeVisible();
  await page.locator('#reopen').click();
  await page.getByRole('button', { name: name + ' Reopen' }).click();
  await expect(current).toContainText(name);
});

test('tab controls adapt in an open manager and keep the full focused tab in view', async (t) => {
  const { page, origin } = await fixture(t, 12);
  const desktop = { width: 960, height: 720 };
  await page.setViewportSize(desktop);
  await page.goto(origin);
  const strip = page.locator('#roadmaps');
  const last = strip.locator('a').last();
  // Exercise the strip's tightest layout with all status cues present.
  assert.ok(await strip.locator('a').first().evaluate((tab) => {
    tab.querySelector('.tab-number').textContent = '#12345';
    tab.querySelector('.codex-working').hidden = false;
    const badge = tab.querySelector('.badge');
    badge.hidden = false;
    badge.classList.add('amber');
    badge.textContent = '123?';
    return badge.getBoundingClientRect().right < tab.nextElementSibling.getBoundingClientRect().left;
  }));
  await strip.locator('a').first().press('End');
  await expect(strip.getByRole('button').last()).toBeInViewport({ ratio: 1 });
  await last.press('Shift+F10');
  await strip.evaluate((nav) => { nav.scrollLeft = 0; });
  await page.keyboard.press('Escape');
  await expect(last).toBeFocused();
  await expect(strip.getByRole('button').last()).toBeInViewport({ ratio: 1 });
  await last.press('Shift+F10');
  await page.setViewportSize({ width: 375, height: 720 });
  await expect(page.getByRole('menu')).toBeHidden();
  await expect(last).toBeFocused();
  await expect(strip.getByRole('button')).toHaveCount(0);
  await page.locator('#manage-tabs').click();
  const list = page.locator('#tab-list');
  await expect(list.locator('.tab-actions button')).toHaveCount(4);
  await page.setViewportSize(desktop);
  await expect(list.locator('button')).toHaveCount(12);
  await expect(page.locator('#close-tabs')).toBeFocused();
  await page.setViewportSize({ width: 375, height: 720 });
  await list.getByRole('button', { name: 'Close tab' }).click();
  await page.setViewportSize(desktop);
  await list.getByRole('button', { name: /#1 Reopen/ }).click();
  await expect(last).toHaveAttribute('aria-current', 'page');
  await expect(strip.getByRole('button').last()).toBeInViewport({ ratio: 1 });
});

test('wide touch screens keep tap targets for per-tab management', async (t) => {
  const { page, origin } = await fixture(t, 2, undefined, true);
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto(origin);
  await page.locator('#manage-tabs').tap();
  await page.getByRole('button', { name: 'Manage example/studio #2' }).tap();
  await page.getByRole('button', { name: 'Rename' }).tap();
  await page.locator('#tab-name').fill('Tablet');
  await page.getByRole('button', { name: 'Save name' }).tap();
  await page.getByRole('button', { name: '← Left' }).tap();
  await expect(page.locator('#roadmaps a').first()).toContainText('Tablet');
});

test('missing registrations and unavailable storage leave switching and reordering usable', async (t) => {
  const { page, origin } = await fixture(t, 12, 'invalid/build/path');
  const manifest = page.waitForResponse(origin + '/roadmaps');
  await page.addInitScript(() => {
    if (!location.search) localStorage.setItem('roadmap-tracker:tabs:v1', JSON.stringify({ active: 'missing', open: ['missing', 'missing'] }));
  });
  await page.goto(origin);
  await expect(page.locator('#empty-tabs')).toBeVisible();
  assert.equal((await manifest).headers()['x-tracker-build'], undefined);
  await expect(page.locator('#build-sha')).toHaveText('Unknown build');
  await page.addInitScript(() => {
    for (const name of ['localStorage', 'sessionStorage'])
      Object.defineProperty(window, name, { get() { throw new Error('Blocked'); } });
  });
  await page.goto(origin + direct(12));
  const tabs = page.locator('#roadmaps a');
  await expect(tabs).toHaveCount(12);
  const visible = await tabs.last().evaluate((tab) =>
    tab.parentElement.getBoundingClientRect().right <= tab.closest('nav').getBoundingClientRect().right + 1);
  assert.ok(visible);
  await page.setViewportSize({ width: 1280, height: 720 });
  await tabs.first().press('Home');
  const first = await tabs.first().boundingBox();
  const second = await tabs.nth(1).boundingBox();
  await page.mouse.move(first.x + 10, first.y + 10);
  await page.mouse.down();
  await page.mouse.move(second.x + 20, second.y + 10, { steps: 8 });
  const marker = page.locator('#roadmaps [data-drop]');
  await expect(marker).toHaveAttribute('data-drop', 'after');
  await expect(marker.locator('a')).toHaveAttribute('data-board', board(2));
  await page.mouse.up();
  await expect(marker).toHaveCount(0);
  await expect(tabs.first()).toHaveAttribute('data-board', board(2));
  await tabs.first().click();
  await expect(page.locator('h1:visible')).toHaveText('Board 2');
  await tabs.first().press('Delete');
  await expect(tabs.first()).toBeFocused();
});

test('active and background badges hide zero counts through failed refreshes and recovery', async (t) => {
  const { page, origin } = await fixture(t, 2);
  await page.clock.install();
  let needs = false;
  let offline = false;
  await page.route('**/snapshot?*', async (route) => {
    if (offline) return route.abort();
    const url = new URL(route.request().url()).searchParams.get('roadmap');
    const data = snapshot(Number(url.split('/').at(-1)), needs);
    data.at = await page.evaluate(() => new Date().toISOString());
    return route.fulfill({ json: data });
  });

  const links = page.locator('#roadmaps a');
  async function check(link, n) {
    const count = Number(needs);
    const cue = offline ? 'Saved count · ' : '';
    await expect(link).toHaveAccessibleName(`example/studio #${n} · ${cue}${count} need your attention`);
    const badge = link.locator('.badge');
    await expect(badge).toHaveText(needs ? (offline ? '1?' : '1') : '');
    if (needs) await expect(badge).toBeVisible();
    else await expect(badge).toHaveCSS('display', 'none');
  }

  await page.goto(origin);
  await check(links.first(), 1);
  await expect(links.last()).toHaveAccessibleName('example/studio #2 · Attention count unavailable');
  await expect(links.last().locator('.badge')).toHaveText('…');
  await expect(links.last().locator('.badge')).toBeVisible();
  await page.clock.fastForward(5000);
  await check(links.last(), 2);

  async function refresh() {
    await page.clock.fastForward(65000);
    await check(links.first(), 1);
    await page.clock.fastForward(5000);
    await check(links.last(), 2);
  }

  for (const next of [true, false]) {
    offline = true;
    await refresh();
    offline = false;
    needs = next;
    await refresh();
  }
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

test('toolbar GitHub sign-in restores issue focus and follows session expiry on narrow and wide boards', async (t) => {
  const { page, origin } = await fixture(t);
  await page.clock.install();
  let login = null;
  let failed = true;
  const starts = [];
  await page.route('**/github-auth/**', (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const target = searchParams.get('roadmap');
    if (pathname.endsWith('/start')) {
      starts.push([request.method(), target]);
      if (!failed) login = 'fixture';
      const authorize = origin + direct(2) + (failed ? '&github-auth=failed' : '');
      return route.fulfill({ json: { authorize } });
    }
    if (pathname.endsWith('/sign-out')) login = null;
    return route.fulfill({ json: {
      available: target === board(2), login, authorized: Boolean(login), expiresIn: login ? 60 : undefined,
    } });
  });
  const action = page.locator('.roadmap-bar').getByRole('button', { name: 'Sign in with GitHub' });
  const info = page.locator('#info');
  const settings = page.locator('#settings-dialog');
  await page.goto(origin + direct(2));
  await page.locator('[data-issue="20"]').click();
  await page.locator('#manage-tabs').focus();
  await page.keyboard.press('Tab');
  await expect(action).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(settings).toBeVisible();
  await expect(settings).toContainText('GitHub sign-in was unsuccessful');
  await page.locator('#close-settings').click();
  failed = false;
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 720 });
    await expect(action).toBeInViewport({ ratio: 1 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await action.click();
    await expect(page.locator('#github-auth-status')).toContainText('authorized for this repository');
    await expect(action).toBeHidden();
    await expect(page.locator('h1:visible')).toHaveText('Board 2');
    await expect(info).toBeVisible();
    await expect(info).toContainText('First task');
    login = null;
    await page.clock.fastForward(61000);
    await expect(action).toBeVisible();
  }
  assert.deepEqual(starts, Array(3).fill(['POST', board(2)]));
  await page.locator('#roadmaps a').first().click();
  await expect(page.locator('#github-auth-status')).toContainText('Read-only');
  await expect(action).toBeHidden();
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
  await expect(page.locator('#toolbar-sign-in')).toBeHidden();
  await page.locator('#github-sign-out').click();
  await expect(status).toContainText('Signed out');
  await expect(page.locator('#toolbar-sign-in')).toBeVisible();
  await page.locator('#github-sign-in').click();
  await expect(status).toContainText('Could not start');
  await expect(page.locator('#github-sign-in')).toBeEnabled();
  await page.locator('#close-settings').click();

  const release = Promise.withResolvers();
  t.after(release.resolve);
  await page.route('**/github-auth/status?*', async (route) => {
    await release.promise;
    await route.fulfill({ status: 503 });
  });
  await page.locator('#open-settings').click();
  await expect(status).toContainText('Checking GitHub access');
  await expect(page.locator('#toolbar-sign-in')).toBeHidden();
  release.resolve();
  await expect(status).toContainText('GitHub permissions unavailable');
  await expect(page.locator('#toolbar-sign-in')).toBeHidden();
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

test('Codex activity follows fresh runs across filters, tab changes and reloads', async (t) => {
  const { page, origin } = await fixture(t, 2);
  await page.clock.install();
  const first = { issue: board(20), id: 'first', status: 'running' };
  const second = { issue: board(21), id: 'second', status: 'starting' };
  const other = { issue: board(23), id: 'other', status: 'running' };
  let authorized = true;
  await page.route('**/snapshot?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const n = params.get('roadmap') === board(1) ? 1 : 2;
    const data = snapshot(n);
    const issue = (number) => ({
      ...data.roadmap.issues[0], number, id: String(number), path: new URL(board(number)).pathname,
    });
    data.roadmap.issues = n === 1 ? [
      { ...issue(20), status: 'doing', labels: ['in-progress'] },
      { ...issue(21), open: [{ number: 50, path: '/example/studio/pull/50', stage: 'Draft', ci: 'PENDING' }] },
      { ...issue(22), reviewRequired: true },
    ] : [issue(23)];
    if (params.has('version')) delete data.roadmap;
    if (authorized) data.runs = n === 1 ? [first, second] : [other];
    return route.fulfill({ json: data });
  });
  await page.goto(origin);
  const links = page.locator('#roadmaps a');
  const spinner = links.first().locator('.codex-working');
  const background = links.last().locator('.codex-working');
  const refresh = page.locator('#refresh');
  await expect(links.first()).toHaveAccessibleName('example/studio #1 · Codex working · 1 need your attention');
  await expect(links.first().locator('.badge')).toHaveText('1');
  await page.locator('#filter-needs').click();
  await expect(page.locator('[data-issue="20"]')).toBeHidden();
  await expect(page.locator('[data-issue="21"]')).toBeHidden();
  await expect(spinner).toBeVisible();
  await expect(spinner).toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(spinner).toHaveCSS('animation-name', 'issue-in-progress');
  await page.clock.fastForward(5000);
  await expect(background).toBeVisible();

  first.status = 'completed';
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(spinner).toBeVisible();
  second.status = 'interrupted';
  await refresh.click();
  await expect(spinner).toBeHidden();
  await expect(background).toBeVisible();
  await links.last().click();
  await expect(page.locator('h1:visible')).toHaveText('Board 2');
  await page.reload();
  await expect(background).toBeVisible();
  other.status = 'awaiting-input';
  await refresh.click();
  await expect(background).toBeHidden();
  await expect(links.last().locator('.badge')).toHaveText('1');
  other.status = 'running';
  other.freshFor = 3000;
  await refresh.click();
  await expect(background).toBeVisible();
  await page.clock.fastForward(3000);
  await expect(background).toBeHidden();
  await refresh.click();
  await expect(background).toBeVisible();
  authorized = false;
  await refresh.click();
  await expect(background).toBeHidden();
  await expect(links.last()).not.toHaveAccessibleName(/Codex working/);
});

for (const status of [200, 401, 403]) {
  test(`access loss (HTTP ${status}) clears every tab and supersedes older reads across boards`,
    (t) => verifyAccessLoss(t, status));
}

async function verifyAccessLoss(t, status) {
  const { page, origin } = await fixture(t, status === 200 ? 3 : 4);
  await page.clock.install();
  const delayed = Promise.withResolvers();
  t.after(() => delayed.resolve());
  let authorized = true;
  let offline = false;
  await page.route('**/snapshot?*', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const n = Number(params.get('roadmap').split('/').at(-1));
    const data = snapshot(n);
    data.roadmap.issues[0].path = new URL(board(n + 20)).pathname;
    if (params.has('version')) delete data.roadmap;
    if (authorized) data.runs = [{ issue: board(n + 20), id: 'run-' + n, status: 'running' }];
    if (offline) return route.abort();
    if (!authorized && status !== 200) return route.fulfill({ status });
    if (n === 3) await delayed.promise;
    return route.fulfill({ json: data });
  });
  await page.goto(origin);
  const links = page.locator('#roadmaps a');
  const indicators = links.locator('.codex-working:visible');
  const names = page.getByRole('link', { name: /Codex working/ });
  await expect(indicators).toHaveCount(1);
  await page.clock.fastForward(5000);
  await expect(indicators).toHaveCount(2);
  offline = true;
  await page.locator('#refresh').click();
  await expect(page.locator('#sync')).toContainText('Tracker unavailable');
  await expect(links.nth(1).locator('.codex-working')).toBeVisible();
  offline = false;
  await page.locator('#refresh').click();
  await expect(indicators).toHaveCount(2);
  const pending = page.waitForRequest((request) =>
    new URL(request.url()).searchParams.get('roadmap') === board(3));
  await page.clock.fastForward(5000);
  await pending;
  await expect(names).toHaveCount(2);
  authorized = false;
  if (status === 200) await page.locator('#refresh').click();
  else await links.last().click(); // No cached board or known issue paths on this tab.
  await expect(indicators).toHaveCount(0);
  await expect(names).toHaveCount(0);
  delayed.resolve();
  await expect(links.nth(2)).toHaveAccessibleName(/0 need your attention/);
  await expect(indicators).toHaveCount(0);
  await expect(names).toHaveCount(0);
  authorized = true;
  await page.locator('#refresh').click();
  await expect(indicators).toHaveCount(1);
}

test('an evicted board follows shared runs through resumption, interruption and expiry', async (t) => {
  const { page, origin } = await fixture(t);
  let cold = false;
  const shared = { issue: board(21), id: 'shared', status: 'awaiting-input', freshFor: 30000 };
  const urls = Array.from({ length: 13 }, (_, i) => board(i + 1));
  await page.route('**/roadmaps', (route) => route.fulfill({ json: urls }));
  await page.clock.install();
  await page.route('**/snapshot?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const n = Number(params.get('roadmap').split('/').at(-1));
    const data = snapshot(n);
    if (cold && n === 1) return route.fulfill({ json: { refreshing: true } });
    const includesShared = n === 1 || n === 13;
    data.roadmap.issues[0].path = new URL(includesShared ? shared.issue : board(n + 20)).pathname;
    data.runs = includesShared ? [shared] : [];
    return route.fulfill({ json: data });
  });
  await page.goto(origin);
  const links = page.locator('#roadmaps a');
  const spinner = links.first().locator('.codex-working');
  await expect(links.first().locator('.badge')).toHaveText('1');
  await expect(spinner).toBeHidden();
  for (let n = 2; n <= 13; n++) {
    await links.nth(n - 1).click();
    await expect(page.locator('h1:visible')).toHaveText('Board ' + n);
  }
  cold = true;
  shared.status = 'running';
  await page.locator('#refresh').click();
  await expect(links.locator('.codex-working:visible')).toHaveCount(2);
  await links.first().click();
  await expect(page.locator('#sync')).toContainText('Checking GitHub');
  await expect(spinner).toBeVisible();
  await links.last().click();
  await expect(page.locator('h1:visible')).toHaveText('Board 13');
  for (const status of ['interrupted', 'running']) {
    shared.status = status;
    await page.locator('#refresh').click();
    await expect(links.locator('.codex-working:visible')).toHaveCount(status === 'running' ? 2 : 0);
  }
  await page.clock.fastForward(30000);
  await expect(spinner).toBeHidden();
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
  await page.clock.fastForward(3000);
  await expect(card).toContainText('Active');
  release.resolve();
  await expect(links.nth(1).locator('.badge')).toHaveText('');
  await expect(links.nth(1).locator('.codex-working')).toBeVisible();
  run.status = 'failed';
  await page.clock.fastForward(5000);
  await expect(links.nth(2).locator('.badge')).toHaveText('1');
  await expect(links.nth(1).locator('.badge')).toHaveText('1');
  await expect(links.locator('.codex-working:visible')).toHaveCount(0);
  await expect(sheet).toContainText('Inspect the run in Desktop');
  await expect(card).toContainText('Run failed');
  assert.deepEqual(reads, [1, 2, 3]);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])), /private-fixture/);
});

test('a newer snapshot without access supersedes the first private lookup', async (t) => {
  const { page, origin } = await fixture(t, 1);
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let pending = false;
  await page.route('**/codex-runs?*', async (route) => {
    pending = true;
    await release.promise;
    await route.fulfill({ json: { available: true, run: {
      issue: board(20), status: 'failed', id: 'late-run', chatTitle: 'late-chat',
    } } });
  });
  await page.goto(origin);
  const card = page.locator('[data-issue="20"]');
  await card.click();
  await expect.poll(() => pending).toBe(true);
  await page.route('**/snapshot?*', (route) => route.fulfill({ json: {
    version: snapshot(1).version, at: new Date().toISOString(),
  } }));
  await page.locator('#refresh').click();
  await expect(page.locator('#refresh')).toBeEnabled();
  const settled = page.waitForEvent('requestfinished', (request) => request.url().includes('/codex-runs?'));
  release.resolve();
  await settled;
  await expect(card).toContainText('Ready');
  await expect(page.locator('#info')).not.toContainText(/late-run|late-chat/);
  await expect(page.getByRole('button', { name: 'Start with Codex' })).toBeHidden();
  await expect(page.locator('#filter-needs b')).toHaveText('0');
});

test('unchanged board revisions reconcile the open sheet, Stop dialog and access', async (t) => {
  const { page, origin } = await fixture(t, 1);
  await page.clock.install();
  const running = { id: 'run-A', issue: board(20), status: 'running' };
  const paused = { id: 'run-B', issue: board(20), status: 'awaiting-input' };
  let runs = [running];
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let reads = 0;
  await page.route('**/snapshot?*', (route) => {
    const data = snapshot(1);
    if (new URL(route.request().url()).searchParams.has('version')) delete data.roadmap;
    return route.fulfill({ json: { ...data, runs } });
  });
  await page.route('**/codex-runs?*', async (route) => {
    if (++reads > 1) await release.promise;
    await route.fulfill({ json: { available: true, run: { ...running, chatTitle: 'chat-A', threadId: 'thread-A', turnId: 'turn-A' } } });
  });
  await page.goto(origin);
  const card = page.locator('[data-issue="20"]');
  await card.click();
  const info = page.locator('#info');
  const start = info.getByRole('button', { name: 'Start with Codex' });
  const stop = info.getByRole('button', { name: 'Stop', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Stop Codex?' });
  const refresh = async () => {
    await page.locator('#refresh').click();
    await expect(page.locator('#refresh')).toBeEnabled();
  };
  await expect(info).toContainText('chat-A');
  await stop.click();
  await expect(dialog).toBeVisible();
  await page.clock.fastForward(3000);
  await expect.poll(() => reads).toBe(2);
  runs = [{ ...running, status: 'awaiting-input', stale: true }];
  await page.locator('#refresh').evaluate((node) => node.click());
  await expect(info).toContainText('Board status stale');
  await expect(dialog).toBeVisible();
  runs = [paused];
  await page.locator('#refresh').evaluate((node) => node.click());
  await expect(dialog).toBeHidden();
  await expect(info).toContainText('Reply in Desktop');
  await expect(info).toContainText('run-B');
  await expect(info).not.toContainText(/run-A|chat-A/);
  await expect(start).toBeDisabled();
  await expect(stop).toBeHidden();
  const settled = page.waitForEvent('requestfinished', (request) => request.url().includes('/codex-runs?'));
  release.resolve();
  await settled;
  await expect(info).toContainText('run-B');
  await expect(start).toBeDisabled();
  runs = undefined;
  await refresh();
  await expect(start).toBeHidden();
  await expect(stop).toBeHidden();
  await expect(info).not.toContainText(/run-A|chat-A|run-B|Reply in Desktop/);
  await expect(card).toContainText('Ready');
  await page.clock.fastForward(5000);
  assert.equal(reads, 2);
});

test('older foreground observations retain newer PR evidence without disabling sheet polling', async (t) => {
  const { page, origin } = await fixture(t, 2);
  await page.clock.install();
  const run = { issue: board(20), id: 'shared', status: 'awaiting-input', updatedAt: 1 };
  let reads = 0;
  await page.route('**/snapshot?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const n = Number(params.get('roadmap').split('/').at(-1));
    const data = snapshot(n);
    data.runs = [{ ...run, observed: n * 100, freshFor: 15000 }];
    if (run.status === 'completed') data.runs[0].outcome = n === 2 ? 'no-pr' : 'reconciling';
    return route.fulfill({ json: data });
  });
  await page.route('**/codex-runs?*', (route) => {
    reads++;
    const detail = { ...run, observed: 100, chatTitle: 'Shared chat' };
    if (run.status === 'completed') detail.outcome = 'reconciling';
    return route.fulfill({ json: { available: true, run: detail } });
  });
  await page.goto(origin);
  const card = page.locator('[data-issue="20"]');
  const start = page.getByRole('button', { name: 'Start with Codex' });
  await expect(card).toContainText('Input requested');
  await page.clock.fastForward(5000);
  await expect(page.locator('#roadmaps a').nth(1).locator('.badge')).toHaveText('1');
  await card.click();
  await expect(page.locator('#info')).toContainText('Shared chat');
  await expect(start).toBeDisabled();
  await page.clock.fastForward(3000);
  await expect.poll(() => reads).toBe(2);
  await page.clock.fastForward(3000);
  await expect.poll(() => reads).toBe(3);
  await page.keyboard.press('Escape');
  run.status = 'completed';
  run.updatedAt = 2;
  await page.clock.fastForward(51000);
  await expect(card).toContainText('Checking for PR');
  await page.clock.fastForward(5000);
  await expect(card).toContainText('Finished without a PR');
  await card.click();
  await expect(page.locator('#info')).toContainText('Shared chat');
  await expect(start).toBeEnabled();
  await expect(card).toContainText('Finished without a PR');
  await page.clock.fastForward(15000);
  await expect(card).toContainText('Ready');
});

test('footer stays at the viewport bottom on short boards and follows long boards above the issue panel', async (t) => {
  const { page, origin } = await fixture(t, 1);
  const data = snapshot(1);
  const [task] = data.roadmap.issues;
  data.roadmap.issues = Array.from({ length: 10 }, (_, index) => ({
    ...task, number: 20 + index, id: String(20 + index), path: new URL(board(20 + index)).pathname,
    after: index ? [String(19 + index)] : [], closed: index < 2, status: index < 2 ? 'done' : 'todo',
  }));
  await page.route('**/snapshot?*', (route) => route.fulfill({ json: data }));
  await page.goto(origin);
  const footer = page.locator('#build');
  const last = page.locator('[data-issue="29"]');
  const fits = async () => {
    const box = await footer.boundingBox();
    const { height } = page.viewportSize();
    assert.equal(Math.round(box.y + box.height), height);
    assert.equal(await page.evaluate(() => document.documentElement.scrollHeight), height);
  };
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.locator('#filter-ready').click();
    await expect(page.locator('.node:visible')).toHaveCount(1);
    await fits();
    await page.locator('#filter-active').click();
    await expect(page.locator('.node:visible')).toHaveCount(0);
    await fits();
    await page.locator('#filter-active').click();
    await page.locator('#history-toggle').click();
    await page.locator('#wave-1').click();
    await expect(page.locator('[data-issue="20"]')).toBeVisible();
    await expect(footer).not.toBeInViewport();
    await last.click();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const card = await last.boundingBox();
    const box = await footer.boundingBox();
    assert.ok(card.y + card.height <= box.y);
    assert.ok(box.y + box.height <= (await page.locator('#info').boundingBox()).y + 1);
    await page.keyboard.press('Escape');
    await page.locator('#wave-1').click();
    await page.locator('#history-toggle').click();
  }
  await page.locator('#roadmaps a').press('Delete');
  await expect(page.locator('#empty-tabs')).toBeVisible();
  await fits();
  await page.setViewportSize({ width: 375, height: 650 });
  await fits();
});
