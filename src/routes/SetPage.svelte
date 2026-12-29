<script lang="ts">
  import { flip } from 'svelte/animate';
  import { slide } from 'svelte/transition';
  import Header from '../components/Header.svelte';
  import Icon from '../components/Icon.svelte';
  import Term from '../components/Term.svelte';
  import SpeakButton from '../components/SpeakButton.svelte';
  import ProgressBar from '../components/ProgressBar.svelte';
  import Skeleton from '../components/Skeleton.svelte';
  import SwipeRow from '../components/SwipeRow.svelte';
  import FillProgress from '../components/library/FillProgress.svelte';
  import EmptyState from '../components/library/EmptyState.svelte';
  import QuickAdd, { type QuickAddDraft } from '../components/words/QuickAdd.svelte';
  import {
    afterSheet,
    isReflexiveCard,
    learnedLine,
    reflexiveOnlyVerbs,
    setKnownWithUndo,
    stagger,
  } from '../components/library/actions';
  import { go, replace, route } from '../lib/router.svelte';
  import { systemName, t, tn, tParts } from '../lib/i18n.svelte';
  import { live } from '../lib/live.svelte';
  import { dur, enter } from '../lib/motion';
  import { online } from '../lib/online.svelte';
  import { db } from '../lib/db/schema';
  import { allFolders, cardsInSet, deleteCard, deleteSet, siblingSets, toggleStar, updateSet } from '../lib/db/repo';
  import { isHard, progressOf, reviewsFor, setKnown, statusOf, STATUS_LABELS, type WordStatus } from '../lib/progress';
  import { displayPlural, displayVerbForms, speakableTerm } from '../lib/german/articles';
  import { cancelFill, fillJob, fillSet } from '../lib/fill/runner.svelte';
  import { chooseAction, confirmAction, promptText, showToast, undoToast, type ActionItem } from '../lib/ui/dialogs.svelte';
  import { primeKeyboard } from '../lib/ui/keyboard';
  import type { Card, WordSet } from '../lib/types';
  import type { PickedFrom } from '../lib/words/cardDraft.svelte';

  const id = Number(route.parts[1]);

  const data = live(async () => {
    const set = await db.sets.get(id);
    const [cards, folders] = await Promise.all([cardsInSet(id), allFolders()]);
    const siblings = set ? await siblingSets(set) : [];
    cards.sort((a, b) => a.createdAt - b.createdAt || a.id! - b.id!);
    const reviews = await reviewsFor(cards);
    const status = new Map(cards.map((c) => [c.id!, statusOf(c, reviews.get(c.id!))]));
    const hard = new Set(cards.filter((c) => isHard(c, reviews.get(c.id!))).map((c) => c.id!));
    return { set, siblings, cards, folders, status, hard, progress: progressOf(cards, reviews) };
  });

  const set = $derived(data.value?.set);
  const cards = $derived(data.value?.cards ?? []);
  const isPreset = $derived(!!set?.level);
  const folder = $derived(set?.folderId ? data.value?.folders.find((f) => f.id === set.folderId) : undefined);
  const needFill = $derived(cards.filter((c) => c.needsFill));
  const statusOfCard = (c: Card): WordStatus => data.value?.status.get(c.id!) ?? 'new';

  // ---------- Reflexive verbs ----------

  /** Preset verbs used only with "sich" (beeilen), per the offline dictionary; presets keep the bare verb. */
  let presetReflexive = $state.raw(new Set<number>());
  $effect(() => {
    if (!isPreset) return;
    let stale = false;
    void reflexiveOnlyVerbs(cards).then((ids) => {
      if (!stale) presetReflexive = ids;
    });
    return () => {
      stale = true;
    };
  });
  const isReflexive = (c: Card) => isReflexiveCard(c) || presetReflexive.has(c.id!);
  const reflexiveCount = $derived(cards.filter(isReflexive).length);

  // ---------- Filter + search ----------

  type Filter = 'all' | WordStatus;
  const FILTERS: Filter[] = ['all', 'new', 'learning', 'learned', 'known'];
  let filter = $state<Filter>('all');
  let query = $state('');
  /** "with sich": only reflexive verbs (the chip shows only when the set has some). */
  let onlySich = $state(false);
  const sichFilter = $derived(onlySich && reflexiveCount > 0);

  const countOf = (f: Filter) => {
    if (sichFilter) return cards.filter((c) => isReflexive(c) && (f === 'all' || statusOfCard(c) === f)).length;
    return f === 'all' ? cards.length : (data.value?.progress[f] ?? 0);
  };

  /** Nothing under the current filter; with no filter there are always words. */
  function noneLine(): string {
    if (filter === 'all') return t('library.noWordsYet');
    return t(sichFilter ? `set.noneSich.${filter}` : `set.none.${filter}`);
  }

  const visible = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return cards.filter(
      (c) =>
        (filter === 'all' || statusOfCard(c) === filter) &&
        (!sichFilter || isReflexive(c)) &&
        (!q ||
          c.term.toLowerCase().includes(q) ||
          c.translation.toLowerCase().includes(q) ||
          c.plural.toLowerCase().includes(q)),
    );
  });

  const titleOf = (s: WordSet) => s.topic || systemName(s.name);
  const title = $derived(set ? titleOf(set) : '');
  const subtitle = $derived(
    [tn('common.words', cards.length), set?.level ? t('common.level', { code: set.level }) : folder && systemName(folder.name)]
      .filter(Boolean)
      .join(' · '),
  );
  const backTo = $derived(set?.level ? `/level/${set.level}` : set?.folderId ? `/folder/${set.folderId}` : '/library');

  // ---------- Previous / next set of the folder ----------

  const siblings = $derived(data.value?.siblings ?? []);
  const position = $derived(siblings.findIndex((s) => s.id === id));
  const prevSet = $derived(siblings[position - 1]);
  const nextSet = $derived(siblings[position + 1]);

  // Replaces this page, so Back still leads to the folder, not through every set looked at.
  const openSet = (s: WordSet | undefined) => s && replace(`/set/${s.id}`);

  // ---------- Fill missing details ----------

  // Runs in the app-wide background queue, so leaving the page doesn't stop it.
  const filling = $derived(fillJob(id));
  const FILL_LABEL = {
    running: t('set.filling'),
    queued: t('set.fillQueued'),
    paused: t('set.fillPaused'),
  };

  function fillNow() {
    if (filling || !needFill.length) return;
    void fillSet(id);
  }

  // ---------- Adding words (on this page) ----------

  /*
   * "+" opens the add panel under the header: the list stays below it, the words just added on
   * top. What's there (panel open, words added, the word being typed) is kept for this tab in
   * sessionStorage, so opening a word and coming back finds it as it was. Not in the URL: a
   * query change rebuilds the page.
   */
  const ADD_KEY = `setAdd.${id}`;
  type SavedAdd = { adding: boolean; recent: number[]; term: string; pickedFrom: PickedFrom | null };

  function readSavedAdd(): SavedAdd | null {
    try {
      const raw = sessionStorage.getItem(ADD_KEY);
      if (!raw) return null;
      const v: unknown = JSON.parse(raw);
      if (!v || typeof v !== 'object') return null;
      const o = v as Record<string, unknown>;
      const recent = Array.isArray(o.recent) ? o.recent.filter((n): n is number => Number.isInteger(n) && (n as number) > 0).slice(0, 500) : [];
      const pf = o.pickedFrom as Record<string, unknown> | null | undefined;
      const pickedFrom =
        pf && typeof pf === 'object' && typeof pf.text === 'string' && (pf.lang === 'ru' || pf.lang === 'en') ? { text: pf.text, lang: pf.lang as PickedFrom['lang'] } : null;
      return { adding: o.adding === true, recent, term: typeof o.term === 'string' ? o.term.slice(0, 200) : '', pickedFrom };
    } catch {
      return null;
    }
  }

  const saved = readSavedAdd();
  let adding = $state(saved?.adding ?? false);
  /** Words added on this page, newest first: listed on top, whatever the filter. */
  let recent = $state.raw<number[]>(saved?.recent ?? []);
  /** The word being typed, kept for when the page is opened again. */
  const savedDraft: QuickAddDraft = { term: saved?.term ?? '', pickedFrom: saved?.pickedFrom ?? null };
  let addDraft = $state.raw<QuickAddDraft>(savedDraft);
  /** What the panel starts with (a word restored from before is not looked up again). */
  let initialDraft = $state.raw<QuickAddDraft | null>(saved?.adding ? savedDraft : null);
  /** The panel was opened by a tap: it takes the keyboard primed then. */
  let focusOnOpen = $state(false);

  $effect(() => {
    const value: SavedAdd = { adding, recent, term: addDraft.term, pickedFrom: addDraft.pickedFrom };
    try {
      if (!value.adding && !value.recent.length) sessionStorage.removeItem(ADD_KEY);
      else sessionStorage.setItem(ADD_KEY, JSON.stringify(value));
    } catch {
      // Storage off (private mode): the panel just isn't kept.
    }
  });

  // An empty set opens with the panel (once; "Done" closes it for good).
  let autoOpened = saved !== null;
  $effect(() => {
    if (autoOpened || !data.value?.set) return;
    autoOpened = true;
    if (!data.value.cards.length) adding = true;
  });

  /** Open the add panel with the keyboard already up (it has to be opened during the tap). */
  function addWord() {
    // The header's "+" is in reach anywhere in the list; the panel opens at the top.
    window.scrollTo(0, 0);
    primeKeyboard();
    filter = 'all';
    query = '';
    onlySich = false;
    initialDraft = null;
    focusOnOpen = true;
    adding = true;
  }

  function doneAdding() {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    adding = false;
    addDraft = { term: '', pickedFrom: null };
    initialDraft = null;
  }

  function onAdded(c: Card) {
    recent = [c.id!, ...recent.filter((x) => x !== c.id)];
  }

  const setCardsLite = $derived(cards.map((c) => ({ id: c.id, term: c.term, pos: c.pos, genders: c.genders ?? [], preps: c.preps })));

  /** The words added here, newest first (those still in the set). */
  const recentCards = $derived.by(() => {
    const byId = new Map(cards.map((c) => [c.id!, c]));
    return recent.map((x) => byId.get(x)).filter((c): c is Card => !!c);
  });
  /**
   * The list: words added here first (ordinary rows, newest first) while adding or with no
   * filter or search, then the rest in the usual order.
   */
  const showRecent = $derived(recentCards.length > 0 && (adding || (filter === 'all' && !query.trim() && !sichFilter)));
  const listed = $derived.by(() => {
    if (!showRecent) return visible;
    const ids = new Set(recent);
    return [...recentCards, ...visible.filter((c) => !ids.has(c.id!))];
  });

  // ---------- Word actions ----------

  async function removeWord(c: Card) {
    undoToast(t('library.deleted', { name: c.term }), await deleteCard(c.id!));
  }

  async function toggleKnown(c: Card) {
    const known = statusOfCard(c) !== 'known';
    await setKnown([c.id!], known);
    showToast(t(known ? 'set.knownToast' : 'set.learningToast', { term: c.term }));
  }

  function secondLine(c: Card): string {
    if (c.pos === 'noun') return displayPlural(c);
    if (c.pos === 'verb') return displayVerbForms(c);
    return '';
  }

  // ---------- Set menu ----------

  async function rename() {
    const shown = systemName(set?.name ?? '');
    const name = await promptText({ title: t('set.rename'), value: shown, confirmLabel: t('common.save') });
    if (name && name !== shown) await updateSet(id, { name });
  }

  async function moveToFolder() {
    const folders = data.value?.folders ?? [];
    const items: ActionItem[] = folders
      .filter((f) => f.id !== set?.folderId)
      .map((f) => ({
        label: systemName(f.name),
        icon: 'folder',
        run: async () => {
          await updateSet(id, { folderId: f.id! });
          showToast(t('set.movedTo', { name: systemName(f.name) }));
        },
      }));
    if (set?.folderId)
      items.push({
        label: t('set.removeFromFolder'),
        icon: 'x',
        run: async () => {
          await updateSet(id, { folderId: 0 });
          showToast(t('set.movedOut'));
        },
      });
    if (!items.length) {
      showToast(t('set.noFolders'));
      return;
    }
    await chooseAction(t('set.moveToFolder'), items);
  }

  async function markAll(known: boolean) {
    const ok = await confirmAction(
      known
        ? {
            title: t('set.markAllTitle'),
            message: t('set.markAllMessage'),
            confirmLabel: t('library.markKnown'),
          }
        : {
            title: t('set.resetTitle'),
            message: t('set.resetMessage'),
            confirmLabel: t('library.reset'),
            destructive: true,
          },
    );
    if (ok) await setKnownWithUndo(cards.map((c) => c.id!), known, known ? t('set.allMarked') : t('set.progressReset'));
  }

  async function removeSet() {
    const name = set ? systemName(set.name) : t('common.set');
    const snapshot = await deleteSet(id);
    replace(backTo);
    undoToast(t('library.deleted', { name }), snapshot);
  }

  function menu() {
    if (!set) return;
    const items: ActionItem[] = [];
    if (!isPreset) {
      items.push({ label: t('common.rename'), icon: 'edit', run: () => void afterSheet(rename) });
      items.push({ label: t('set.moveToFolder'), icon: 'folder', run: () => void afterSheet(moveToFolder) });
    }
    items.push({ label: t('library.importWords'), icon: 'import', run: () => go('/import', { set: id }) });
    if (cards.length) {
      items.push({ label: t('set.markAll'), icon: 'check', run: () => void afterSheet(() => markAll(true)) });
      items.push({ label: t('library.resetProgress'), icon: 'refresh', run: () => void afterSheet(() => markAll(false)) });
    }
    if (!isPreset) items.push({ label: t('set.delete'), icon: 'trash', destructive: true, run: removeSet });
    return chooseAction(title, items);
  }
</script>

{#snippet wordRow(c: Card)}
  {@const st = statusOfCard(c)}
  <SwipeRow
    left={{ label: t('common.delete'), icon: 'trash', tone: 'bad', run: () => removeWord(c) }}
    right={st === 'known'
      ? { label: t('set.swipeNotLearned'), icon: 'refresh', tone: 'warn', run: () => toggleKnown(c) }
      : { label: t('set.swipeKnown'), icon: 'check', tone: 'good', run: () => toggleKnown(c) }}
  >
    <div class="word">
      <a class="main" href="#/card/{c.id}">
        <span class="dot st-{st}" title={STATUS_LABELS[st]}></span>
        <span class="texts">
          <span class="line1">
            <span class="de"><Term card={c} /></span>
            {#if isReflexive(c)}<span class="sich" lang="de" title={t('set.reflexive')}>sich</span>{/if}
            {#if c.paused}<span class="paused" title={t('set.pausedWord')} aria-label={t('set.pausedWord')}><Icon name="pause" size={14} /></span>{/if}
            {#if data.value?.hard.has(c.id!)}<span class="hard" title={t('set.hardWord')}><Icon name="flame" size={14} filled /></span>{/if}
            {#if c.translation}<span class="tr">{c.translation}</span>{/if}
          </span>
          {#if secondLine(c) || c.needsFill}
            <span class="sub">
              {secondLine(c)}
              {#if c.needsFill}<span class="pending">{t('set.detailsPending')}</span>{/if}
            </span>
          {/if}
        </span>
      </a>
      <SpeakButton text={speakableTerm(c)} />
      <button
        class="icon-btn star"
        class:on={c.starred}
        aria-label={c.starred ? t('set.unstar') : t('set.star')}
        aria-pressed={!!c.starred}
        onclick={() => toggleStar(c)}
      >
        <Icon name="star" filled={!!c.starred} />
      </button>
    </div>
  </SwipeRow>
{/snippet}

{#snippet siblingNav()}
  <nav class="siblings" aria-label={t('set.siblings')}>
    <button disabled={!prevSet} aria-label={prevSet ? t('set.previous', { name: titleOf(prevSet) }) : t('set.noPrevious')} onclick={() => openSet(prevSet)}>
      <Icon name="back" size={18} /><span class="sib-name">{prevSet ? titleOf(prevSet) : ''}</span>
    </button>
    <span class="pos">{position + 1} / {siblings.length}</span>
    <button class="next" disabled={!nextSet} aria-label={nextSet ? t('set.next', { name: titleOf(nextSet) }) : t('set.noNext')} onclick={() => openSet(nextSet)}>
      <span class="sib-name">{nextSet ? titleOf(nextSet) : ''}</span><Icon name="chevron" size={18} />
    </button>
  </nav>
{/snippet}

<div class="page">
  {#if data.value && !set}
    <Header title={t('common.set')} backTo="/library" />
    <EmptyState icon="cards" title={t('set.goneTitle')} text={t('set.goneText')}>
      <button class="btn btn-primary btn-block" onclick={() => go('/library')}>{t('library.backToLibrary')}</button>
    </EmptyState>
  {:else}
    <Header {title} {subtitle} {backTo} sticky below={siblings.length > 1 && !adding ? siblingNav : undefined}>
      {#snippet actions()}
        {#if set}
          {#if adding}
            <button class="btn done-btn" aria-label={t('set.doneAdding')} onclick={doneAdding}>{t('common.done')}</button>
          {:else}
            <button class="icon-btn" aria-label={t('library.addWord')} onclick={addWord}><Icon name="plus" /></button>
          {/if}
          <button class="icon-btn" aria-label={t('set.actions')} onclick={menu}><Icon name="more" /></button>
        {/if}
      {/snippet}
    </Header>

    {#if !data.value}
      <div class="card"><Skeleton lines={6} /></div>
    {:else}
      <div class="stack">
        {#if adding}
          <section class="add-panel" aria-label={t('set.addPanel')} transition:slide={{ duration: dur(220) }}>
            <QuickAdd
              setId={id}
              initial={initialDraft}
              autofocus={focusOnOpen}
              star
              cards={setCardsLite}
              onadded={onAdded}
              onclose={doneAdding}
              ondraft={(d) => (addDraft = d)}
            />
            {#if !cards.length}
              <button class="btn btn-ghost btn-block" onclick={() => go('/import', { set: id })}><Icon name="import" /> {t('set.importList')}</button>
            {/if}
          </section>
        {:else if cards.length}
          <div class="stack" transition:slide={{ duration: dur(220) }}>
            <div class="progress card">
              <div class="row small">
                <span class="muted">{learnedLine(data.value.progress)}</span>
                <span class="spacer"></span>
                <span class="pct">{Math.round(data.value.progress.ratio * 100)}%</span>
              </div>
              <ProgressBar progress={data.value.progress} />
            </div>

            <button class="btn btn-primary btn-block btn-lg" onclick={() => go(`/learn/set/${id}`)}>
              <Icon name="play" filled size={18} /> {t('library.learn')}
            </button>
            <div class="row">
              <button class="btn grow" onclick={() => go(`/modes/set/${id}`)}><Icon name="cards" size={20} /> {t('set.moreWays')}</button>
              <button class="btn grow" onclick={addWord}><Icon name="plus" size={20} /> {t('set.addWordShort')}</button>
            </div>
          </div>
        {/if}

        {#if filling}
          <div transition:slide={{ duration: dur(200) }}>
            <FillProgress done={filling.done} total={filling.total} label={FILL_LABEL[filling.status]} oncancel={() => cancelFill(id)} />
          </div>
        {:else if needFill.length}
          <div class="card banner" transition:slide={{ duration: dur(200) }}>
            <Icon name="sparkle" />
            <div class="grow small">
              <strong>{tn('set.needDetails', needFill.length)}</strong>
              <div class="muted">
                {online.value ? t('set.detailsOnline') : t('set.detailsOffline')}
              </div>
            </div>
            <button class="btn btn-primary" disabled={!online.value} onclick={fillNow}>{t('set.fillNow')}</button>
          </div>
        {/if}
      </div>

      {#if !cards.length}
        {#if !adding}
          <div class="section">
            <EmptyState icon="plus" title={t('library.noWordsYet')} text={t('set.emptyText')}>
              <button class="btn btn-primary btn-lg btn-block" onclick={addWord}><Icon name="plus" /> {t('library.addAWord')}</button>
              <button class="btn btn-block" onclick={() => go('/import', { set: id })}><Icon name="import" /> {t('set.importList')}</button>
            </EmptyState>
          </div>
        {/if}
      {:else}
        <section class="section">
          <div class="chips">
            <div class="tabs" role="tablist" aria-label={t('set.filterLabel')}>
              {#each FILTERS as f}
                {@const n = countOf(f)}
                <button
                  class="fchip"
                  class:active={filter === f}
                  role="tab"
                  aria-selected={filter === f}
                  disabled={!n && filter !== f}
                  onclick={() => (filter = f)}
                >
                  {#if f !== 'all'}<span class="dot st-{f}"></span>{/if}
                  {f === 'all' ? t('set.filterAll') : STATUS_LABELS[f]}
                  <span class="n">{n}</span>
                </button>
              {/each}
            </div>
            {#if reflexiveCount}
              <button class="fchip sich-chip" class:active={sichFilter} aria-pressed={sichFilter} onclick={() => (onlySich = !onlySich)}>
                {#each tParts('set.withSich') as p}{#if p.slot}<span lang="de">sich</span>{:else}{p.text}{/if}{/each}
                <span class="n">{reflexiveCount}</span>
              </button>
            {/if}
          </div>

          {#if cards.length > 10 && !adding}
            <div class="search" transition:slide={{ duration: dur(220) }}>
              <span class="muted"><Icon name="search" size={18} /></span>
              <input
                class="input"
                type="search"
                placeholder={t('set.searchWords', { n: cards.length })}
                bind:value={query}
                autocapitalize="off"
                autocomplete="off"
                spellcheck="false"
              />
            </div>
          {/if}

          {#if !listed.length}
            <div class="empty">
              {query.trim() ? t('set.noMatch', { query: query.trim() }) : noneLine()}
            </div>
          {:else}
            <div class="words">
              {#each listed as c, i (c.id)}
                <div
                  class="w"
                  animate:flip={{ duration: dur(250) }}
                  in:enter|global={{ y: 8, duration: dur(200), delay: stagger(i, 25) }}
                  out:slide={{ duration: dur(200) }}
                >
                  {@render wordRow(c)}
                </div>
              {/each}
            </div>
          {/if}
          {#if listed.length}
            <p class="hint small muted center">{t('set.swipeHint')}</p>
          {/if}
        </section>
      {/if}
    {/if}
  {/if}
</div>

<style>
  .siblings {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .siblings button {
    flex: 1 1 0;
    min-width: 0;
    min-height: 44px;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent);
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }
  .siblings .next {
    justify-content: flex-end;
  }
  .siblings button:disabled {
    color: var(--faint);
    opacity: 0.5;
    cursor: default;
  }
  .siblings button > :global(svg) {
    flex-shrink: 0;
  }
  .sib-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pos {
    font-size: 13px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .grow {
    flex: 1;
    min-width: 0;
  }
  .progress {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 14px;
  }
  .pct {
    font-family: var(--font-display);
    font-weight: 900;
    color: var(--accent);
  }
  .banner {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 14px;
    color: var(--text);
  }
  .banner {
    background: color-mix(in srgb, var(--accent) 8%, var(--surface));
  }
  .banner > :global(svg) {
    color: var(--accent);
    flex-shrink: 0;
  }

  /* ---------- Filter chips ---------- */
  .chips {
    display: flex;
    gap: 8px;
    overflow-x: auto;
    margin: 0 -16px 12px;
    padding: 2px 16px;
    scrollbar-width: none;
  }
  .chips::-webkit-scrollbar {
    display: none;
  }
  .fchip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 38px;
    padding: 6px 14px;
    border: 0;
    border-radius: 999px;
    background: var(--surface);
    box-shadow: var(--shadow);
    font-family: var(--font-display);
    font-size: 15px;
    font-weight: 800;
    transition:
      background-color var(--dur-fast) var(--ease),
      color var(--dur-fast) var(--ease);
    white-space: nowrap;
    cursor: pointer;
    flex-shrink: 0;
  }
  .tabs {
    display: flex;
    gap: 8px;
  }
  .sich-chip {
    margin-left: 4px;
  }
  .fchip.active {
    background: var(--accent-fill);
    color: var(--accent-text);
    box-shadow: var(--shadow-accent);
  }
  .fchip:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .n {
    font-weight: 500;
    opacity: 0.7;
  }

  .search {
    position: relative;
    margin-bottom: 12px;
  }
  .search > span {
    position: absolute;
    left: 12px;
    top: 50%;
    transform: translateY(-50%);
    display: inline-flex;
  }
  .search .input {
    padding-left: 38px;
  }

  /* ---------- Words ---------- */
  .words {
    background: var(--surface);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
    overflow: hidden;
  }
  .w {
    position: relative;
  }
  .w + .w::before {
    content: '';
    position: absolute;
    z-index: 2;
    top: 0;
    left: 33px;
    right: 0;
    border-top: 1px solid var(--border);
    opacity: 0.7;
    pointer-events: none;
  }
  .word {
    display: flex;
    align-items: center;
    min-height: 62px;
    padding: 8px 4px 8px 14px;
    background: var(--surface);
  }
  .main {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 10px;
    align-self: stretch;
    color: inherit;
    text-decoration: none;
  }
  .texts {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    justify-content: center;
  }
  /* German on the first line, the translation (often several meanings) wraps below it. */
  .line1 {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    column-gap: 6px;
    min-width: 0;
  }
  .de {
    font-family: var(--font-display);
    font-size: 17.5px;
    font-weight: 800;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tr {
    flex: 1 0 100%;
    min-width: 0;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    overflow: hidden;
    overflow-wrap: break-word;
    font-size: 15px;
    line-height: 1.3;
    color: var(--text-2);
  }
  .sub {
    font-size: 14px;
    color: var(--muted);
  }
  .pending {
    color: var(--warn);
    font-size: 12px;
    font-weight: 600;
    margin-left: 4px;
  }
  .sich {
    align-self: center;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent);
    font-family: var(--font-display);
    font-size: 12px;
    font-weight: 800;
    line-height: 1.5;
  }
  .hard {
    display: inline-flex;
    color: var(--warn);
    vertical-align: -2px;
  }
  .paused {
    display: inline-flex;
    color: var(--muted);
    vertical-align: -2px;
  }
  .dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .st-new {
    background: var(--surface-3);
  }
  .st-learning {
    background: var(--accent-bar);
  }
  .st-learned {
    background: var(--good);
  }
  .st-known {
    background: var(--good);
    opacity: 0.45;
  }
  .star,
  .word :global(.icon-btn) {
    color: var(--muted);
  }
  .star.on {
    color: var(--accent);
  }
  .hint {
    margin: 10px 8px 0;
  }
  .add-panel {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .done-btn {
    min-height: 38px;
    padding: 6px 14px;
    margin-right: 4px;
    font-size: 16px;
    color: var(--accent);
  }

</style>
