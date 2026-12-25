// Encore is behind Cloudflare Access, and a login ends while a page is open: every request is then
// answered with the way to the login page, which a fetch can't follow. Loading the page anew can, and an
// app on the home screen has no reload button to do it with. The page does it by itself while it only
// reads or saves edits (those are kept over the reload, saver.ts); while a field is being typed in, or
// when something asked for was refused, it says so and leaves the moment to the person.

import { toast } from '../../vendor/ewo/elements/toaster.js';
import { t } from './i18n/index.svelte.ts';

const KEY = 'encore:signin';
const ONCE_EVERY = 60_000;
/** A request that takes longer has got lost (a laptop that slept): the next one asks anew. */
const PATIENCE = 20_000;

/** Thrown when the login has run out: the page has said so already. */
export class SignedOut extends Error {}

const typing = () => {
  const at = document.activeElement;
  return at?.matches('input, textarea') || [...document.querySelectorAll('textarea')].some((field) => field.value !== '');
};

let refused = false;
let saidAt = -Infinity;

function signIn(asked: boolean) {
  refused ||= asked;
  if (!refused && !typing()) {
    try {
      // Not in circles, should the page itself come through and its data not.
      if (Date.now() - Number(sessionStorage.getItem(KEY) ?? 0) > ONCE_EVERY) {
        sessionStorage.setItem(KEY, String(Date.now()));
        location.reload();
      }
      return;
    } catch {
      // Storage blocked: no telling a circle from a first time, so the page asks.
    }
  }
  if (!asked && performance.now() - saidAt < ONCE_EVERY) return;
  saidAt = performance.now();
  toast(t(asked ? 'signin.notDone' : 'signin.over'), { tone: 'bad', duration: 12_000, action: { label: t('signin.go'), run: () => location.reload() } });
}

/** A fetch with a deadline that notices a login that has run out. `asked`: a button was pressed for
 *  it, so it has to say that nothing came of it. */
export async function request(path: string, init: RequestInit = {}, { asked = false, patience = PATIENCE } = {}): Promise<Response> {
  const res = await fetch(path, { ...init, redirect: 'manual', signal: AbortSignal.timeout(patience) });
  // 403 comes from Encore's own check of the login (server/access.mjs).
  if (res.type !== 'opaqueredirect' && res.status !== 403) {
    refused = false;
    return res;
  }
  signIn(asked);
  throw new SignedOut('signed out');
}
