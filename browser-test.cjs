/* global document, scrollY */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('@playwright/test');
const { service } = require('./server.cjs');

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
