// What Folio's browser-test runner needs to know about Encore (folio/e2e/README.md). From development/:
//   node folio/e2e/run.mjs encore         [--grep words] [--browser webkit]
// Local only, never in CI. A throwaway staging folder with the fixtures' sets, a library folder beside it,
// Access and Telegram off, and a stand-in for ffmpeg that only writes a file: nothing is downloaded,
// nothing goes near YouTube, Spotify or the synced share.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const infos = fileURLToPath(new URL('../fixtures/info/', import.meta.url));
const FIRST = 'QpVM_g6PPs8';
const LONG = '-bB5pJHmROM';
/** Sets that belong to one test in one browser each, so they don't get in each other's way. */
const NAMES = ['edits', 'publish', 'refuse', 'twice', 'other', 'login', 'typing', 'phone', 'late', 'reload', 'undo', 'no', 'newer'];
const own = (t, name) => `${t.engine.slice(0, 3)}${String(NAMES.indexOf(name)).padStart(8, '0')}`;

let folders;
function seed(data) {
  const staging = path.join(data, 'staging');
  const library = path.join(data, 'library');
  mkdirSync(staging, { recursive: true });
  mkdirSync(library, { recursive: true });
  folders ??= { staging, library }; // the runner starts a second server for some checks: its folders aren't ours
  const ids = readdirSync(infos).map((f) => f.replace('.info.json', ''));
  ids.forEach((id, i) => {
    copyFileSync(path.join(infos, `${id}.info.json`), path.join(staging, `${id}.info.json`));
    writeFileSync(path.join(staging, `${id}.opus`), '');
    // prettier-ignore
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `gradients=s=320x180:c0=${['0xff3ea5', '0xffb21c', '0x18e0c8', '0x1db954'][i % 4]}:c1=0x3a49ff:nb_colors=2:seed=${i + 1}:speed=0`, '-frames:v', '1', path.join(staging, `${id}-thumb.jpg`)]);
  });
  for (const [name, id] of ['chromium', 'webkit'].flatMap((engine) => NAMES.map((name) => [name, own({ engine }, name)]))) {
    writeFileSync(path.join(staging, `${id}.info.json`), JSON.stringify({ id, title: `Set for ${name}`, channel: 'Test DJ', duration: 600, description: '0:00 One - First\n2:00 Two - Second\n4:00 Three - Third\n6:00 Four - Fourth' }));
    writeFileSync(path.join(staging, `${id}.opus`), '');
    copyFileSync(path.join(staging, `${ids[0]}-thumb.jpg`), path.join(staging, `${id}-thumb.jpg`));
  }
  const ffmpeg = path.join(data, 'ffmpeg');
  writeFileSync(ffmpeg, '#!/bin/sh\nfor out; do :; done\n/bin/sleep 0.2\necho cut > "$out"\n', { mode: 0o755 });
  return { PATH: process.env.PATH, ENCORE_OPEN: '1', ENCORE_STAGING: staging, ENCORE_LIBRARY: library, ENCORE_DATA: path.join(data, 'data'), ENCORE_FFMPEG: ffmpeg };
}

async function open(t, name, options = {}) {
  const page = await t.page({ ...t.DESK, lang: 'en', ...options });
  await page.goto(`${t.base}/sets/${own(t, name)}`);
  await page.locator('.rows .row').first().waitFor();
  return page;
}
const setOf = async (t, name) => (await fetch(`${t.base}/api/sets/${own(t, name)}`)).json();
const titles = (page) => page.locator('.rows .row input.title').evaluateAll((all) => all.map((el) => el.value));
const said = (page, text) => page.locator('ewo-toaster').getByText(text).last().waitFor();
const filesOf = (t, name) => readdirSync(folders.library).filter((f) => f.includes(own(t, name)));
const FAILS = /Failed to load resource|Load failed|access control|ERR_FAILED|net::/i;
/** As Cloudflare Access answers once the login has run out: a redirect fetch may see and not follow. */
const signedOut = (page) =>
  page.evaluate(() => {
    window.fetch = async (_url, init) => {
      if (init?.redirect === 'manual') return { type: 'opaqueredirect', ok: false, status: 0 };
      throw new TypeError('Failed to fetch');
    };
  });
const loadsOf = (page) => {
  const seen = { loads: 0 };
  page.on('request', (r) => r.isNavigationRequest() && r.frame() === page.mainFrame() && seen.loads++);
  return seen;
};

export default {
  start: { env: ({ data }) => seed(data) },
  align: 'two panes that scroll on their own; the bar runs over the outer edges of both',
  pages: [
    { name: 'list', path: '/', ready: '.list-pane .row, .list-pane .empty' }, // offline it opens and says so
    { name: 'set', path: `/sets/${FIRST}`, ready: '.rows .row', offline: false },
    { name: 'set without a list', path: `/sets/${LONG}`, ready: '.sources', offline: false },
  ],
  storage: [{ key: 'encore:prefs', value: { language: 'de' } }],
  sheets: [{ name: 'settings', opener: (page) => page.locator('ewo-settings-button button') }],
  // Names, artists and what people wrote under a video are the same in both languages.
  sameWords: /^(Album|DJ|Titel|Tracks?|YouTube|#|.*@.*|Set for .*|Test DJ)$/,
  layoutSkip: ['.strip *'],
  // WebKit's word for a cover still being read for its colour when the page goes.
  quiet: [/[0-9a-f-]{36} due to access control checks/],

  tests: {
    'publishing sends what’s on the page, or nothing': async (t) => {
      const page = await open(t, 'refuse');
      t.quiet(FAILS);
      await page.route('**/api/sets/*', (route) => (route.request().method() === 'PUT' ? route.abort() : route.continue()));
      await page.locator('.row input.title').first().fill('Renamed');
      await page.locator('.actions .primary').click();
      await said(page, 'Your changes weren’t saved. Encore can’t be reached.');
      await page.waitForTimeout(800);
      assert.equal((await setOf(t, 'refuse')).status, 'waiting');
      assert.deepEqual(filesOf(t, 'refuse'), []);
      // The connection is back: the edit goes out by itself, and so does the set.
      await page.unroute('**/api/sets/*');
      await t.until(async () => (await setOf(t, 'refuse')).draft.tracks[0].title === 'Renamed', 'the edit to be sent again', 9000);
      await page.locator('.actions .primary').click();
      await t.until(async () => (await setOf(t, 'refuse')).status === 'published', 'the set to be published');
      assert.ok(filesOf(t, 'refuse').some((f) => f.includes('Renamed')));
    },
    'an edit from right before a reload is still there': async (t) => {
      const page = await open(t, 'reload');
      t.quiet(FAILS);
      await page.route('**/api/sets/*', (route) => (route.request().method() === 'PUT' ? route.abort() : route.continue()));
      await page.locator('.row input.title').nth(1).fill('Written just now');
      await page.waitForTimeout(100);
      await page.reload();
      await page.locator('.rows .row').first().waitFor();
      assert.equal((await titles(page))[1], 'Written just now');
      await page.unroute('**/api/sets/*');
      await t.until(async () => (await setOf(t, 'reload')).draft.tracks[1].title === 'Written just now', 'the edit to arrive', 9000);
    },
    'a slow answer doesn’t take back an edit': async (t) => {
      const page = await open(t, 'late');
      let hold = true;
      await page.route(`**/api/sets/${own(t, 'late')}`, async (route) => {
        if (route.request().method() !== 'GET' || !hold) return route.continue();
        hold = false;
        const response = await route.fetch();
        await new Promise((r) => setTimeout(r, 2500));
        await route.fulfill({ response });
      });
      // Edited on another device: the open page reads the set again.
      const { draft } = await setOf(t, 'late');
      await fetch(`${t.base}/api/sets/${own(t, 'late')}`, { method: 'PUT', body: JSON.stringify({ ...draft, albumArtist: 'Someone else' }) });
      await t.until(() => !hold, 'the page to notice', 8000);
      await page.locator('.row input.title').first().fill('Mine');
      await page.waitForTimeout(3500);
      assert.equal((await titles(page))[0], 'Mine');
    },
    'an edit from another device reaches the open page': async (t) => {
      const page = await open(t, 'other');
      const { draft } = await setOf(t, 'other');
      draft.tracks[2].title = 'From the phone';
      await fetch(`${t.base}/api/sets/${own(t, 'other')}`, { method: 'PUT', body: JSON.stringify(draft) });
      await t.until(async () => (await titles(page))[2] === 'From the phone', 'the edit to show', 9000);
    },
    'a double tap on × removes one track': async (t) => {
      const page = await open(t, 'twice');
      await page.locator('.row .remove').nth(1).dblclick();
      await page.waitForTimeout(300);
      assert.deepEqual(await titles(page), ['First', 'Third', 'Fourth']);
      await page.waitForTimeout(500);
      await page.locator('.row .remove').nth(1).click();
      assert.deepEqual(await titles(page), ['First', 'Fourth']);
    },
    'a removed track comes back where it was': async (t) => {
      const page = await open(t, 'undo', t.PHONE);
      await page.locator('.row .remove').nth(1).click();
      await said(page, 'Second removed');
      // Above the bar: a tap on Undo that comes too late mustn't land on Publish.
      const [toast, bar] = await Promise.all([page.locator('ewo-toaster').boundingBox(), page.locator('.actions').boundingBox()]);
      assert.ok(toast.y + toast.height <= bar.y, JSON.stringify([toast, bar]));
      assert.deepEqual(await titles(page), ['First', 'Third', 'Fourth']);
      await t.until(async () => (await setOf(t, 'undo')).draft.tracks.length === 3, 'the removal to be saved');
      await page.locator('ewo-toaster').getByText('Undo').click();
      assert.deepEqual(await titles(page), ['First', 'Second', 'Third', 'Fourth']);
      await t.until(async () => (await setOf(t, 'undo')).draft.tracks[1]?.title === 'Second', 'it to be saved again');
      assert.equal((await setOf(t, 'undo')).draft.tracks[1].start, 120);
    },
    'an edit Encore refuses isn’t sent over and over': async (t) => {
      const page = await open(t, 'no');
      t.quiet(FAILS);
      let tries = 0;
      await page.route('**/api/sets/*', (route) => (route.request().method() === 'PUT' ? (tries++, route.fulfill({ status: 400, json: { error: 'bad json' } })) : route.continue()));
      await page.locator('.row input.title').first().fill('Refused');
      await said(page, 'Encore didn’t accept your last change. Reload the page to see what it has.');
      await page.waitForTimeout(6000);
      assert.equal(tries, 1);
      await page.locator('.actions .primary').click(); // tries once more, and publishes nothing else
      await t.until(() => tries === 2, 'Publish to try again');
      assert.equal((await setOf(t, 'no')).status, 'waiting');
      await page.reload();
      await page.locator('.rows .row').first().waitFor();
      assert.equal((await titles(page))[0], 'First');
    },
    'an edit made while the one before is refused still gets there': async (t) => {
      const page = await open(t, 'newer');
      t.quiet(FAILS);
      let tries = 0;
      await page.route('**/api/sets/*', async (route) => {
        if (route.request().method() !== 'PUT' || ++tries > 1) return route.continue();
        await new Promise((r) => setTimeout(r, 1500)); // long enough for the next edit and its pause
        await route.fulfill({ status: 400, json: { error: 'bad json' } });
      });
      const title = page.locator('.row input.title').first();
      await title.fill('Refused');
      await t.until(() => tries === 1, 'the first edit on its way');
      await title.fill('Newer');
      await t.until(async () => (await setOf(t, 'newer')).draft.tracks[0].title === 'Newer', 'the newer edit to be saved', 5000);
      assert.equal(await page.locator('ewo-toaster').getByText('Encore didn’t accept').count(), 0);
    },
    'a time without a colon, as a phone’s number pad gives it': async (t) => {
      const page = await open(t, 'edits', t.PHONE);
      const time = page.locator('.row input.time').nth(1);
      await time.fill('245');
      await time.blur();
      await t.until(async () => (await time.inputValue()) === '2:45', 'the time to be read');
      await t.until(async () => (await setOf(t, 'edits')).draft.tracks[1].start === 165, 'the time to be saved');
    },
    'the arrow back is the browser’s Back, once': async (t) => {
      const page = await t.page({ ...t.PHONE, lang: 'en' });
      await page.goto('about:blank');
      await page.goto(`${t.base}/`);
      await page.locator('.list-pane .row').nth(6).scrollIntoViewIfNeeded();
      const at = await page.locator('.list-pane').evaluate((el) => el.scrollTop);
      await page.locator('.list-pane .row').nth(6).click();
      await page.locator('.back').waitFor();
      const length = await page.evaluate(() => history.length);
      await page.locator('.back').evaluate((el) => (el.click(), el.click()));
      await page.locator('.list-pane .row').first().waitFor();
      await page.waitForTimeout(300);
      assert.equal(new URL(page.url()).pathname, '/');
      assert.equal(await page.evaluate(() => history.length), length);
      assert.equal(await page.locator('.list-pane').evaluate((el) => el.scrollTop), at, 'the list starts over');
      // From a link to the set: the list takes its place, and nothing leaves Encore.
      await page.goto(`${t.base}/sets/${own(t, 'phone')}`);
      await page.locator('.back').click();
      await page.locator('.list-pane .row').first().waitFor();
      assert.equal(new URL(page.url()).pathname, '/');
    },
    'a set that isn’t there has a way back on a phone': async (t) => {
      const page = await t.page({ ...t.PHONE, lang: 'en' });
      t.quiet(FAILS);
      await page.goto(`${t.base}/sets/NotASetAtAl`);
      await page.getByText('This set can’t be loaded.').waitFor();
      await page.locator('.back').click();
      await page.locator('.list-pane .row').first().waitFor();
    },
    'a login that has run out leads to the login, once': async (t) => {
      const page = await open(t, 'login');
      t.quiet(FAILS);
      const seen = loadsOf(page);
      // An edit made meanwhile comes back with the page.
      await page.locator('.row input.title').first().fill('Kept');
      await signedOut(page);
      await page.locator('.row input.title').first().blur();
      await t.until(() => seen.loads === 1, 'the page to load anew', 9000);
      await page.locator('.rows .row').first().waitFor();
      assert.equal((await titles(page))[0], 'Kept');
      await signedOut(page);
      await page.waitForTimeout(6000);
      assert.equal(seen.loads, 1, 'it goes round in circles');
    },
    'a login that has run out leaves a field being typed in alone': async (t) => {
      const page = await open(t, 'typing');
      const seen = loadsOf(page);
      await page.locator('.row input.artist').first().focus();
      await signedOut(page);
      await said(page, 'Your sign-in has run out.');
      assert.equal(seen.loads, 0);
      await page.locator('.actions .primary').click();
      await said(page, 'Your sign-in has run out, so nothing was done.');
      assert.equal(seen.loads, 0);
    },
    'publish, change, publish again and remove': async (t) => {
      const page = await open(t, 'publish');
      await page.locator('.actions .primary').dblclick();
      await page.locator('.progress').waitFor();
      await page.getByRole('button', { name: 'Published', exact: true }).waitFor();
      assert.equal(filesOf(t, 'publish').length, 5);
      await page.locator('.row input.title').nth(3).fill('Last one');
      await page.getByRole('button', { name: 'Publish changes' }).click();
      await t.until(() => filesOf(t, 'publish').some((f) => f.includes('Last one')), 'the renamed file');
      await page.getByRole('button', { name: 'Published', exact: true }).waitFor();
      assert.equal(filesOf(t, 'publish').length, 5, 'the old name is gone');
      page.on('dialog', (dialog) => dialog.accept());
      await page.getByRole('button', { name: 'Remove from Spotify' }).click();
      await said(page, 'Removed.');
      assert.deepEqual(filesOf(t, 'publish'), []);
    },
  },
};
