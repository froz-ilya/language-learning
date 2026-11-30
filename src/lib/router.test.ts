import { describe, expect, it } from 'vitest';
import { showsTabBar, tabOf } from './router.svelte';

describe('tab bar', () => {
  it('shows on pages you browse, not in sessions or editors', () => {
    for (const p of ['/', '/library', '/set/3', '/folder/2', '/level/A1', '/translate', '/search', '/settings', '/article/dw/1', '/grammar/weil', '/grammar/cheat/order', '/grammar/area/order', '/grammar/stage/2'])
      expect(showsTabBar(p), p).toBe(true);
    for (const p of ['/learn/set/3', '/modes/set/3', '/study/set/3/write', '/placement/A1', '/card/new', '/card/5', '/import', '/share', '/paste', '/grammar/weil/practice', '/grammar/stage/2/practice', '/grammar/review/practice'])
      expect(showsTabBar(p), p).toBe(false);
  });

  it('guesses the tab of a page opened without history', () => {
    expect(tabOf('/set/3')).toBe('/library');
    expect(tabOf('/level/B1')).toBe('/levels');
    expect(tabOf('/grammar/stage/2')).toBe('/grammar');
    expect(tabOf('/article/dw/1')).toBe('/read');
    expect(tabOf('/translate')).toBe('/');
    expect(tabOf('/read')).toBe('/read');
  });
});
