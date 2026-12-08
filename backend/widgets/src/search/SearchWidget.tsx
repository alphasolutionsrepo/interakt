import { render } from 'preact';
import { useSignal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import DOMPurify from 'dompurify';

import type {
  DisplayConfig,
  DisplayField,
  DisplayFieldRole,
  Facet,
  SearchConfig,
  SearchResponse,
  SearchResultHit,
} from '../shared/types';
import { createShadowHost } from '../shared/shadow-host';
import { safeLink } from '../shared/safe-link';
import { searchShortcutLabel } from '../shared/shortcut';
import { isMouseClick } from '../shared/pointer';
import { resolveTheme } from '../shared/theme';
import {
  resolveApiBase,
  performSearch,
  performAutocomplete,
  streamSummarize,
  ApiError,
  TURNED_OFF_CODE,
} from '../shared/api-client';
import widgetCss from '../styles/widget.css?raw';
import { parseSummary, citedNumbers, labelCitation, type InlineRun } from './summary-format';

interface InitializedWidget {
  destroy: () => void;
}

const instances = new Map<string, InitializedWidget>();

/** A search runs this long after the last keystroke. */
const SEARCH_DELAY_MS = 300;
/**
 * With summaryTrigger 'pause', the summary starts once this long has passed since the
 * visitor's last keystroke or filter click (and never before that search's results land).
 */
const SUMMARY_PAUSE_MS = 1000;

/** Shown in the summary's place when there is no summary, so "Summarizing…" never just disappears. */
const SUMMARY_NOTES = {
  noAnswer: "No AI summary for this search: the results don't answer it directly.",
  failed: "The AI summary isn't available right now.",
  // The server answers 429 for a minute limit and for the daily limit alike
  paused: 'AI summaries are paused for now. Please try again later.',
} as const;

export const SearchDropinUI = {
  /** The open-search shortcut as this visitor's keyboard shows it: '⌘K' or 'Ctrl+K'. */
  shortcutLabel(): string {
    return searchShortcutLabel();
  },

  init(config: SearchConfig): void {
    if (!config?.containerId) throw new Error('[Interakt] containerId is required');
    if (!config?.accessToken) throw new Error('[Interakt] accessToken is required');

    instances.get(config.containerId)?.destroy();

    const host = createShadowHost(config.containerId, widgetCss);
    const apiBaseUrl = resolveApiBase(config.apiBaseUrl);

    // Search experiences don't have a per-experience embedConfig endpoint
    // (widget-config is AI-experience-scoped). Theme comes entirely from
    // caller props; apply once at mount.
    const theme = resolveTheme(config.theme, {
      primaryColor: config.primaryColor,
      backgroundColor: config.backgroundColor,
      surfaceColor: config.surfaceColor,
      borderRadius: config.borderRadius,
      fontFamily: config.fontFamily,
    });
    host.applyCssVars(theme.cssVars);

    // The experience's area is switched off for this installation: the widget removes itself
    // from the host page, through the same destroy path as an explicit teardown
    // (only this instance, and only if it is still the registered one: a re-init in the same
    // container may have replaced it, and the replacement must stay)
    const removeSelf = () => {
      if (instances.get(config.containerId) === instance) instance.destroy();
    };

    render(<SearchApp config={config} apiBaseUrl={apiBaseUrl} onTurnedOff={removeSelf} />, host.mount);

    const instance: InitializedWidget = {
      destroy() {
        render(null, host.mount);
        host.destroy();
        instances.delete(config.containerId);
      },
    };
    instances.set(config.containerId, instance);
  },

  destroy(containerId?: string): void {
    if (containerId) {
      instances.get(containerId)?.destroy();
      return;
    }
    instances.forEach((inst) => inst.destroy());
    instances.clear();
  },
};

interface SearchAppProps {
  config: SearchConfig;
  apiBaseUrl: string;
  /** Called when the server answers that the Search area is switched off. */
  onTurnedOff: () => void;
}

function SearchApp({ config, apiBaseUrl, onTurnedOff }: SearchAppProps) {
  const isInline = config.mode === 'inline';
  const open = useSignal<boolean>(isInline);
  const query = useSignal('');
  const loading = useSignal(false);
  const results = useSignal<SearchResultHit[]>([]);
  const total = useSignal<number>(0);
  const suggestions = useSignal<string[]>([]);
  const errorMsg = useSignal<string | null>(null);
  /** The search experience's admin-configured display config, returned with each search response. */
  const displayConfig = useSignal<DisplayConfig | null>(null);
  /** The results the current summary was given, in prompt order: citation [n] is entry n-1. */
  const summarySources = useSignal<SummarySource[]>([]);
  /** The query the results did not answer: no overview is shown, and it is not asked for again. */
  const summaryDeclinedFor = useSignal<string | null>(null);
  /** All facets returned by the search — only the first `terms` facet is rendered as category chips. */
  const facets = useSignal<Facet[]>([]);
  /**
   * Active category chip: one selected value from the primary terms facet,
   * e.g. `{ field: 'contentType', value: 'article' }`. Single-select only
   * — richer faceted browsing lives in the (future) full-page search. */
  const activeChip = useSignal<{ field: string; value: string } | null>(null);
  /** Index of the currently-highlighted result for keyboard navigation. -1 = none. */
  const selected = useSignal<number>(-1);
  /** The result under the pointer: a highlight only. Enter never opens it; `selected` does that. */
  const hovered = useSignal<number>(-1);
  /** AI-generated summary text streamed from /api/v1/summarize for the current query. */
  const summary = useSignal<string>('');
  const summaryStreaming = useSignal<boolean>(false);
  /** A short note shown in the summary's place when there is no summary to show (never a silent gap). */
  const summaryNote = useSignal<string | null>(null);
  /** Set to false after a 403/404 so we stop attempting summaries for this session. */
  const summaryEnabled = useRef<boolean>(true);
  const summaryOnClick = config.summaryTrigger === 'button';
  /** The summary waiting for the visitor to pause, and when they last changed the search. */
  const summaryTimerRef = useRef<number | null>(null);
  const lastChangeAtRef = useRef<number>(0);
  /** The query whose summary was started (shown, being written, or stopped). */
  const summaryForRef = useRef<string | null>(null);

  const debounceRef = useRef<number | null>(null);
  const lastQueryRef = useRef<string>('');
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLUListElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const summaryAbortRef = useRef<AbortController | null>(null);
  /** The query whose summary was stopped by closing the search; reopening writes it again. */
  const summaryStoppedForRef = useRef<string | null>(null);

  const clearSummaryTimer = () => {
    if (summaryTimerRef.current != null) window.clearTimeout(summaryTimerRef.current);
    summaryTimerRef.current = null;
  };

  /**
   * Cancel the search still waiting out its typing delay. The ref goes back to null, because
   * Enter reads it as "a search is waiting".
   */
  const cancelPendingSearch = () => {
    if (debounceRef.current != null) window.clearTimeout(debounceRef.current);
    debounceRef.current = null;
  };

  /** Stop the summary being written, so the server stops generating it. */
  const cancelSummary = () => {
    clearSummaryTimer();
    summaryForRef.current = null;
    summaryAbortRef.current?.abort();
    summaryAbortRef.current = null;
    summary.value = '';
    summaryNote.value = null;
    summaryStreaming.value = false;
  };

  useEffect(() => {
    return () => {
      cancelPendingSearch();
      clearSummaryTimer();
      // Removed from the page (destroy, or a new init on the same container)
      summaryAbortRef.current?.abort();
    };
  }, []);

  const openSearch = () => {
    open.value = true;
    config.onEvent?.({ type: 'search:open' });
    const stopped = summaryStoppedForRef.current;
    summaryStoppedForRef.current = null;
    if (stopped !== null && stopped === lastQueryRef.current && startsSummary()) {
      summaryForRef.current = stopped;
      void runSummary(stopped, results.value);
    }
  };

  // Esc, the close button and the backdrop. A summary still being written is stopped:
  // nobody can read it, and the model would keep running to the end.
  const close = () => {
    open.value = false;
    config.onEvent?.({ type: 'search:close' });
    if (summaryStreaming.value) {
      summaryStoppedForRef.current = lastQueryRef.current;
      cancelSummary();
    }
  };

  // ⌘K / Ctrl+K opens the modal search from anywhere on the host page.
  // Only active in modal mode — inline mode is always visible.
  useEffect(() => {
    if (isInline) return;
    const onKey = (e: KeyboardEvent) => {
      const isCmdK = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k';
      if (isCmdK) {
        e.preventDefault();
        if (!open.value) openSearch();
      } else if (e.key === 'Escape' && open.value) {
        close();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runSearch = async (q: string, chipOverride?: { field: string; value: string } | null) => {
    // Any in-flight summary belongs to the previous query — cancel it.
    cancelSummary();
    summaryStoppedForRef.current = null;
    summaryDeclinedFor.value = null;

    if (!q.trim()) {
      // A search still on its way is out of date now: its answer must not fill the results back in
      lastQueryRef.current = '';
      loading.value = false;
      results.value = [];
      suggestions.value = [];
      total.value = 0;
      errorMsg.value = null;
      selected.value = -1;
      facets.value = [];
      activeChip.value = null;
      return;
    }
    lastQueryRef.current = q;
    loading.value = true;
    errorMsg.value = null;
    // Fire as soon as the query is submitted — hosts tracking "searches
    // issued" want this before the response lands. Distinct from
    // search:results which fires after.
    config.onEvent?.({ type: 'search:query', payload: { query: q } });

    // `chipOverride === undefined` means "use the current activeChip";
    // `chipOverride === null` means "clear the chip for this search".
    const chip = chipOverride === undefined ? activeChip.value : chipOverride;
    const searchParams: Parameters<typeof performSearch>[2] & {
      filters?: Array<{ field: string; operator: string; value: unknown }>;
    } = { query: q, page: 1 };
    if (chip) {
      searchParams.filters = [{ field: chip.field, operator: 'eq', value: chip.value }];
    }

    try {
      const [searchResult, suggestionsList] = await Promise.all([
        performSearch(apiBaseUrl, config.accessToken, searchParams, config.testMode) as Promise<SearchResponse>,
        performAutocomplete(apiBaseUrl, config.accessToken, q).catch(() => []),
      ]);

      if (lastQueryRef.current !== q) return; // stale
      results.value = searchResult.results ?? [];
      total.value = searchResult.total?.value ?? results.value.length;
      displayConfig.value = searchResult.displayConfig ?? null;
      // Preserve facet buckets across chip toggles so the chip row doesn't
      // collapse to the single selected value. Only replace when the server
      // returns a full facet set (no active chip).
      if (!chip && searchResult.facets) {
        facets.value = searchResult.facets;
      } else if (!facets.value.length && searchResult.facets) {
        facets.value = searchResult.facets;
      }
      suggestions.value = suggestionsList;
      // Nothing is selected until the visitor moves to a result with the arrow keys (or the
      // pointer), so Enter runs the search instead of opening the first link.
      selected.value = -1;
      hovered.value = -1;
      // New results start at the top
      if (bodyRef.current) bodyRef.current.scrollTop = 0;
      config.onEvent?.({
        type: 'search:results',
        payload: { query: q, count: results.value.length },
      });
      if (results.value.length === 0) {
        config.onEvent?.({ type: 'search:no_results', payload: { query: q } });
      }

      // Kick off the AI summary in parallel. Opt-out via `aiSummary: false`
      // on the caller's init. A 403 also flips summaryEnabled off for the
      // rest of the session so we don't hammer a disabled endpoint.
      if (startsSummary() && !summaryOnClick) scheduleSummary(q);
    } catch (err) {
      if (err instanceof ApiError && err.code === TURNED_OFF_CODE) {
        onTurnedOff();
        return;
      }
      // An out-of-date search failing says nothing about the current one
      if (lastQueryRef.current !== q) return;
      errorMsg.value =
        err instanceof ApiError ? err.message : 'Search failed. Please try again.';
      results.value = [];
      total.value = 0;
      selected.value = -1;
    } finally {
      // Only the current search ends the "Searching…" state
      if (lastQueryRef.current === q) loading.value = false;
    }
  };

  const startsSummary = () =>
    config.aiSummary !== false && summaryEnabled.current && results.value.length >= 3;

  /** Start the summary for q now (Enter, the button, or the pause has passed). */
  const startSummaryNow = (q: string) => {
    clearSummaryTimer();
    // Not while a newer search is loading or waiting to run: the results on screen are the old ones
    if (loading.value || query.value !== q || lastQueryRef.current !== q || summaryForRef.current === q || !startsSummary()) return;
    // Closed while waiting: write it when the search is reopened
    if (!open.value) {
      summaryStoppedForRef.current = q;
      return;
    }
    summaryForRef.current = q;
    void runSummary(q, results.value);
  };

  /** Start the summary for q once the visitor has paused (SUMMARY_PAUSE_MS since their last change). */
  const scheduleSummary = (q: string) => {
    clearSummaryTimer();
    const wait = Math.max(0, lastChangeAtRef.current + SUMMARY_PAUSE_MS - Date.now());
    summaryTimerRef.current = window.setTimeout(() => startSummaryNow(q), wait);
  };

  const runSummary = async (q: string, hits: SearchResultHit[]) => {
    const ac = new AbortController();
    summaryAbortRef.current = ac;
    summary.value = '';
    summaryNote.value = null;
    summaryStreaming.value = true;
    const sent = hits.slice(0, 10);
    summarySources.value = sent.map((h) => {
      const r = renderResultFields(h, displayConfig.value);
      // Only web links: a citation's href comes from the index's data
      return { title: r.titleText, url: safeLink(r.url) };
    });

    try {
      const payload = {
        query: q,
        // The real total, so the overview can say how much there is to look at
        totalResults: total.value || hits.length,
        results: sent.map((h, i) => ({
          id: h.id,
          index: { id: 'default', name: 'default' },
          fields: h.source ?? {},
          // The title and link the visitor sees on the result: the links in the overview match
          title: summarySources.value[i].title,
          url: summarySources.value[i].url,
        })),
      };
      for await (const item of streamSummarize(
        apiBaseUrl,
        config.accessToken,
        payload,
        ac.signal,
        config.testMode,
      )) {
        // Bail if the query has moved on.
        if (lastQueryRef.current !== q) return;
        if ('text' in item) {
          summary.value += item.text;
        } else if (item.outcome === 'no_answer') {
          // The results do not answer it: no overview, and no asking again for this query.
          // Any text already shown is taken back.
          summary.value = '';
          summaryNote.value = SUMMARY_NOTES.noAnswer;
          summaryDeclinedFor.value = q;
          config.onEvent?.({ type: 'search:summary_no_answer', payload: { query: q } });
        }
      }
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        // Summarize not enabled for this experience — stop trying.
        summaryEnabled.current = false;
      }
      const notOffered = err instanceof ApiError && (err.status === 403 || err.status === 404);
      // A summary that stopped partway is taken away rather than left looking finished: the
      // results stay, and the visitor can ask again. A short note says why there is no summary
      // (nothing when the visitor typed on and the request was cancelled, or when this experience
      // doesn't offer summaries at all).
      if (summaryAbortRef.current === ac && !ac.signal.aborted) {
        summary.value = '';
        if (!notOffered) summaryNote.value = err instanceof ApiError && err.status === 429 ? SUMMARY_NOTES.paused : SUMMARY_NOTES.failed;
      }
    } finally {
      if (summaryAbortRef.current === ac) {
        summaryStreaming.value = false;
        // The stream ended with no text and no outcome: say so rather than vanish
        if (!ac.signal.aborted && summary.value === '' && summaryNote.value === null && summaryDeclinedFor.value !== q && summaryEnabled.current) {
          summaryNote.value = SUMMARY_NOTES.failed;
        }
        // Nothing came back (an error or an empty answer): the visitor can ask again
        if (!ac.signal.aborted && summary.value === '' && summaryForRef.current === q && summaryDeclinedFor.value !== q) summaryForRef.current = null;
      }
    }
  };

  const onInput = (raw: string) => {
    query.value = raw;
    // What was selected or hovered belonged to the old text: Enter must not open it
    selected.value = -1;
    hovered.value = -1;
    // New queries reset the chip so the full facet set gets reloaded.
    activeChip.value = null;
    lastChangeAtRef.current = Date.now();
    // Still typing: the summary waits for the pause
    clearSummaryTimer();
    cancelPendingSearch();
    // An emptied field clears at once; a search waits for the visitor to stop typing
    if (!raw.trim()) {
      void runSearch('', null);
      return;
    }
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      void runSearch(raw, null);
    }, SEARCH_DELAY_MS);
  };

  /**
   * Enter with no result selected: run the search for what is typed now (a search still waiting
   * out its delay runs at once) and, in 'pause' mode, ask for the summary without waiting for
   * the pause. With summaryTrigger 'button' only the button asks for the summary.
   */
  const submitSearch = () => {
    const q = query.value;
    if (!q.trim()) return;
    const waiting = debounceRef.current != null;
    cancelPendingSearch();
    // A search still waiting out its delay, one that failed (so the visitor can try again), or
    // results shown for another query: search now
    if (waiting || errorMsg.value || lastQueryRef.current !== q) {
      lastChangeAtRef.current = 0; // the summary follows the results at once
      // With the category chip shown as chosen (typing already cleared it for a new query)
      void runSearch(q);
    } else if (!summaryOnClick) {
      startSummaryNow(lastQueryRef.current);
    }
  };

  /**
   * Toggle a category chip. If the same chip is clicked again, clear it and
   * refetch the unfiltered result set. Otherwise apply the chip and refetch.
   */
  const toggleChip = (field: string, value: string, byMouse = false) => {
    const current = activeChip.value;
    const sameChip = current?.field === field && current?.value === value;
    const next = sameChip ? null : { field, value };
    activeChip.value = next;
    lastChangeAtRef.current = Date.now();
    // This search covers the text typed so far: a search still waiting to run would drop the filter
    cancelPendingSearch();
    config.onEvent?.({
      type: 'search:facet_toggled',
      payload: { field, value, selected: !sameChip },
    });
    runSearch(query.value, next);
    // After a mouse click, back to the search field so the arrow keys and Enter keep
    // working. From the keyboard, focus stays on the chip so the visitor can keep tabbing;
    // after a tap, too, so no on-screen keyboard opens.
    if (byMouse) inputRef.current?.focus();
  };

  /** Inline mode's clear (×) button: empties the field and the results at once. */
  const clearSearch = () => {
    cancelPendingSearch();
    query.value = '';
    activeChip.value = null;
    void runSearch('', null);
    inputRef.current?.focus();
  };

  const openResult = (hit: SearchResultHit) => {
    const rendered = renderResultFields(hit, displayConfig.value);
    const url = rendered.url;
    config.onEvent?.({
      type: 'search:result_clicked',
      payload: { id: hit.id, url },
    });
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
  };

  /**
   * Safari ends an input-method composition before the keydown of the Enter that confirmed it,
   * which then reports isComposing false and keyCode 229. Remembered until that keydown has run
   */
  const compositionJustEndedRef = useRef(false);
  const onCompositionEnd = () => {
    compositionJustEndedRef.current = true;
    window.setTimeout(() => { compositionJustEndedRef.current = false; }, 0);
  };

  const onInputKeyDown = (e: KeyboardEvent) => {
    // Keys that pick or confirm an input-method composition (Japanese, Chinese, ...) belong
    // to the input method. keyCode 229 alone is not enough: some on-screen keyboards report it
    // for ordinary keys
    if (e.isComposing || (e.keyCode === 229 && compositionJustEndedRef.current)) return;
    const r = results.value;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (r.length === 0) return;
      const before = selected.value;
      // Up on the first result goes back to nothing selected, where Enter searches
      selected.value = e.key === 'ArrowDown'
        ? Math.min(before + 1, r.length - 1)
        : Math.max(before - 1, -1);
      // Only a real move scrolls. Back to nothing selected finds no row, so the area stays put
      if (selected.value !== before) scrollSelectedIntoView();
    } else if (e.key === 'Enter') {
      const idx = selected.value;
      if (!(idx >= 0 && idx < r.length)) {
        e.preventDefault();
        submitSearch();
      } else {
        e.preventDefault();
        // Opens a result with a link and reports the choice, as before. Without a link, Enter
        // also asks for the summary now (with summaryTrigger 'button', only the button does)
        openResult(r[idx]);
        if (!renderResultFields(r[idx], displayConfig.value).url && !summaryOnClick) {
          startSummaryNow(lastQueryRef.current);
        }
      }
    }
    // Esc is handled globally in the keydown listener above so the shortcut
    // works whether or not the input has focus.
  };

  const scrollSelectedIntoView = () => {
    // Back on the first result: show the summary above it again. In a modal the results
    // area scrolls; inline, the page does, so the summary is brought into view.
    if (selected.value === 0 && bodyRef.current) {
      bodyRef.current.scrollTop = 0;
      if (isInline) bodyRef.current.firstElementChild?.scrollIntoView({ block: 'nearest' });
      return;
    }
    const list = resultsRef.current;
    if (!list) return;
    // By position: the highlight class moves on the next render, after this runs
    const el = list.querySelectorAll<HTMLLIElement>('.ik-result')[selected.value];
    if (el) el.scrollIntoView({ block: 'nearest' });
  };

  if (!isInline && !open.value) {
    return (
      <button
        class="ik-launcher ik-launcher--search"
        aria-label="Open search"
        title={`Search (${searchShortcutLabel()})`}
        aria-keyshortcuts="Control+K Meta+K"
        onClick={openSearch}
      >
        <SearchIcon />
      </button>
    );
  }

  return (
    <div class={isInline ? 'ik-search ik-search--inline' : 'ik-search ik-search--modal'}>
      {!isInline && <div class="ik-backdrop" onClick={close} />}
      <div class="ik-search-panel">
        <div class="ik-search-row">
          <button
            type="button"
            class="ik-search-btn"
            aria-label="Search"
            // The search box keeps the focus, so typing, the arrow keys and Enter go on working
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              submitSearch();
              inputRef.current?.focus();
            }}
          >
            <SearchIcon />
          </button>
          <input
            ref={inputRef}
            class="ik-search-input"
            type="search"
            placeholder="Search…"
            value={query.value}
            onInput={(e) => onInput((e.currentTarget as HTMLInputElement).value)}
            onKeyDown={onInputKeyDown}
            onCompositionEnd={onCompositionEnd}
            autoFocus
            aria-autocomplete="list"
            aria-activedescendant={
              selected.value >= 0 ? `ik-result-${selected.value}` : undefined
            }
          />
          {isInline && query.value !== '' && (
            <button class="ik-icon-btn" aria-label="Clear search" onClick={clearSearch}>
              <CloseIcon />
            </button>
          )}
          {!isInline && <Kbd label="Esc" />}
          {!isInline && (
            <button class="ik-icon-btn" aria-label="Close search" onClick={close}>
              <CloseIcon />
            </button>
          )}
        </div>

        {loading.value && <div class="ik-status">Searching…</div>}
        {errorMsg.value && <div class="ik-status ik-status--error">{errorMsg.value}</div>}

        {/*
          Autocomplete suggestions are a pre-results affordance — they help
          the user form or correct the query. Once results land, they're
          noise and push the actual results below the fold. Render only
          while results are empty.
        */}
        {!loading.value && suggestions.value.length > 0 && results.value.length === 0 && (
          <div class="ik-suggestions">
            {suggestions.value.slice(0, 5).map((s) => (
              <button key={s} class="ik-chip" onClick={() => onInput(s)}>
                {s}
              </button>
            ))}
          </div>
        )}

        {config.facets !== false && (
          <CategoryChips
            facets={facets.value}
            activeChip={activeChip.value}
            onToggle={toggleChip}
          />
        )}

        {/* The summary and the results scroll as one area, so a long summary never
            hides the results: moving down the results scrolls the summary away */}
        <div class="ik-search-body" ref={bodyRef}>
          {(summary.value || summaryStreaming.value) && (
            <AiSummary text={summary.value} streaming={summaryStreaming.value} sources={summarySources.value} />
          )}
          {summaryNote.value && !summary.value && !summaryStreaming.value && (
            <div class="ik-summary-note" role="status">{summaryNote.value}</div>
          )}
          {summaryOnClick && !summary.value && !summaryStreaming.value && !loading.value
            && query.value.trim() !== '' && query.value === lastQueryRef.current && summaryDeclinedFor.value !== query.value && startsSummary() && (
            <button type="button" class="ik-summary-ask" onClick={() => startSummaryNow(lastQueryRef.current)}>
              <span aria-hidden="true">✦</span> AI summary
            </button>
          )}

          <ResultsList
            listRef={resultsRef}
            results={results.value}
            displayConfig={displayConfig.value}
            query={query.value}
            selectedIndex={selected.value}
            hoverIndex={hovered.value}
            onHover={(idx) => (hovered.value = idx)}
            onClick={(hit) => openResult(hit)}
          />
        </div>

        {total.value > 0 && (
          <div class="ik-search-footer">
            <span>
              {results.value.length < total.value
                ? `Showing ${results.value.length} of ${total.value} ${total.value === 1 ? 'result' : 'results'}`
                : `${total.value} ${total.value === 1 ? 'result' : 'results'}`}
            </span>
            <span class="ik-footer-right">
              <span class="ik-kbd-hints">
                <Kbd label="↑" />
                <Kbd label="↓" />
                to navigate
                {selected.value >= 0 && (
                  <>
                    <Kbd label="↵" />
                    to open
                  </>
                )}
              </span>
              {config.seeAllUrl && results.value.length < total.value && (
                <a
                  class="ik-see-all"
                  href={config.seeAllUrl.replace(':q', encodeURIComponent(query.value))}
                  onClick={() => {
                    config.onEvent?.({
                      type: 'search:see_all',
                      payload: { query: query.value, total: total.value },
                    });
                  }}
                >
                  See all results →
                </a>
              )}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Results
// ─────────────────────────────────────────────────────────────────────────────

interface ResultsListProps {
  results: SearchResultHit[];
  displayConfig: DisplayConfig | null;
  query: string;
  selectedIndex: number;
  hoverIndex: number;
  onHover: (index: number) => void;
  onClick: (hit: SearchResultHit) => void;
  listRef: { current: HTMLUListElement | null };
}

function ResultsList({
  results,
  displayConfig,
  query,
  selectedIndex,
  hoverIndex,
  onHover,
  onClick,
  listRef,
}: ResultsListProps) {
  if (!query.trim()) return null;
  if (results.length === 0) return <div class="ik-status">No results</div>;

  return (
    <ul
      class="ik-results"
      role="listbox"
      ref={(el) => {
        listRef.current = el;
      }}
    >
      {results.map((hit, i) => (
        <ResultItem
          key={hit.id}
          hit={hit}
          displayConfig={displayConfig}
          index={i}
          selected={i === selectedIndex}
          hovered={i === hoverIndex}
          onHover={onHover}
          onClick={onClick}
        />
      ))}
    </ul>
  );
}

interface ResultItemProps {
  hit: SearchResultHit;
  displayConfig: DisplayConfig | null;
  index: number;
  selected: boolean;
  hovered: boolean;
  onHover: (index: number) => void;
  onClick: (hit: SearchResultHit) => void;
}

function ResultItem({
  hit,
  displayConfig,
  index,
  selected,
  hovered,
  onHover,
  onClick,
}: ResultItemProps) {
  const rendered = renderResultFields(hit, displayConfig);
  const klass = `ik-result${selected ? ' ik-result--selected' : ''}${hovered ? ' ik-result--hover' : ''}`;

  return (
    <li
      id={`ik-result-${index}`}
      class={klass}
      role="option"
      aria-selected={selected}
      onMouseEnter={() => onHover(index)}
      onMouseLeave={() => onHover(-1)}
    >
      <button type="button" class="ik-result-link" onClick={() => onClick(hit)}>
        {rendered.image && (
          <img
            class="ik-result-image"
            src={rendered.image}
            alt=""
            loading="lazy"
            onError={(e) => ((e.currentTarget as HTMLImageElement).style.display = 'none')}
          />
        )}
        <div class="ik-result-body">
          <div class="ik-result-title-row">
            <div
              class="ik-result-title"
              dangerouslySetInnerHTML={{ __html: sanitizeHighlighted(rendered.titleHtml) }}
            />
            {rendered.price && <span class="ik-result-price">{rendered.price}</span>}
          </div>
          {(rendered.badge || rendered.rating != null) && (
            <div class="ik-result-meta">
              {rendered.badge && <span class="ik-result-badge">{rendered.badge}</span>}
              {rendered.rating != null && <ResultStars value={rendered.rating} />}
            </div>
          )}
          {rendered.snippetHtml && (
            <div
              class="ik-result-snippet"
              dangerouslySetInnerHTML={{ __html: sanitizeHighlighted(rendered.snippetHtml) }}
            />
          )}
        </div>
        {rendered.url && <ExternalIcon />}
      </button>
    </li>
  );
}

/** Small inline star rating, reused from the chat preset renderer approach. */
function ResultStars({ value }: { value: number }) {
  const stars = Math.min(Math.max(0, value), 5);
  const full = Math.floor(stars);
  const hasHalf = stars - full >= 0.3;
  return (
    <span class="ik-result-rating" aria-label={`${stars.toFixed(1)} out of 5`}>
      {Array.from({ length: 5 }, (_, i) => {
        const state = i < full ? 'full' : i === full && hasHalf ? 'half' : 'empty';
        return (
          <svg key={i} viewBox="0 0 20 20" width="10" height="10" class={`ik-star ik-star--${state}`}>
            <path
              d="M10 1.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L10 14.9 4.8 17.6l1-5.8L1.5 7.7l5.9-.9z"
              fill={state === 'empty' ? 'none' : 'currentColor'}
              stroke="currentColor"
              stroke-width="1"
              stroke-linejoin="round"
            />
          </svg>
        );
      })}
      <span class="ik-result-rating-num">{stars.toFixed(1)}</span>
    </span>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// Field resolution — displayConfig-aware, with dot-path support and
// heuristic fallback. Mirrors how the demo-site's DynamicResultCard picks
// fields so admin-configured experiences render consistently everywhere.
// ─────────────────────────────────────────────────────────────────────────────

interface RenderedResult {
  titleHtml: string;
  snippetHtml: string | null;
  image: string | undefined;
  url: string | undefined;
  /** Formatted price string (e.g., "$149.99"), only present if the experience has a price role AND the hit has a value. */
  price: string | undefined;
  /** Numeric rating 0–5, only present if the experience has a rating role AND the hit has a value. */
  rating: number | undefined;
  /** Short badge text (e.g., "CLEARANCE", "NEW"), only present if configured + populated. */
  badge: string | undefined;
  /** Plain title (no highlight markup), e.g. for citation tooltips. */
  titleText: string;
}

/** Fallback heuristics used when the experience doesn't ship a displayConfig. */
const FALLBACK_FIELDS: Record<DisplayFieldRole, string[]> = {
  title: ['title', 'name', 'heading', 'label'],
  subtitle: ['subtitle', 'subheading'],
  description: ['description', 'summary', 'body', 'content'],
  image: ['image', 'thumbnail', 'imageUrl', 'photo', 'picture'],
  price: ['price'],
  rating: ['rating'],
  badge: ['badge'],
  secondary: [],
  link: ['url', 'link', 'href'],
};

export function renderResultFields(
  hit: SearchResultHit,
  displayConfig: DisplayConfig | null,
): RenderedResult {
  const source = hit.source ?? {};
  const highlights = hit.highlights ?? {};

  const titleField = resolveField(displayConfig, 'title');
  const descField = resolveField(displayConfig, 'description');
  const imageField = resolveField(displayConfig, 'image');
  const linkField = resolveField(displayConfig, 'link');
  // Price / rating / badge are admin-configured only. No heuristic fallback
  // — we don't want to "discover" a numeric field and mis-render it as a
  // price on a docs site.
  const priceField = resolveField(displayConfig, 'price');
  const ratingField = resolveField(displayConfig, 'rating');
  const badgeField = resolveField(displayConfig, 'badge');

  const titleName = titleField ?? pickFirstPresent(source, FALLBACK_FIELDS.title);
  const descName = descField ?? pickFirstPresent(source, FALLBACK_FIELDS.description);
  const imageName = imageField ?? pickFirstPresent(source, FALLBACK_FIELDS.image);
  const linkName = linkField ?? pickFirstPresent(source, FALLBACK_FIELDS.link);

  const rawTitle = titleName ? stringify(getFieldValue(source, titleName)) : undefined;
  const titleText = rawTitle && rawTitle.length > 0 ? rawTitle : hit.id;
  const titleHtml = titleName
    ? (pickHighlight(highlights, titleName) ?? escapeHtml(titleText))
    : escapeHtml(titleText);

  const rawDesc = descName ? stringify(getFieldValue(source, descName)) : undefined;
  const snippetHtml =
    descName && pickHighlight(highlights, descName)
      ? pickHighlight(highlights, descName)!
      : rawDesc
        ? escapeHtml(truncate(rawDesc, 180))
        : null;

  const image = imageName ? stringify(getFieldValue(source, imageName)) : undefined;
  const url = linkName ? stringify(getFieldValue(source, linkName)) : undefined;

  const priceRaw = priceField ? getFieldValue(source, priceField) : undefined;
  const price = formatPrice(priceRaw);

  const ratingRaw = ratingField ? getFieldValue(source, ratingField) : undefined;
  const rating = typeof ratingRaw === 'number' ? ratingRaw : ratingRaw != null ? Number(ratingRaw) : undefined;
  const ratingClean = Number.isFinite(rating) ? (rating as number) : undefined;

  const badge = badgeField ? stringify(getFieldValue(source, badgeField)) : undefined;

  return {
    titleHtml,
    snippetHtml,
    image,
    url,
    price,
    rating: ratingClean,
    badge,
    titleText,
  };
}

function formatPrice(value: unknown): string | undefined {
  if (value == null || value === '') return undefined;
  if (typeof value === 'number') {
    try {
      return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
    } catch {
      return `$${value.toFixed(2)}`;
    }
  }
  if (typeof value === 'string') {
    // Admin may have pre-formatted the field. Trust it if it contains a currency hint.
    if (/[$€£¥]/.test(value)) return value;
    const num = parseFloat(value);
    if (Number.isFinite(num)) return formatPrice(num);
    return value;
  }
  return undefined;
}

/** Return the first (by `order`) fieldName for a role, if the experience defines one. */
function resolveField(displayConfig: DisplayConfig | null, role: DisplayFieldRole): string | undefined {
  if (!displayConfig?.displayFields) return undefined;
  const match = [...displayConfig.displayFields]
    .filter((f: DisplayField) => f.role === role)
    .sort((a, b) => a.order - b.order)[0];
  return match?.fieldName;
}

/** Supports dot-paths like `product.name` — matches the backend's getFieldValue behaviour. */
function getFieldValue(source: Record<string, unknown>, fieldName: string): unknown {
  const parts = fieldName.split('.');
  let v: unknown = source;
  for (const part of parts) {
    if (v && typeof v === 'object') {
      v = (v as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return v;
}

function stringify(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}

function pickFirstPresent(source: Record<string, unknown>, candidates: string[]): string | undefined {
  for (const c of candidates) {
    const v = getFieldValue(source, c);
    if (typeof v === 'string' && v.length > 0) return c;
    if (typeof v === 'number' || typeof v === 'boolean') return c;
  }
  return undefined;
}

function pickHighlight(highlights: Record<string, string[] | undefined>, fieldName: string): string | undefined {
  const direct = highlights[fieldName];
  if (Array.isArray(direct) && direct.length > 0 && typeof direct[0] === 'string') return direct[0];
  // Elasticsearch sometimes prefixes highlight keys with sub-field analyzers.
  for (const key of Object.keys(highlights)) {
    if (key === fieldName || key.startsWith(`${fieldName}.`)) {
      const arr = highlights[key];
      if (Array.isArray(arr) && arr.length > 0 && typeof arr[0] === 'string') return arr[0];
    }
  }
  return undefined;
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n).trimEnd() + '…';
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Sanitize highlighted HTML — keep only <mark> plus whatever DOMPurify allows by default. */
function sanitizeHighlighted(html: string): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ['mark', 'b', 'strong', 'em', 'i'],
    ALLOWED_ATTR: [],
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Icons + kbd hint chip
// ─────────────────────────────────────────────────────────────────────────────

function Kbd({ label }: { label: string }) {
  return <kbd class="ik-kbd">{label}</kbd>;
}

/**
 * Category chips — a single row of pills derived from the first `terms`
 * facet in the response. One-click narrowing; click the same pill again to
 * clear. We stop at the first terms facet deliberately: richer faceted
 * browsing (multi-select, ranges, sort) belongs on the future full-page
 * search product.
 */
function CategoryChips({
  facets,
  activeChip,
  onToggle,
}: {
  facets: Facet[];
  activeChip: { field: string; value: string } | null;
  onToggle: (field: string, value: string, byMouse: boolean) => void;
}) {
  // Only render when we have a terms facet with at least 2 buckets — a
  // single-bucket facet offers no filtering value and just adds chrome.
  const primary = facets.find((f) => f.type === 'terms' && (f.buckets?.length ?? 0) >= 2);
  if (!primary) return null;

  // Cap to the 6 most populous buckets to keep the row compact.
  const visible = primary.buckets.slice(0, 6);
  const label = primary.label ?? humanize(primary.field);

  return (
    <div class="ik-chips-row" aria-label={`Filter by ${label}`}>
      <span class="ik-chips-label">{label}:</span>
      {visible.map((b) => {
        const isActive = activeChip?.field === primary.field && activeChip.value === b.key;
        return (
          <button
            key={b.key}
            type="button"
            class={`ik-chip ik-chip--facet${isActive ? ' ik-chip--active' : ''}`}
            onClick={(e) => onToggle(primary.field, b.key, isMouseClick(e as MouseEvent & { pointerType?: string }))}
            aria-pressed={isActive}
          >
            <span>{b.key}</span>
            <span class="ik-chip-count">{b.count}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Turn `contentType` → `Content type`. Fallback when the backend didn't ship a label. */
function humanize(field: string): string {
  const spaced = field.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

interface SummarySource {
  title: string;
  url?: string;
}

/**
 * A cited page: its title as a link, no number. A page already cited in the same paragraph
 * (`seen`) is not repeated.
 */
function Citation({ n, sources, seen }: { n: number; sources: SummarySource[]; seen: Set<number> }) {
  const src = sources[n - 1];
  if (!src || seen.has(n)) return null; // not a result it was given, or already shown here
  seen.add(n);
  return src.url ? (
    <a class="ik-cite-link" href={src.url} target="_blank" rel="noopener noreferrer" title={src.title}>
      {src.title}
    </a>
  ) : (
    <span class="ik-cite-link" title={src.title}>{src.title}</span>
  );
}

function Runs({ runs, sources, seen, labelLink }: { runs: InlineRun[]; sources: SummarySource[]; seen: Set<number>; labelLink?: number | null }) {
  // A list item's lead bold label links to the page it cites, like its citation link
  const labelUrl = labelLink ? sources[labelLink - 1]?.url : undefined;
  const labelIndex = labelUrl ? runs.findIndex((r) => r.kind === 'bold') : -1;
  return (
    <>
      {runs.map((r, i) =>
        r.kind === 'cite' ? (
          <Citation key={i} n={r.n} sources={sources} seen={seen} />
        ) : r.kind === 'bold' && i === labelIndex ? (
          <a key={i} class="ik-summary-label" href={labelUrl} target="_blank" rel="noopener noreferrer">
            <strong>{r.text}</strong>
          </a>
        ) : r.kind === 'bold' ? (
          <strong key={i}>{r.text}</strong>
        ) : (
          <span key={i}>{r.text}</span>
        ),
      )}
    </>
  );
}

function AiSummary({ text, streaming, sources }: { text: string; streaming: boolean; sources: SummarySource[] }) {
  const isEmpty = !text && streaming;
  const blocks = isEmpty ? [] : parseSummary(text);
  const cited = citedNumbers(blocks).filter((n) => sources[n - 1]);

  return (
    <div class="ik-summary">
      <div class="ik-summary-header">
        <SparkleIcon />
        <span>AI summary</span>
      </div>
      <div class={`ik-summary-body${isEmpty ? ' ik-summary-body--loading' : ''}`}>
        {isEmpty
          ? 'Summarizing results…'
          : blocks.map((b, i) => {
              // One set per paragraph or list: a page is linked once in it
              const seen = new Set<number>();
              return b.kind === 'paragraph' ? (
                <p key={i}>
                  <Runs runs={b.runs} sources={sources} seen={seen} labelLink={labelCitation(b.runs)} />
                </p>
              ) : (
                <ul key={i}>
                  {b.items.map((item, j) => (
                    <li key={j}>
                      <Runs runs={item} sources={sources} seen={seen} labelLink={labelCitation(item)} />
                    </li>
                  ))}
                </ul>
              );
            })}
        {streaming && !isEmpty && <span class="ik-summary-caret" aria-hidden="true" />}
      </div>
      {!streaming && cited.length > 0 && (
        <div class="ik-summary-sources" aria-label="Sources">
          <span class="ik-summary-sources-label">Sources</span>
          {cited.map((n) => {
            const src = sources[n - 1];
            return src.url ? (
              <a key={n} class="ik-summary-source" href={src.url} target="_blank" rel="noopener noreferrer" title={src.title}>
                <span class="ik-summary-source-title">{src.title}</span>
              </a>
            ) : (
              <span key={n} class="ik-summary-source" title={src.title}>
                <span class="ik-summary-source-title">{src.title}</span>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function SparkleIcon() {
  return (
    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" aria-hidden="true">
      <path
        d="M12 3l2 5 5 2-5 2-2 5-2-5-5-2 5-2 2-5z"
        fill="currentColor"
      />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true">
      <circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="1.8" />
      <path d="M20 20l-3.5-3.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true">
      <path d="M6 6l12 12M6 18L18 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
    </svg>
  );
}

function ExternalIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" class="ik-result-arrow" aria-hidden="true">
      <path
        d="M7 17L17 7M17 7H9M17 7v8"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}
