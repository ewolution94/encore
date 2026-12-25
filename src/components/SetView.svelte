<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { ArrowLeft, ExternalLink, Plus } from '@lucide/svelte';
  import { toast } from '../../vendor/ewo/elements/toaster.js';
  import { checkTracks, formatTime, parseTracklist, type Issue, type Track } from '../../shared/tracklist.mjs';
  import { api, ApiError, type Draft, type SetDetail, type SetSummary, type Source } from '../lib/api.ts';
  import { locale, t, tn } from '../lib/i18n/index.svelte.ts';
  import { issueText } from '../lib/issues.ts';
  import { from1001Tracklists } from '../lib/bookmarklet.ts';
  import { doubled } from '../lib/press.ts';
  import { saverOf } from '../lib/saver.ts';
  import { SignedOut } from '../lib/session.ts';
  import SetStrip from './SetStrip.svelte';
  import TimeField from './TimeField.svelte';
  import TrackRows from './TrackRows.svelte';

  let { id, summary, onback, onchange }: { id: string; summary: SetSummary | null; onback: () => void; onchange: () => void | Promise<void> } = $props();

  let detail = $state<SetDetail | null>(null);
  let draft = $state<Draft | null>(null);
  let failed = $state(false);
  let pasteOpen = $state(false);
  let pasteText = $state('');
  let pasteError = $state('');

  // Saving (lib/saver.ts): the page's draft is the truth while it's edited.
  // svelte-ignore state_referenced_locally (the page is made anew for every set)
  const saver = saverOf(id);
  /** Counts the edits: an answer asked for before one mustn't take it back. */
  let edits = 0;
  let asked = 0;
  let alive = true;

  async function load() {
    const mine = ++asked;
    const before = edits;
    try {
      const fresh = await api.set(id);
      if (mine !== asked) return;
      detail = fresh;
      // Cloned before it becomes state: structuredClone refuses Svelte's proxies.
      if (!draft || (!saver.waiting && edits === before)) draft = structuredClone(fresh.draft);
      failed = false;
    } catch (error) {
      // What's on the page already stays there: the list says that Encore can't be reached.
      if (mine === asked && !detail && !(error instanceof SignedOut)) failed = true;
    }
  }

  onMount(() => {
    // Edits from before a reload, or from the last look at this set, that the server doesn't have yet.
    if (saver.waiting) draft = structuredClone(saver.waiting);
    saver.onsaved = (fresh) => {
      edits += 1;
      if (detail) detail = { ...fresh, draft: detail.draft };
      onchange();
    };
    void load();
    return () => {
      alive = false;
      saver.onsaved = null;
      void saver.flush();
    };
  });

  // The list's view of this set changed under us (a publish finished or failed, the draft was edited on
  // another device): read it again.
  let seen = '';
  let seenRev = '';
  $effect(() => {
    const key = summary ? `${summary.status}|${summary.publishedAt}|${summary.error}|${summary.job ? 1 : 0}|${summary.missing}` : '';
    const rev = summary?.rev ?? '';
    const moved = seen !== '' && key !== seen;
    const edited = seenRev !== '' && rev !== seenRev && rev !== untrack(() => detail?.rev);
    if ((moved || edited) && !summary?.job) void load();
    seen = key;
    seenRev = rev;
  });

  function edited() {
    edits += 1;
    saver.edit($state.snapshot(draft) as Draft);
  }

  const long = $derived((detail?.duration ?? 0) >= 3600);
  const end = $derived(draft?.trimOut ?? detail?.duration ?? 0);
  const issues = $derived(draft && detail ? checkTracks(draft.tracks, { duration: detail.duration, trimIn: draft.trimIn, trimOut: draft.trimOut }) : []);
  const errors = $derived(issues.filter((i) => i.level === 'error'));
  const byIndex = $derived(
    issues.reduce((map, issue) => {
      if (issue.index >= 0) map.set(issue.index, [...(map.get(issue.index) ?? []), issue]);
      return map;
    }, new Map<number, Issue[]>()),
  );
  const setIssues = $derived(issues.filter((i) => i.index === -1));
  const job = $derived(summary?.job ?? null);
  const megabytes = $derived(Math.max(1, Math.round(((end - (draft?.trimIn ?? 0)) * 40_000) / 1e6)));
  const sourceKind = $derived(detail?.sources.find((s) => s.key === draft?.source)?.kind ?? (draft?.source === 'pasted' ? 'pasted' : null));

  const sameTracks = (a: Track[], b: Track[]) => JSON.stringify(a) === JSON.stringify(b);

  /** Replacing the tracklist asks first when the one there has been worked on. */
  function mayReplace() {
    if (!draft || !draft.tracks.length) return true;
    const from = detail?.sources.find((s) => s.key === draft!.source);
    if (from && sameTracks(from.tracks, $state.snapshot(draft.tracks) as Track[])) return true;
    return confirm(t('set.replace'));
  }

  function useSource(source: Source) {
    if (!draft || draft.source === source.key || !mayReplace()) return;
    draft.tracks = $state.snapshot(source.tracks) as Track[];
    draft.source = source.key;
    pasteOpen = false;
    edited();
  }

  function usePaste() {
    if (!draft) return;
    const tracks = parseTracklist(pasteText);
    if (!tracks.length) {
      pasteError = t('set.pasteNone');
      return;
    }
    if (!mayReplace()) return;
    draft.tracks = tracks;
    draft.source = 'pasted';
    pasteOpen = false;
    pasteText = '';
    pasteError = '';
    edited();
  }

  function editTrack(index: number, patch: Partial<Track>) {
    if (!draft) return;
    Object.assign(draft.tracks[index], patch);
    edited();
  }

  function removeTrack(index: number) {
    if (!draft) return;
    const [gone] = $state.snapshot(draft.tracks.splice(index, 1)) as Track[];
    const list = draft.source;
    edited();
    toast(t('set.trackRemoved', { name: gone.title || `${t('rows.n')}${index + 1}` }), {
      duration: 6000,
      action: {
        label: t('set.undo'),
        run: () => {
          // Another tracklist since, or another set's page: its place is gone.
          if (!draft || !alive || draft.source !== list) return;
          draft.tracks.splice(Math.min(index, draft.tracks.length), 0, gone);
          edited();
        },
      },
    });
  }

  /** From the strip: the track's row, scrolled into view, its title ready to type in. */
  function pick(index: number) {
    const row = document.getElementById(`track-${index}`);
    row?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    row?.querySelector<HTMLInputElement>('input.title')?.focus({ preventScroll: true });
  }

  function addTrack() {
    if (!draft || !detail) return;
    const last = draft.tracks.at(-1)?.start ?? draft.trimIn;
    draft.tracks.push({ start: draft.tracks.length ? Math.min(last + 60, Math.max(last, end - 1)) : draft.trimIn, artist: '', title: '' });
    edited();
  }

  // Between a press and the list's word that it's under way, a second press means nothing.
  let busy = $state(false);

  async function publish() {
    if (busy) return;
    busy = true;
    try {
      // Never the list from before: what's on the page goes out, or nothing does.
      if (!(await saver.flush({ aloud: true }))) return;
      await api.publish(id);
      await onchange();
    } catch (error) {
      if (error instanceof SignedOut) return;
      if (error instanceof ApiError && error.status === 422) toast(t('set.fixFirst'), { tone: 'bad' });
      else toast(apiError(error), { tone: 'bad' });
    } finally {
      busy = false;
    }
  }

  async function remove() {
    if (!detail || busy) return;
    const n = detail.files.length;
    if (!confirm(tn('set.removeConfirm', n))) return;
    busy = true;
    try {
      await api.remove(id);
      void onchange();
      await load();
      toast(t('set.removed'));
    } catch (error) {
      if (!(error instanceof SignedOut)) toast(apiError(error), { tone: 'bad' });
    } finally {
      busy = false;
    }
  }

  /** What the server refused, in the page's language; its own words only for what has no key. */
  function apiError(error: unknown) {
    if (!(error instanceof ApiError)) return t('app.unreachable');
    if (error.body.error === 'missing') return t('error.missing');
    if (error.body.error === 'busy') return t('error.busy');
    if (error.body.error === 'files') return t('error.files');
    return error.message;
  }

  const publishLabel = $derived(
    detail?.status === 'published' ? (summary?.changed ? t('set.publishChanges') : t('set.published')) : detail?.status === 'removed' ? t('set.publishAgain') : t('set.publish'),
  );
  const sourceLabel = (source: Source) =>
    source.kind === 'comment' ? t('source.comment', { author: source.author ?? '' }) : source.kind === 'chapters' ? t('source.chapters') : t('source.description');
  const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
</script>

<div class="view">
  {#if failed}
    <p class="note"><button class="icon-button back" onclick={onback} aria-label={t('set.back')}><ArrowLeft size={18} /></button>{t('set.loadFailed')} <button class="button" onclick={load}>{t('set.retry')}</button></p>
  {:else if detail && draft}
    <div class="scroll">
      <div class="band" aria-hidden="true"></div>
      <header class="head">
        <button class="icon-button back" onclick={onback} aria-label={t('set.back')}><ArrowLeft size={18} /></button>
        <span class="cover"><img src={api.thumb(id)} alt="" width="126" height="126" /></span>
        <div class="about">
          <h1>{detail.title}</h1>
          <p class="meta">
            {detail.channel} · <span class="mono">{formatTime(detail.duration)}</span> ·
            <a href={detail.url} target="_blank" rel="noreferrer">{t('set.youtube')} <ExternalLink size={12} /></a>
          </p>
          <p class="state">
            {#if detail.status === 'published'}
              {t('set.state.published', { date: when(detail.publishedAt) })}
              {#if summary?.changed}{t('set.state.changed')}{/if}
            {:else if detail.status === 'removed'}
              {t('set.state.removed')}
            {:else}
              {t('set.state.waiting')}
            {/if}
          </p>
        </div>
      </header>

      <SetStrip tracks={draft.tracks} duration={detail.duration} trimIn={draft.trimIn} trimOut={draft.trimOut} issues={byIndex} onpick={pick} />

      {#if detail.missing}
        <p class="banner bad">{t('set.missing')}</p>
      {/if}
      {#if detail.error && !job}
        <p class="banner bad">{t('set.failed', { error: detail.error })}</p>
      {/if}

      <section class="names">
        <label>
          <span class="label">{t('set.album')}</span>
          <input class="field" bind:value={draft.album} oninput={edited} />
        </label>
        <label>
          <span class="label">{t('set.dj')}</span>
          <input class="field" bind:value={draft.albumArtist} oninput={edited} />
        </label>
        <p class="hint">{t('set.namesHint')}</p>
      </section>

      <section class="sources">
        <h2 class="label">{t('set.source')}</h2>
        <div class="chips" role="group" aria-label={t('set.source')}>
          {#each detail.sources as source (source.key)}
            <button class="chip" class:on={draft.source === source.key} aria-pressed={draft.source === source.key} onclick={() => useSource(source)}>
              {sourceLabel(source)}
              <span class="mono count">{source.tracks.length}</span>
              {#if source.likes}<span class="likes">♥ {source.likes}</span>{/if}
            </button>
          {/each}
          <button class="chip" class:on={draft.source === 'pasted' || pasteOpen} aria-expanded={pasteOpen} onclick={() => (pasteOpen = !pasteOpen)}>{t('source.paste')}</button>
        </div>
        {#if !detail.sources.length}
          <p class="hint">{t('set.noSources')}</p>
        {:else if sourceKind === 'chapters'}
          <p class="hint">{t('set.chaptersHint')}</p>
        {/if}
        {#if pasteOpen}
          <div class="paste">
            <p class="hint">
              {t('set.paste1001')}
              <!-- Dragged to the bookmarks bar, not clicked here: it runs on 1001Tracklists' page. -->
              <a class="bookmarklet" href={from1001Tracklists} title={t('set.paste1001Title')} onclick={(e) => e.preventDefault()}>{t('set.paste1001Link')}</a>
            </p>
            <textarea class="field mono" rows="7" bind:value={pasteText} placeholder={t('set.pastePlaceholder')} aria-label={t('set.pasteLabel')}></textarea>
            <div class="paste-row">
              {#if pasteError}<p class="error">{pasteError}</p>{/if}
              <button class="button" onclick={usePaste} disabled={!pasteText.trim()}>{t('set.pasteUse')}</button>
            </div>
          </div>
        {/if}
      </section>

      <section class="trim">
        <h2 class="label">{t('set.runs')}</h2>
        <div class="trim-row">
          <span>{t('set.from')}</span>
          <span class="trim-field"><TimeField value={draft.trimIn} {long} label={t('set.startsAt')} onchange={(v) => ((draft!.trimIn = v ?? 0), edited())} /></span>
          <span>{t('set.to')}</span>
          <span class="trim-field"><TimeField value={draft.trimOut ?? detail.duration} {long} label={t('set.endsAt')} invalid={setIssues.length > 0} onchange={(v) => ((draft!.trimOut = v === null || v >= detail!.duration ? null : v), edited())} /></span>
          {#if draft.trimIn > 0 || draft.trimOut !== null}
            <button class="button quiet" onclick={() => ((draft!.trimIn = 0), (draft!.trimOut = null), edited())}>{t('set.whole')}</button>
          {/if}
        </div>
        {#each setIssues as issue}<p class="error">{issueText(issue)}</p>{/each}
      </section>

      <section class="tracks">
        <h2 class="label">{t('set.tracks')} <span class="mono count">{draft.tracks.length}</span></h2>
        {#if draft.tracks.length}
          <TrackRows tracks={draft.tracks} {long} dj={draft.albumArtist} issues={byIndex} onedit={editTrack} onremove={removeTrack} />
        {:else}
          <p class="hint">{t('set.noTracks')}</p>
        {/if}
        <button class="button quiet add" onclick={addTrack}><Plus size={15} /> {t('set.add')}</button>
      </section>
    </div>

    <footer class="actions">
      {#if job}
        <div class="progress" role="status">
          <span>{t(`phase.${job.phase}`)}{job.phase === 'queued' ? '' : ` ${Math.round(job.done * 100)}%`}</span>
          <span class="track"><span class="fill" style:transform={`scaleX(${job.phase === 'queued' ? 0 : job.done})`}></span></span>
        </div>
      {:else}
        <p class="sum">
          {tn('set.tracksCount', draft.tracks.length || 1)} ·
          <span class="mono">{formatTime(end - draft.trimIn)}</span> · {t('set.size', { mb: megabytes })}
          {#if errors.length}<span class="to-fix">· {t('set.toFix', { count: errors.length })}</span>{/if}
        </p>
        {#if detail.status === 'published'}
          <button class="button quiet danger" onclick={remove} disabled={busy}>{t('set.remove')}</button>
        {/if}
        <button class="button primary" onclick={publish} disabled={busy || errors.length > 0 || detail.missing || (detail.status === 'published' && !summary?.changed)}>{publishLabel}</button>
      {/if}
    </footer>
  {/if}
</div>

<style>
  .view {
    display: grid;
    grid-template-rows: minmax(0, 1fr) auto;
    height: 100%;
  }

  /* A grid with a gap, not margins between children: those wouldn't reach a child component's root
     (Svelte scopes the selector), and the strip is one. */
  .scroll {
    position: relative;
    display: grid;
    align-content: start;
    gap: var(--ewo-space-5);
    overflow-y: auto;
    /* --side (App.svelte): past 1920 px the content stays in the frame, the wash runs on to the edge. */
    padding: var(--ewo-space-6) calc(var(--ewo-space-7) + var(--side, 0px)) var(--ewo-space-6) var(--ewo-space-7);
  }

  /* The set's colour washes in from the top, like light on a sleeve. */
  .band {
    position: absolute;
    inset: 0 0 auto;
    height: 220px;
    background: linear-gradient(180deg, var(--tint-wash), transparent);
    pointer-events: none;
  }


  .head {
    position: relative;
    display: grid;
    grid-template-columns: 126px minmax(0, 1fr);
    gap: var(--ewo-space-5);
    align-items: end;
  }


  .back {
    display: none;
  }

  .head .cover {
    width: 126px;
    height: 126px;
  }

  .about {
    display: grid;
    gap: 6px;
    min-width: 0;
  }

  h1 {
    font-size: 34px;
    line-height: 1.02;
    font-weight: 900;
    letter-spacing: -0.035em;
    text-wrap: balance;
    overflow-wrap: anywhere;
  }

  .meta {
    font-size: var(--ewo-text-sm);
    font-weight: 500;
    color: var(--ewo-fg-2);
  }

  .meta a {
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }

  .state {
    font-size: var(--ewo-text-sm);
    color: var(--ewo-fg-3);
  }

  .banner {
    padding: 10px 14px;
    border-left: 3px solid currentColor;
    font-size: var(--ewo-text-sm);
  }

  .banner.bad {
    background: color-mix(in oklab, var(--ewo-bad) 12%, transparent);
    color: var(--ewo-bad);
  }

  .names {
    display: grid;
    grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr);
    gap: var(--ewo-space-2) var(--ewo-space-5);
  }

  .names label {
    display: grid;
    gap: 6px;
  }

  .names .hint {
    grid-column: 1 / -1;
  }

  .hint {
    font-size: var(--ewo-text-xs);
    color: var(--ewo-fg-3);
  }

  .error {
    font-size: var(--ewo-text-xs);
    color: var(--ewo-bad);
  }

  section > .label {
    margin-bottom: var(--ewo-space-2);
  }

  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 18px;
  }

  /* Sources as the sleeve's credits: the chosen one underlined in the tint. */
  .chip {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    min-height: 32px;
    padding: 6px 1px 4px;
    border: 0;
    border-bottom: 2px solid transparent;
    background: transparent;
    font-size: var(--ewo-text-sm);
    font-weight: 500;
    color: var(--ewo-fg-2);
  }

  .chip:hover {
    color: var(--ewo-fg);
    border-bottom-color: var(--ewo-line-strong);
  }

  .chip.on {
    color: var(--ewo-fg);
    font-weight: 700;
    border-bottom-color: var(--tint);
  }

  .count {
    font-size: var(--ewo-text-xs);
  }

  .likes {
    font-size: var(--ewo-text-xs);
    opacity: 0.7;
  }

  .sources .hint {
    margin-top: var(--ewo-space-2);
  }

  .paste {
    display: grid;
    gap: var(--ewo-space-2);
    margin-top: var(--ewo-space-3);
  }

  textarea {
    resize: vertical;
    line-height: 1.45;
  }

  .paste .hint {
    margin-top: 0;
  }

  .bookmarklet {
    display: inline-block;
    padding: 1px 10px;
    border: 1px dashed var(--tint);
    border-radius: 999px;
    color: var(--ewo-fg);
    font-weight: 600;
    text-decoration: none;
    white-space: nowrap;
    cursor: grab;
  }

  .paste-row {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--ewo-space-3);
  }

  .paste-row .error {
    flex: 1;
  }

  .trim-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    font-size: var(--ewo-text-sm);
    color: var(--ewo-fg-2);
  }

  .trim-field {
    width: 7rem;
  }

  .tracks {
    container: tracks / inline-size;
  }

  .tracks > .label {
    display: flex;
    gap: 8px;
  }

  .add {
    margin-top: var(--ewo-space-2);
    margin-left: 2rem;
  }

  .actions {
    display: flex;
    align-items: center;
    gap: var(--ewo-space-3);
    min-height: 64px;
    padding: 10px calc(var(--ewo-space-6) + var(--side, 0px)) 10px var(--ewo-space-6);
    border-top: 1px solid var(--ewo-line);
    background: var(--ewo-bg);
  }

  .sum {
    flex: 1;
    font-size: var(--ewo-text-sm);
    color: var(--ewo-fg-2);
  }

  .to-fix {
    color: var(--ewo-bad);
  }

  .progress {
    flex: 1;
    display: grid;
    gap: 6px;
    font-size: var(--ewo-text-sm);
  }

  .progress .track {
    height: 4px;
    overflow: hidden;
    background: var(--ewo-fill-2);
  }

  .fill {
    display: block;
    height: 100%;
    background: var(--tint);
    transform-origin: left;
    transition: transform 0.6s var(--ewo-ease);
  }

  .note {
    padding: var(--ewo-space-6);
    color: var(--ewo-fg-2);
  }

  @media (max-width: 899px) {
    .scroll {
      padding: var(--ewo-space-3) var(--ewo-space-4) var(--ewo-space-5);
    }

    /* The back arrow on its own line, then the cover beside the title. */
    .head {
      grid-template-columns: 96px minmax(0, 1fr);
      gap: var(--ewo-space-2) var(--ewo-space-4);
      align-items: start;
    }

    .back {
      display: inline-grid;
      grid-column: 1 / -1;
      margin-left: -8px;
    }

    .head .cover {
      width: 96px;
      height: 96px;
    }

    h1 {
      font-size: 24px;
    }

    .actions {
      flex-wrap: wrap;
      padding: 10px var(--ewo-space-4) max(10px, env(safe-area-inset-bottom));
    }

    .actions .primary {
      margin-left: auto;
    }
  }

  @media (max-width: 599px) {
    .names {
      grid-template-columns: minmax(0, 1fr);
    }

    .sum {
      flex-basis: 100%;
    }

    .add {
      margin-left: 0;
    }
  }
</style>
