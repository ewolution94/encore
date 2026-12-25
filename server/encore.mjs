// Encore's core, shared by the production server and the dev server: the scan of staging (once a
// minute), the sets and their drafts, and the publish queue (one job at a time).

import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { checkTracks, guessNames } from '../shared/tracklist.mjs';
import { withDeadline } from './deadline.mjs';
import { publishSet, removeFiles, sweepLeftovers, trackTags } from './publish.mjs';
import { defaultSource, sourcesOf } from './sources.mjs';
import { readInfo, readStaging } from './staging.mjs';
import { openStore } from './store.mjs';

const SCAN_DEADLINE = 60_000;
const LIMITS = { text: 300, tracks: 500 };

/** A draft as the page sent it, made safe to store: known fields, sane types, bounded sizes. */
export function cleanDraft(input, duration) {
  const text = (value, max = LIMITS.text) => String(value ?? '').slice(0, max);
  const time = (value) => (Number.isFinite(value) && value >= 0 ? Math.min(value, duration) : null);
  const tracks = Array.isArray(input?.tracks) ? input.tracks.slice(0, LIMITS.tracks) : [];
  return {
    album: text(input?.album, 200),
    albumArtist: text(input?.albumArtist, 200),
    trimIn: time(input?.trimIn) ?? 0,
    trimOut: time(input?.trimOut),
    tracks: tracks.map((t) => ({ start: time(t?.start), artist: text(t?.artist), title: text(t?.title) })),
    source: input?.source == null ? null : text(input.source, 100),
  };
}

/** What the page needs to say about a draft against what was published. */
function sameDraft(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A draft's fingerprint: an open page sees by it that the draft was edited somewhere else. */
const revOf = (draft) => createHash('sha1').update(JSON.stringify(draft)).digest('base64url').slice(0, 12);

/** Why a publish failed, in words the page can put after "Publishing failed:". */
function reason(error) {
  if (error.name === 'FfmpegError') return error.message;
  if (error.code === 'ENOSPC') return 'no space left on the NAS.';
  return error.code ? `the library can’t be written (${error.code}).` : 'something went wrong; the server’s log says what.';
}

/** A publish the server broke off is taken up this often; then something about it stops the server. */
const MAX_TRIES = 2;

export function createEncore({ stagingDir, libraryDir, dataDir, ffmpeg = 'ffmpeg', telegram, scanEveryMs = 60_000, log = console }) {
  mkdirSync(dataDir, { recursive: true });
  const store = openStore(path.join(dataDir, 'encore.db'));
  const workDir = path.join(dataDir, 'work');
  let downloads = new Map();
  const scanState = { finishedAt: 0, error: null };
  let scanning;
  let timer;
  /** Downloads whose info can't be read (half written, damaged), so each is logged once. */
  const unreadable = new Set();

  async function scanOnce() {
    downloads = await readStaging(stagingDir);
    const fresh = [];
    for (const [id, download] of downloads) {
      // One that can't be read is left for the next scan; it mustn't keep the others from being found.
      const info = await readInfo(download.info).catch((error) => {
        if (!unreadable.has(id)) log.error(`Info of ${id} can't be read: ${error.message}`);
        unreadable.add(id);
        return null;
      });
      if (!info) continue;
      unreadable.delete(id);
      const meta = { id, title: info.title, channel: info.channel, duration: info.duration, url: info.url };
      const known = store.get(id);
      if (known) {
        if (known.missing || known.title !== meta.title || known.duration !== meta.duration) store.updateMeta(meta, false);
        continue;
      }
      const source = defaultSource(sourcesOf(info));
      const names = guessNames(info);
      const draft = { ...names, trimIn: 0, trimOut: null, tracks: source?.tracks ?? [], source: source?.key ?? null };
      if (store.insert(meta, draft)) fresh.push({ ...meta, trackCount: draft.tracks.length, sourceLabel: source?.label ?? '' });
    }
    for (const set of store.all()) {
      if (!set.missing && !downloads.has(set.id)) store.markMissing(set.id);
    }
    if (fresh.length) {
      log.info(`Found ${fresh.length} new set(s): ${fresh.map((s) => s.id).join(', ')}`);
      void telegram?.notify(fresh);
    }
    return fresh.length;
  }

  /** One scan at a time; a call during a scan joins it. Every scan ends on its deadline. */
  function scan() {
    scanning ??= withDeadline(SCAN_DEADLINE, () => scanOnce())
      .then((found) => {
        scanState.error = null;
        return found;
      })
      .catch((error) => {
        scanState.error = error.code === 'ENOENT' ? 'staging folder missing' : error.name === 'DeadlineError' ? 'timeout' : 'failed';
        log.error(`Scan: ${error.message}`);
        return 0;
      })
      .finally(() => {
        scanState.finishedAt = Date.now();
        scanning = undefined;
      });
    return scanning;
  }

  function loop() {
    timer = setTimeout(async () => {
      await scan();
      loop();
    }, scanEveryMs);
  }

  // The publish queue: one job at a time, in the order asked.
  const queue = [];
  let current = null;
  let working = null;
  const stopping = new AbortController();

  async function runJob({ id, draft, tries = 0 }) {
    const set = store.get(id);
    if (!set) return;
    const download = downloads.get(id);
    if (!download) {
      store.setError(id, 'the download is gone from staging.');
      return;
    }
    if (tries >= MAX_TRIES) {
      store.setError(id, 'the server stopped in the middle of it, more than once.');
      return;
    }
    store.setJobTries(id, tries + 1);
    current = { id, phase: 'encoding', done: 0 };
    try {
      const files = await publishSet({
        id,
        audio: download.audio,
        thumb: download.thumb,
        duration: set.duration,
        draft,
        libraryDir,
        workDir,
        ffmpeg,
        known: set.files,
        signal: stopping.signal,
        onProgress: (phase, done) => {
          current = { id, phase, done };
        },
      });
      // Old names that won't go stay on the set's list, so the next publish or removal tries again.
      const left = await removeFiles(libraryDir, set.files.filter((name) => !files.includes(name)));
      if (left.length) log.error(`Publishing ${id}: ${left.length} old file(s) couldn't be removed`);
      store.markPublished(id, draft, [...files, ...left]);
      log.info(`Published ${id}: ${files.length} file(s)`);
    } catch (error) {
      if (stopping.signal.aborted) return;
      store.setError(id, reason(error));
      log.error(`Publishing ${id} failed: ${error.message}${error.tail ? `\n${error.tail}` : ''}`);
    }
  }

  function work() {
    working ??= (async () => {
      while (queue.length && !stopping.signal.aborted) {
        const job = queue.shift();
        // Never past here: a throw would end the server, and the queue with it.
        await runJob(job).catch((error) => log.error(`Publishing ${job.id}: ${error.message}`));
        current = null;
        // Stopped on purpose (a deploy): the next server starts it over, and it doesn't count as a try.
        if (stopping.signal.aborted) store.setJobTries(job.id, 0);
        else store.dropJob(job.id);
      }
    })()
      .catch((error) => log.error(`Publish queue: ${error.message}`))
      .finally(() => {
        working = null;
        if (queue.length && !stopping.signal.aborted) work();
      });
  }

  function jobOf(id) {
    if (current?.id === id) return current;
    const position = queue.findIndex((job) => job.id === id);
    return position === -1 ? null : { id, phase: 'queued', done: 0, position };
  }

  function summary(set) {
    return {
      id: set.id,
      title: set.title,
      channel: set.channel,
      duration: set.duration,
      status: set.status,
      missing: set.missing,
      album: set.draft.album,
      albumArtist: set.draft.albumArtist,
      trackCount: set.draft.tracks.length,
      source: set.draft.source,
      changed: set.status === 'published' && !sameDraft(set.draft, set.published),
      rev: revOf(set.draft),
      error: set.error,
      foundAt: set.foundAt,
      publishedAt: set.publishedAt,
      job: jobOf(set.id),
    };
  }

  return {
    store,
    scan,
    start() {
      void sweepLeftovers({ libraryDir, workDir })
        .catch((error) => log.error(`Leftovers: ${error.message}`))
        .then(scan)
        .then(() => {
          // What was asked for before a restart, in its order; never twice what was asked meanwhile.
          const before = store.jobs().filter((job) => !jobOf(job.id));
          queue.unshift(...before);
          if (before.length) work();
          loop();
        });
    },
    async stop() {
      clearTimeout(timer);
      stopping.abort();
      await working;
      store.close();
    },
    list: () => store.all().map(summary),
    async detail(id) {
      const set = store.get(id);
      if (!set) return null;
      const download = downloads.get(id);
      const sources = download ? await readInfo(download.info).then(sourcesOf, () => []) : [];
      return { ...summary(set), url: set.url, draft: set.draft, published: set.published, files: set.files, sources, tags: trackTags(id, set.draft) };
    },
    saveDraft(id, input) {
      const set = store.get(id);
      if (!set) return null;
      store.saveDraft(id, cleanDraft(input, set.duration));
      return store.get(id);
    },
    /** Queues a publish; refuses a draft with errors or a download that's gone. */
    publish(id) {
      const set = store.get(id);
      if (!set) return { ok: false, status: 404, error: 'not-found' };
      if (set.missing || !downloads.has(id)) return { ok: false, status: 409, error: 'missing', message: 'The download is gone from staging.' };
      const issues = checkTracks(set.draft.tracks, { duration: set.duration, trimIn: set.draft.trimIn, trimOut: set.draft.trimOut }).filter((i) => i.level === 'error');
      if (issues.length) return { ok: false, status: 422, error: 'draft', issues };
      if (!jobOf(id)) {
        // The draft as it is now: edits made while it waits are changes to publish later.
        store.addJob(id, set.draft);
        queue.push({ id, draft: set.draft });
      }
      store.setError(id, null);
      work();
      return { ok: true };
    },
    async remove(id) {
      const set = store.get(id);
      if (!set) return { ok: false, status: 404, error: 'not-found' };
      if (jobOf(id)) return { ok: false, status: 409, error: 'busy', message: 'Wait until publishing is done.' };
      const left = await removeFiles(libraryDir, set.files);
      if (left.length) {
        store.setFiles(id, left);
        return { ok: false, status: 500, error: 'files', message: 'Some files couldn’t be removed.' };
      }
      store.markRemoved(id);
      return { ok: true };
    },
    thumb: (id) => downloads.get(id)?.thumb ?? null,
    status: () => ({ scannedAt: scanState.finishedAt ? new Date(scanState.finishedAt).toISOString() : null, scanError: scanState.error, job: current, queued: queue.length, telegram: Boolean(telegram?.enabled) }),
    /** Alive means a scan has finished (well or badly) recently: a hung loop shows here. */
    healthy: () => scanState.finishedAt === 0 || Date.now() - scanState.finishedAt < scanEveryMs * 3 + SCAN_DEADLINE,
  };
}
