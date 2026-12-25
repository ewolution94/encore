// Publishing a set: the trimmed set encoded once (MP3, CBR 320, no bit reservoir), then cut into
// its tracks at frame boundaries without encoding again, so nothing pads the joins and Spotify plays
// them through (plans/encore.md, Phase 0's gap tests). Beside the tracks goes the whole set as one
// file, track 0: Spotify's iPhone app leaves a short gap between local files, which no cut can help.
// Everything is tagged, with the set's cover, then moved into the library each under a temporary
// dot-name first, so Drive and Spotify never see half a file.

import { copyFile, mkdir, readdir, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { cutPlan } from '../shared/tracklist.mjs';
import { runFfmpeg } from './ffmpeg.mjs';

/** The end of a copy that isn't in place yet. */
const UNFINISHED = '.encore-tmp';

/** A name that Windows, Drive and Spotify all take: no reserved characters, no trailing dot or
 *  space, each part cut at a word. */
export function cleanPart(text, max) {
  let part = String(text ?? '')
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (part.length > max) part = part.slice(0, max).replace(/\s+\S*$/, '') || part.slice(0, max);
  return part.replace(/[. ]+$/, '').trim();
}

/** "<album> - 07 - <artist> - <title> [<video id>].mp3"; the id keeps two sets' files apart and
 *  tells Encore which files are its own. */
export function trackFileName({ id, album, number, total, artist, title }) {
  const digits = String(total).length < 2 ? 2 : String(total).length;
  const parts = [cleanPart(album, 60) || id, String(number).padStart(digits, '0'), cleanPart(artist, 40), cleanPart(title, 60)].filter(Boolean);
  return `${parts.join(' - ')} [${id}].mp3`;
}

/** The whole set's title; its track number is 0, so it leads the set in Spotify. */
export const FULL_SET = 'Full set';

/** Every track as it will be tagged and named: the list's artist, else the set's DJ. */
export function trackTags(id, draft) {
  const tracks = draft.tracks.length ? draft.tracks : [{ start: draft.trimIn ?? 0, artist: '', title: draft.album }];
  const total = tracks.length;
  return tracks.map((track, i) => {
    const artist = String(track.artist ?? '').trim() || draft.albumArtist;
    const title = String(track.title ?? '').trim() || `Track ${i + 1}`;
    return {
      number: i + 1,
      total,
      artist,
      title,
      file: trackFileName({ id, album: draft.album, number: i + 1, total, artist, title }),
    };
  });
}

/**
 * @param {{
 *   id: string, audio: string, thumb?: string | null, duration: number, draft: any,
 *   libraryDir: string, workDir: string, ffmpeg: string,
 *   known?: string[],  the set's files in the library from before
 *   onProgress?: (phase: 'encoding' | 'cutting' | 'copying', done: number) => void,
 *   signal?: AbortSignal,
 * }} job
 * @returns {Promise<string[]>} the file names written into the library
 */
export async function publishSet({ id, audio, thumb = null, duration, draft, libraryDir, workDir, ffmpeg, known = [], onProgress = () => {}, signal }) {
  const trimIn = draft.trimIn ?? 0;
  const end = draft.trimOut ?? duration;
  const plan = cutPlan(draft.tracks, { duration, trimIn, trimOut: draft.trimOut });
  const tags = trackTags(id, draft);
  const dir = path.join(workDir, id);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  try {
    const whole = path.join(dir, 'whole.mp3');
    onProgress('encoding', 0);
    // prettier-ignore
    await runFfmpeg(ffmpeg, [
      '-ss', String(trimIn), '-t', String(end - trimIn), '-i', audio,
      '-vn', '-map_metadata', '-1', '-ar', '44100', '-ac', '2',
      '-c:a', 'libmp3lame', '-b:a', '320k', '-reservoir', '0', whole,
    ], { onSeconds: (s) => onProgress('encoding', Math.min(1, s / (end - trimIn))), signal });

    // The cover: a square from the middle of Pinchflat's thumbnail. YouTube's smaller thumbnails are
    // 4:3 with the 16:9 picture between bars, so the square is as high as the picture, not the image.
    // Without one, or if it fails, the tracks go out without a cover.
    let cover = null;
    if (thumb) {
      cover = path.join(dir, 'cover.jpg');
      // prettier-ignore
      await runFfmpeg(ffmpeg, [
        '-i', thumb, '-vf', "crop='min(ih,iw*9/16)':'min(ih,iw*9/16)',scale=720:720", '-frames:v', '1', '-q:v', '3', cover,
      ], { timeoutMs: 60_000, signal }).catch((error) => {
        if (signal?.aborted) throw error;
        cover = null;
      });
    }

    const parts = [];
    for (const [i, cut] of plan.entries()) {
      const tag = tags[i];
      const out = path.join(dir, `${String(i + 1).padStart(4, '0')}.mp3`);
      // The first part takes no -ss and the last no -to: an -ss of 0 drops the encoder's priming
      // frame, which sits before zero (learnings/projects/encore.md).
      // prettier-ignore
      await runFfmpeg(ffmpeg, [
        '-i', whole,
        // The cover's one frame gets the cut's start as its time, or the -ss drops it with the audio
        // before the cut (the audio comes out byte for byte the same).
        ...(cover ? ['-itsoffset', cut.from.toFixed(3), '-i', cover] : []),
        ...(i === 0 ? [] : ['-ss', cut.from.toFixed(3)]),
        ...(cut.to === null ? [] : ['-to', cut.to.toFixed(3)]),
        ...(cover ? ['-map', '0:a', '-map', '1:v', '-disposition:v:0', 'attached_pic', '-metadata:s:v', 'comment=Cover (front)'] : []),
        '-c', 'copy', '-write_xing', '0', '-map_metadata', '-1', '-id3v2_version', '3',
        '-metadata', `title=${tag.title}`, '-metadata', `artist=${tag.artist}`,
        '-metadata', `album=${draft.album}`, '-metadata', `album_artist=${draft.albumArtist}`,
        '-metadata', `track=${tag.number}/${tag.total}`, out,
      ], { timeoutMs: 120_000, signal });
      parts.push({ from: out, name: tag.file });
      onProgress('cutting', (i + 1) / plan.length);
    }

    // The whole set as one file too, when there's more than one track: the same encode, tagged.
    if (plan.length > 1) {
      const full = path.join(dir, 'full.mp3');
      // prettier-ignore
      await runFfmpeg(ffmpeg, [
        '-i', whole, ...(cover ? ['-i', cover] : []), '-map', '0:a',
        ...(cover ? ['-map', '1:v', '-disposition:v:0', 'attached_pic', '-metadata:s:v', 'comment=Cover (front)'] : []),
        '-c', 'copy', '-map_metadata', '-1', '-id3v2_version', '3',
        '-metadata', `title=${FULL_SET}`, '-metadata', `artist=${draft.albumArtist}`,
        '-metadata', `album=${draft.album}`, '-metadata', `album_artist=${draft.albumArtist}`,
        '-metadata', `track=0/${tags.length}`, full,
      ], { timeoutMs: 600_000, signal });
      const name = trackFileName({ id, album: draft.album, number: 0, total: tags.length, artist: draft.albumArtist, title: FULL_SET });
      parts.push({ from: full, name });
    }

    await mkdir(libraryDir, { recursive: true });
    // All of it beside the library's files first, then into place: a disk that fills up halfway must
    // not leave half a set in Spotify that Encore doesn't know of.
    const temporary = (part) => path.join(libraryDir, `.${part.name}${UNFINISHED}`);
    const placed = [];
    try {
      for (const [i, part] of parts.entries()) {
        signal?.throwIfAborted();
        await copyFile(part.from, temporary(part));
        onProgress('copying', (i + 1) / parts.length);
      }
      for (const part of parts) {
        await rename(temporary(part), path.join(libraryDir, part.name));
        placed.push(part.name);
      }
    } catch (error) {
      for (const part of parts) await unlink(temporary(part)).catch(() => {});
      await removeFiles(libraryDir, placed.filter((name) => !known.includes(name)));
      throw error;
    }
    return parts.map((p) => p.name);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Takes a set's files out of the library; one already gone is fine. Only names, never paths.
 *  Returns the ones that are still there. */
export async function removeFiles(libraryDir, files) {
  const left = [];
  for (const name of files) {
    if (name !== path.basename(name) || !name.endsWith('.mp3')) continue;
    await unlink(path.join(libraryDir, name)).catch((error) => {
      if (error.code !== 'ENOENT') left.push(name);
    });
  }
  return left;
}

/** What a server that stopped in the middle of a publish left behind: its work folder, and Encore's
 *  own unfinished copies in the library. */
export async function sweepLeftovers({ libraryDir, workDir }) {
  await rm(workDir, { recursive: true, force: true });
  const names = await readdir(libraryDir).catch(() => []);
  for (const name of names) if (name.startsWith('.') && name.endsWith(UNFINISHED)) await unlink(path.join(libraryDir, name)).catch(() => {});
}
