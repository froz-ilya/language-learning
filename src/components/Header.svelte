<script lang="ts">
  import type { Snippet } from 'svelte';
  import Icon from './Icon.svelte';
  import { back } from '../lib/router.svelte';
  import { t } from '../lib/i18n.svelte';

  /**
   * Page header. `backTo` shows a back chevron (navigates back, falling back to that path).
   * `actions` renders on the right (icon buttons), `below` as a row under the title.
   * `sticky` keeps it at the top while the page scrolls.
   */
  let {
    title,
    subtitle = '',
    backTo,
    actions,
    below,
    sticky = false,
  }: { title: string; subtitle?: string; backTo?: string; actions?: Snippet; below?: Snippet; sticky?: boolean } = $props();

  // The bar gets its background only once content runs under it.
  let scrolled = $state(typeof window !== 'undefined' && window.scrollY > 8);
</script>

<svelte:window onscroll={() => (scrolled = window.scrollY > 8)} />

<header class:sticky class:stuck={sticky && scrolled}>
  <div class="header">
    {#if backTo !== undefined}
      <button class="icon-btn back" aria-label={t('common.back')} onclick={() => back(backTo)}><Icon name="back" /></button>
    {/if}
    <div class="titles">
      <h1>{title}</h1>
      {#if subtitle}<div class="muted small">{subtitle}</div>{/if}
    </div>
    {#if actions}<div class="actions">{@render actions()}</div>{/if}
  </div>
  {@render below?.()}
</header>

<style>
  header {
    margin-bottom: 8px;
  }
  .sticky {
    position: sticky;
    top: max(var(--safe-top), var(--offline-h));
    z-index: 20;
    margin: -4px -16px 8px;
    padding: 4px 16px 0;
  }
  .stuck {
    background: var(--chrome-bg);
    -webkit-backdrop-filter: blur(16px);
    backdrop-filter: blur(16px);
    box-shadow: 0 1px 0 var(--hairline);
  }
  .header {
    display: flex;
    align-items: center;
    gap: 4px;
    min-height: 52px;
    margin: 0 -8px;
  }
  .titles {
    flex: 1;
    min-width: 0;
    padding: 0 8px;
  }
  h1 {
    font-size: 30px;
    font-weight: 900;
    letter-spacing: -0.015em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .titles :global(.small) {
    margin-top: 1px;
  }
  .actions {
    display: flex;
    gap: 2px;
  }
  .back {
    margin-right: -4px;
  }
</style>
