<script lang="ts">
  import { onMount } from 'svelte';
  import { RefreshCw } from '@lucide/svelte';
  import { toast } from '../vendor/ewo/elements/toaster.js';
  import { api, type SetSummary } from './lib/api.ts';
  import { loadCensus } from './lib/census.ts';
  import { t, tn } from './lib/i18n/index.svelte.ts';
  import { ui } from './lib/prefs.svelte.ts';
  import { SignedOut } from './lib/session.ts';
  import { ensureTint, tintStyle } from './lib/tint.svelte.ts';
  import SetList from './components/SetList.svelte';
  import SetView from './components/SetView.svelte';
  import Settings from './components/Settings.svelte';

  const idFromPath = () => /^\/sets\/([\w-]{11})$/.exec(location.pathname)?.[1] ?? null;

  let sets = $state<SetSummary[]>([]);
  let loaded = $state(false);
  let offline = $state(false);
  let scanning = $state(false);
  let selected = $state<string | null>(idFromPath());

  const wide = matchMedia('(min-width: 900px)');
  /** A step back that's under way: a double tap must not take two. */
  let leaving = false;

  const summary = $derived(sets.find((s) => s.id === selected) ?? null);
  const waiting = $derived(sets.filter((s) => s.status === 'waiting').length);

  // Every cover is tinted with its own set's colour, and the open set tints the page.
  $effect(() => {
    for (const set of sets) ensureTint(set.id);
  });

  function select(id: string | null) {
    if (id === selected) return;
    // A phone's way back to the list is the one the browser's Back takes: no second list behind it.
    if (!id && !wide.matches) {
      if (leaving) return;
      if (history.state?.inside) {
        leaving = true;
        history.back();
      } else {
        // Opened on the set itself (Telegram's link): the list takes its place.
        selected = null;
        history.replaceState(null, '', '/');
      }
      return;
    }
    selected = id;
    history.pushState({ inside: true }, '', id ? `/sets/${id}` : '/');
  }

  // An answer that comes after a newer one is old news.
  let asked = 0;
  let known = 0;
  async function refresh() {
    const mine = ++asked;
    try {
      const fresh = await api.sets();
      if (mine < known) return;
      known = mine;
      sets = fresh;
      loaded = true;
      offline = false;
    } catch (error) {
      if (mine >= known && !(error instanceof SignedOut)) offline = true;
    }
  }

  async function scan() {
    scanning = true;
    try {
      const { found } = await api.scan();
      await refresh();
      toast(found ? tn('app.found', found) : t('app.nothingNew'));
    } catch (error) {
      if (!(error instanceof SignedOut)) toast(t('app.unreachable'), { tone: 'bad' });
    } finally {
      scanning = false;
    }
  }

  onMount(() => {
    const onPop = () => {
      leaving = false;
      selected = idFromPath();
    };
    addEventListener('popstate', onPop);
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    // Faster while something is publishing, so its progress moves.
    let first = true;
    const poll = async () => {
      await refresh();
      if (first) {
        first = false;
        // The first screen is in (or the error): the splash can lift.
        requestAnimationFrame(() => dispatchEvent(new Event('splash:ready')));
      }
      // Counted once the first route has settled (a wide screen opens a set by itself, below).
      queueMicrotask(loadCensus);
      if (stopped) return;
      timer = setTimeout(poll, sets.some((s) => s.job) ? 1000 : 5000);
    };
    void poll();
    // `,` opens the settings, as in the other apps, unless the key is being typed into a field.
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (e.key !== ',' || e.metaKey || e.ctrlKey || e.altKey || target.closest('input, textarea, [contenteditable]')) return;
      e.preventDefault();
      ui.settings = true;
    };
    addEventListener('keydown', onKey);
    return () => {
      stopped = true;
      clearTimeout(timer);
      removeEventListener('popstate', onPop);
      removeEventListener('keydown', onKey);
    };
  });

  // On a wide screen the newest set waiting opens by itself; a phone starts on the list.
  $effect(() => {
    if (selected || !loaded || !sets.length || !wide.matches) return;
    selected = (sets.find((s) => s.status === 'waiting') ?? sets[0]).id;
    history.replaceState(history.state, '', `/sets/${selected}`);
  });
</script>

<div class="app tinted" class:open={selected !== null} style={tintStyle(selected)}>
  <header class="bar">
    <a class="brand" href="/" aria-label={t('app.home')} onclick={(e) => (e.preventDefault(), select(null))}>Encore<span class="dot">.</span></a>
    {#if loaded}
      <span class="count mono">{t('app.waiting', { count: waiting })}</span>
    {/if}
    <span class="spacer"></span>
    {#if offline}
      <span class="offline">{t('app.offline')}</span>
    {/if}
    <button class="button quiet" onclick={scan} disabled={scanning} title={t('app.scanTitle')}>
      <RefreshCw size={15} class={scanning ? 'spin' : ''} />
      <span class="scan-label">{t('app.scan')}</span>
    </button>
    <!-- Its own <button> inside takes the keys and names itself (after <html lang>); the click bubbles out. -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <ewo-settings-button onclick={() => (ui.settings = true)}></ewo-settings-button>
  </header>

  <aside class="list-pane" aria-label={t('list.label')}>
    <SetList {sets} {loaded} {offline} {selected} onselect={select} />
  </aside>

  <main class="detail-pane">
    {#if selected}
      {#key selected}
        <SetView id={selected} {summary} onback={() => select(null)} onchange={refresh} />
      {/key}
    {:else if loaded && sets.length}
      <p class="hint">{t('app.pick')}</p>
    {/if}
  </main>
</div>

<Settings />

<style>
  /* The working area stops at 1920 px and stays in the middle (the user's ultrawide, 2026-10-29); only
     grounds and rules run on to the edges: the bar, the list's ground on the left, the set's wash and
     the action bar on the right. --side is that extra, on each side, and 0 up to 1920 px. */
  .app {
    --bar: 52px;
    --list: 360px;
    --side: max(0px, (100vw - 1920px) / 2);
    display: grid;
    grid-template-columns: calc(var(--side) + var(--list)) minmax(0, 1fr);
    grid-template-rows: var(--bar) minmax(0, 1fr);
    height: 100dvh;
  }

  .bar {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    gap: var(--ewo-space-3);
    padding: 0 calc(var(--side) + var(--ewo-space-3)) 0 calc(var(--side) + var(--ewo-space-4));
    border-bottom: 1px solid var(--ewo-line);
    background: var(--ewo-bg);
  }

  .brand {
    font-weight: 900;
    font-size: 21px;
    letter-spacing: -0.035em;
    text-decoration: none;
  }

  .dot {
    color: var(--tint);
    transition: color var(--ewo-dur-3) var(--ewo-ease);
  }

  .count {
    font-size: var(--ewo-text-xs);
    color: var(--ewo-fg-3);
  }

  .spacer {
    flex: 1;
  }

  .offline {
    font-size: var(--ewo-text-xs);
    color: var(--ewo-bad);
  }

  .bar :global(.spin) {
    animation: spin 0.8s linear infinite;
  }

  @keyframes spin {
    to {
      rotate: 1turn;
    }
  }

  .list-pane {
    min-height: 0;
    overflow-y: auto;
    padding-left: var(--side);
    border-right: 1px solid var(--ewo-line);
    background: var(--ewo-bg-sunk);
  }

  .detail-pane {
    min-height: 0;
    min-width: 0;
  }

  .hint {
    padding: var(--ewo-space-6);
    color: var(--ewo-fg-3);
  }

  /* A phone: the list, or the open set over it. */
  @media (max-width: 899px) {
    .app {
      grid-template-columns: minmax(0, 1fr);
    }

    .app.open .list-pane,
    .app:not(.open) .detail-pane {
      display: none;
    }

    .list-pane {
      border-right: 0;
    }

    .scan-label {
      display: none;
    }
  }
</style>
