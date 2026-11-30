import { flushSync, tick } from 'svelte';
import { reducedMotion } from './motion';
import { beginPage, endPage, pageLoaded } from './pageLoad';
import { afterOverlays } from './ui/overlay';
import { createSwipeTracker } from './ui/systemSwipe';

/**
 * Minimal hash router: "#/set/12?mode=write" → { path: '/set/12', parts: ['set', '12'], query }.
 * Hash routing keeps GitHub Pages happy (no server rewrites needed).
 *
 * Navigation direction (for page transitions) comes from a history index kept in
 * history.state.idx: a higher index than the current one = forward, lower = back.
 * Moves between two tab roots are 'tab'; replace() is 'replace' (no animation).
 * When the View Transitions API is available (and motion isn't reduced) the route update
 * runs inside document.startViewTransition() and <html data-nav="…"> tells CSS which
 * animation to play (see app.css, "Page transitions"). A move the system already animated
 * (iOS edge swipe, see ui/systemSwipe.ts) gets no animation of ours.
 *
 * Tabs work like iOS: each keeps its own stack of pages. The tab bar shows on every page but
 * sessions and editors (showsTabBar); switching tabs remembers the tab's pages and scroll, and
 * shows the other tab's where it was left. Tapping the current tab goes back to its root.
 * History holds one tab's stack at a time, rewound to entry 0 and rebuilt on each switch.
 *
 * Open dialogs and sheets add same-URL history entries ({ ...state, overlay }) so the system
 * back button closes them first (see ui/overlay.ts). onExternal ignores those pops because the
 * hash doesn't change; go()/replace()/switchTab()/back() drop them before navigating.
 */
export const route = $state({
  path: '/',
  /** The tab this page belongs to (one of TAB_ROOTS). */
  tab: '/' as string,
  parts: [] as string[],
  query: new URLSearchParams(),
});

export type NavDirection = 'forward' | 'back' | 'tab' | 'replace' | 'none';

/** Direction of the latest navigation. */
export const nav = $state({ direction: 'none' as NavDirection });

/** Routes that show the bottom tab bar. */
export const TAB_ROOTS = ['/', '/library', '/levels', '/grammar', '/read'] as const;

export function isTabRoot(path: string): boolean {
  return (TAB_ROOTS as readonly string[]).includes(path);
}

/** Pages that hide the tab bar: sessions, and editors where it would be in the way. */
const NO_TABBAR = new Set(['learn', 'modes', 'study', 'placement', 'card', 'import', 'share', 'paste']);

export function showsTabBar(path: string): boolean {
  const parts = path.split('/').filter(Boolean);
  if (parts[0] === 'grammar' && parts.length >= 3 && parts.at(-1) === 'practice') return false;
  return !NO_TABBAR.has(parts[0] ?? '');
}

/** The tab a page belongs to, when its history doesn't say (a deep link, after a reload). */
export function tabOf(path: string): string {
  let p = path;
  for (let i = 0; i < 6 && !isTabRoot(p); i++) p = parentOf(p);
  return isTabRoot(p) ? p : '/';
}

/** Best guess at a page's parent, for back() when there is no history (e.g. a deep link). */
export function parentOf(path: string): string {
  const parts = path.split('/').filter(Boolean);
  const head = parts[0];
  if (head === 'level' || head === 'placement') return '/levels';
  if (head === 'article' || head === 'paste') return '/read';
  if (head === 'translate') return '/';
  if (head === 'grammar') {
    if (parts[1] === 'stage' && parts[3] === 'practice') return `/grammar/stage/${parts[2]}`;
    if (parts[1] === 'area' && parts[3] === 'practice') return `/grammar/area/${parts[2]}`;
    const topicPractice = parts[2] === 'practice' && !['all', 'review', 'anyway'].includes(parts[1]);
    return topicPractice ? `/grammar/${parts[1]}` : '/grammar';
  }
  if (head === 'set' || head === 'folder' || head === 'card' || head === 'import') return '/library';
  return '/';
}

let idx = 0;
/** Hash we're showing or about to show; dedupes popstate + hashchange for one move. */
let current = '';
const scrollMemo = new Map<number, number>();
/** Hash of each history entry, by index (only what this launch has seen: undefined after a reload). */
let entries: (string | undefined)[] = [];
/** Pages each tab was left on, root first (the current tab's live in history instead). */
const tabStacks = new Map<string, { hash: string; scroll: number }[]>();
/** Our own history.go() back to entry 0 is in flight: run this when it lands. */
let rewinding: (() => void) | null = null;
let rewindTimer: ReturnType<typeof setTimeout> | undefined;

const currentHash = () => location.hash || '#/';

function parse(hash: string) {
  const [path, query = ''] = (hash.replace(/^#/, '') || '/').split('?');
  route.path = path || '/';
  route.parts = route.path.split('/').filter(Boolean).map(decodeURIComponent);
  route.query = new URLSearchParams(query);
}

function pathOf(hash: string) {
  return (hash.replace(/^#/, '') || '/').split('?')[0] || '/';
}

let navToken = 0;

function restoreScroll(dir: NavDirection) {
  const target = dir === 'back' || dir === 'tab' ? (scrollMemo.get(idx) ?? 0) : 0;
  window.scrollTo(0, target);
  if (target <= 0) return;
  // Content often loads async (IndexedDB); retry for a moment until the page is tall enough.
  const until = performance.now() + 600;
  const retry = () => {
    if (Math.abs(window.scrollY - target) < 2 || performance.now() > until) return;
    window.scrollTo(0, target);
    requestAnimationFrame(retry);
  };
  requestAnimationFrame(retry);
}

/** Apply a location change to `route`, animated when possible. */
function commit(hash: string, requested: NavDirection, systemAnimated = false) {
  const from = route.path;
  const to = pathOf(hash);
  const dir: NavDirection =
    requested !== 'replace' && requested !== 'none' && isTabRoot(from) && isTabRoot(to) && from !== to ? 'tab' : requested;
  nav.direction = dir;

  const first = entries[0];
  const tab = first && isTabRoot(pathOf(first)) ? pathOf(first) : tabOf(to);
  const update = () => {
    parse(hash);
    route.tab = tab;
  };

  /** No animation of ours: the page appears as soon as it's ready. */
  const show = async () => {
    const entry = beginPage();
    update();
    await tick();
    restoreScroll(dir);
    await pageLoaded();
    await tick();
    endPage(entry);
  };

  const animate =
    typeof document !== 'undefined' &&
    typeof document.startViewTransition === 'function' &&
    dir !== 'replace' &&
    dir !== 'none' &&
    !systemAnimated &&
    !reducedMotion() &&
    document.visibilityState === 'visible';

  if (!animate) {
    void show();
    return;
  }

  const token = ++navToken;
  const root = document.documentElement;
  root.dataset.nav = dir;
  try {
    const transition = document.startViewTransition(async () => {
      const entry = beginPage();
      update();
      flushSync();
      // The new page is captured when this returns, so give its data a moment to arrive.
      await pageLoaded();
      flushSync();
      if (endPage(entry)) restoreScroll(dir);
    });
    // A newer navigation skips this one; that rejects `ready`, which is expected.
    transition.ready.catch(() => {});
    transition.finished
      .catch(() => {})
      .finally(() => {
        if (token === navToken) delete root.dataset.nav;
      });
  } catch {
    delete root.dataset.nav;
    void show();
  }
}

const swipes = createSwipeTracker(() => window.innerWidth);

/** Back/forward buttons, system swipes, history.back(), or a hash typed by hand. */
function onExternal(e: Event) {
  const systemAnimated = swipes.takeSwipe((e as PopStateEvent).hasUAVisualTransition);
  if (rewinding && e.type === 'popstate') {
    const then = rewinding;
    rewinding = null;
    clearTimeout(rewindTimer);
    idx = 0;
    then();
    return;
  }
  const hash = currentHash();
  if (hash === current) return;
  scrollMemo.set(idx, window.scrollY);
  const stateIdx = (history.state as { idx?: number } | null)?.idx;
  let dir: NavDirection;
  if (typeof stateIdx === 'number') {
    dir = stateIdx < idx ? 'back' : stateIdx > idx ? 'forward' : 'replace';
    idx = stateIdx;
  } else {
    // New entry the browser created for us (e.g. a link to "#/set/3"): stamp it.
    idx += 1;
    history.replaceState({ idx }, '', hash);
    dir = 'forward';
    entries.length = idx;
  }
  entries[idx] = hash;
  current = hash;
  commit(hash, dir, systemAnimated);
}

if (typeof window !== 'undefined') {
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  const stateIdx = (history.state as { idx?: number } | null)?.idx;
  if (typeof stateIdx === 'number') idx = stateIdx;
  else history.replaceState({ idx }, '', currentHash());
  current = currentHash();
  entries[idx] = current;
  parse(current);
  route.tab = tabOf(route.path);
  window.addEventListener('popstate', onExternal);
  window.addEventListener('hashchange', onExternal);
  const passive = { passive: true, capture: true };
  window.addEventListener('touchstart', (e) => swipes.touchStart(e.touches[0].clientX), passive);
  window.addEventListener('touchcancel', () => swipes.touchCancel(), passive);
}

function toHash(path: string, query?: Record<string, string | number>) {
  const q = query ? `?${new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]))}` : '';
  return `#${path}${q}`;
}

/** Navigate, e.g. go('/set/3') or go('/card/new', { set: 3 }). */
export function go(path: string, query?: Record<string, string | number>) {
  // A tab's root ("Start with a level" → Levels) opens that tab at its root.
  if (!query && isTabRoot(path)) {
    tabStacks.delete(path);
    switchTab(path);
    return;
  }
  const hash = toHash(path, query);
  afterOverlays(() => {
    if (hash === current) return;
    scrollMemo.set(idx, window.scrollY);
    idx += 1;
    // Entries after this one are gone now; forget their scroll positions.
    for (const k of scrollMemo.keys()) if (k >= idx) scrollMemo.delete(k);
    history.pushState({ idx }, '', hash);
    entries.length = idx;
    entries[idx] = hash;
    current = hash;
    commit(hash, 'forward');
  });
}

/** Replace the current entry (no new history entry, no animation). */
export function replace(path: string) {
  const hash = `#${path}`;
  afterOverlays(() => {
    history.replaceState({ idx }, '', hash);
    entries[idx] = hash;
    current = hash;
    commit(hash, 'replace');
  });
}

/** Go back to history entry 0 (silently: the router ignores that pop), then run `then`. */
function rewind(then: () => void) {
  if (idx === 0) {
    then();
    return;
  }
  rewinding = then;
  // Should land within a frame; if no popstate comes, carry on from where history is.
  rewindTimer = setTimeout(() => {
    if (rewinding !== then) return;
    rewinding = null;
    idx = (history.state as { idx?: number } | null)?.idx ?? 0;
    then();
  }, 600);
  history.go(-idx);
}

/**
 * Switch tab (used by the tab bar), with the quick crossfade. The tab being left keeps its
 * pages; the other shows the page it was left on. Tapping the current tab goes to its root.
 */
export function switchTab(path: string) {
  afterOverlays(() => {
    const from = route.tab;
    scrollMemo.set(idx, window.scrollY);
    if (path === from) {
      tabStacks.delete(path);
      if (idx === 0 && current === `#${path}`) return;
      rewind(() => {
        const hash = `#${path}`;
        history.replaceState({ idx: 0 }, '', hash);
        for (const k of scrollMemo.keys()) if (k > 0) scrollMemo.delete(k);
        entries = [hash];
        current = hash;
        commit(hash, 'back');
      });
      return;
    }
    const left = entries
      .slice(0, idx + 1)
      .map((hash, i) => ({ hash, scroll: scrollMemo.get(i) ?? 0 }))
      .filter((x): x is { hash: string; scroll: number } => !!x.hash);
    if (left[0]?.hash !== `#${from}`) left.unshift({ hash: `#${from}`, scroll: 0 });
    tabStacks.set(from, left);
    const stack = tabStacks.get(path) ?? [{ hash: `#${path}`, scroll: 0 }];
    tabStacks.delete(path);
    rewind(() => {
      scrollMemo.clear();
      entries = [];
      stack.forEach((x, i) => {
        if (i === 0) history.replaceState({ idx: 0 }, '', x.hash);
        else history.pushState({ idx: i }, '', x.hash);
        entries[i] = x.hash;
        scrollMemo.set(i, x.scroll);
      });
      idx = stack.length - 1;
      current = stack[idx].hash;
      commit(current, 'tab');
    });
  });
}

export function back(fallback = '/') {
  afterOverlays(() => {
    if (idx > 0) {
      history.back();
      return;
    }
    // Opened directly on this page (no in-app history): go "up" to the fallback.
    const hash = `#${fallback}`;
    if (hash === current) return;
    scrollMemo.delete(idx);
    history.replaceState({ idx }, '', hash);
    entries[idx] = hash;
    current = hash;
    commit(hash, 'back');
  });
}
