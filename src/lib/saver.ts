// A set's edits on their way to the server. They go out 500 ms after the last one, one request at a
// time, and what piled up meanwhile goes in the next. Until the server has them they're kept in the
// tab's own storage too: over a reload, the login page, and going to another set and back.

import { toast } from '../../vendor/ewo/elements/toaster.js';
import { api, ApiError, type Draft, type SetDetail } from './api.ts';
import { t } from './i18n/index.svelte.ts';
import { SignedOut } from './session.ts';

const PAUSE = 500;
const AGAIN = 5000;
const key = (id: string) => `encore:unsaved:${id}`;

class Saver {
  /** The edited draft the server doesn't have yet. */
  waiting: Draft | null = null;
  /** The open page listens here for what the server made of it. */
  onsaved: ((fresh: SetDetail) => void) | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #sending: Promise<boolean> | null = null;
  #said = false;

  constructor(readonly id: string) {
    try {
      const kept = JSON.parse(sessionStorage.getItem(key(id)) ?? 'null');
      if (kept && Array.isArray(kept.tracks)) this.edit(kept);
    } catch {}
  }

  edit(draft: Draft) {
    this.waiting = draft;
    this.#keep(draft);
    this.#later(PAUSE);
  }

  /** Sends what's waiting; true once the server has everything. `aloud`: say it if it fails, even again. */
  async flush({ aloud = false, leaving = false } = {}): Promise<boolean> {
    clearTimeout(this.#timer);
    if (aloud) this.#said = false;
    while (this.#sending || this.waiting) {
      this.#sending ??= this.#send(this.waiting!, leaving);
      if (!(await this.#sending)) return false;
    }
    return true;
  }

  /** False when nothing more should go out for now. */
  async #send(draft: Draft, leaving: boolean): Promise<boolean> {
    try {
      const fresh = await api.save(this.id, draft, leaving);
      if (this.waiting === draft) {
        this.waiting = null;
        this.#keep(null);
      }
      this.#said = false;
      this.onsaved?.(fresh);
      return true;
    } catch (error) {
      // Refused for good: sending the same again can't help. It stays on the page, the next edit or
      // Publish tries once more, and a reload shows what Encore has.
      const refused = error instanceof ApiError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
      // A newer edit came in meanwhile: it holds the whole draft, so it goes next and this one doesn't matter any more.
      if (refused && this.waiting !== draft) return true;
      if (!(error instanceof SignedOut) && !this.#said) toast(t(refused ? 'set.refused' : 'set.notSaved'), { tone: 'bad' });
      this.#said = true;
      if (refused) this.#keep(null);
      else this.#later(AGAIN);
      return false;
    } finally {
      this.#sending = null;
    }
  }

  #later(ms: number) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.flush(), ms);
  }

  #keep(draft: Draft | null) {
    try {
      if (draft) sessionStorage.setItem(key(this.id), JSON.stringify(draft));
      else sessionStorage.removeItem(key(this.id));
    } catch {}
  }
}

const savers = new Map<string, Saver>();

export function saverOf(id: string): Saver {
  let saver = savers.get(id);
  if (!saver) savers.set(id, (saver = new Saver(id)));
  return saver;
}

// Closing the page or swiping the app away doesn't wait for the pause.
addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') for (const saver of savers.values()) if (saver.waiting) void saver.flush({ leaving: true });
}, { capture: true });
