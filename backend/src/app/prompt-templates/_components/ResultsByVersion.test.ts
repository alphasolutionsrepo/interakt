// src/app/prompt-templates/_components/ResultsByVersion.test.ts

/** The "Results by version" card: how the numbers are put in words, the live version marked, the empty state and the note */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hook = vi.hoisted(() => ({
  state: { results: undefined, isLoading: false, isError: false } as { results: unknown; isLoading: boolean; isError: boolean },
  calls: [] as Array<[string, number, boolean]>,
}));
vi.mock('../_lib/hooks/usePromptTemplates', () => ({
  usePromptResults: (id: string, days: number, includeTests: boolean) => {
    hook.calls.push([id, days, includeTests]);
    return hook.state;
  },
}));

import { RESULT_PERIOD_DAYS } from '@/features/prompt-templates/prompt-template.results.constants';

import { resultsUrl, type PromptResults, type VersionResults } from '../_lib/api-client';
import { ANALYTICS_UNAVAILABLE_MESSAGE, emptyMessage, resultRows } from '../_lib/results-display';

import { ResultsByVersion, ResultsTable } from './ResultsByVersion';

const version = (over: Partial<VersionResults>): VersionResults => ({
  templateId: 'tpl', version: 1, isLive: false, usedAs: 'live', calls: 0,
  medianTimeToFirstWordsMs: null, p90TimeToFirstWordsMs: null, medianDurationMs: null,
  avgInputTokens: null, avgOutputTokens: null, failureRate: null, timedOutRate: null, noAnswerRate: null, ...over,
});
const results = (versions: VersionResults[], days = 30): PromptResults => ({ step: 'search_summary', days, includesTests: false, analyticsAvailable: true, versions });
const html = (r: PromptResults) => renderToStaticMarkup(createElement(ResultsTable, { results: r }));

const summaryVersions = [
  version({ templateId: 'b', version: 3, isLive: true, calls: 1234, medianTimeToFirstWordsMs: 850, p90TimeToFirstWordsMs: 2400, medianDurationMs: 4200, avgInputTokens: 1520.4, avgOutputTokens: 88.6, failureRate: 0.0125, noAnswerRate: 0.2 }),
  version({ templateId: 'a', version: 2, calls: 10, medianTimeToFirstWordsMs: 1200, medianDurationMs: 900, failureRate: 0, noAnswerRate: 0.5 }),
];

describe('results rows', () => {
  it('puts times, tokens and rates in plain units', () => {
    const { rows, columns } = resultRows(results(summaryVersions));
    expect(columns).toEqual({ showNoAnswer: true, showTimeToFirstWords: true, showTimedOut: false, showReusedNote: true });
    expect(rows[0]).toMatchObject({
      version: 'v3', isLive: true, calls: '1,234',
      timeToFirstWords: '850 ms', slowFirstWords: 'slowest 1 in 10: 2.4 s', totalTime: '4.2 s',
      tokens: '1,520 / 89', failed: '1.3%', noAnswer: '20%',
    });
    expect(rows[1]).toMatchObject({ version: 'v2', isLive: false, timeToFirstWords: '1.2 s', slowFirstWords: '', failed: '0%', noAnswer: '50%' });
  });

  it('shows a dash where nothing was measured and names the shipped text', () => {
    const { rows } = resultRows(results([version({ templateId: null, version: null, calls: 3 })]));
    expect(rows[0]).toMatchObject({ version: 'Built-in text', timeToFirstWords: '–', totalTime: '–', tokens: '– / –', failed: '–', timedOut: '–', noAnswer: '–' });
  });

  it('leaves out the columns that do not apply to this prompt', () => {
    const { columns } = resultRows({ ...results([version({ calls: 2, medianDurationMs: 800 })]), step: 'query_interpretation' });
    expect(columns).toEqual({ showNoAnswer: false, showTimeToFirstWords: false, showTimedOut: false, showReusedNote: false });
  });

  it('adds "Ran out of time" once a version has calls stopped by the time limit, apart from failures', () => {
    const { rows, columns } = resultRows(results([
      version({ isLive: true, version: 2, calls: 10, failureRate: 0.1, timedOutRate: 0.3 }),
      version({ version: 1, calls: 4, failureRate: 0, timedOutRate: 0 }),
    ]));
    expect(columns.showTimedOut).toBe(true);
    expect(rows.map((r) => [r.failed, r.timedOut])).toEqual([['10%', '30%'], ['0%', '0%']]);
  });
});

describe('results table', () => {
  it('marks the live version and says what is counted', () => {
    const out = html(results(summaryVersions));
    expect(out).toContain('Live');
    expect(out.indexOf('v3')).toBeLessThan(out.indexOf('v2'));
    expect(out).toContain('Time to first words');
    expect(out).toContain('Could not answer');
    expect(out).toContain('Admin test chats and the playground are left out');
  });

  it('shows "Ran out of time" and says what it counts only when a version ran out of time', () => {
    const timed = html(results([version({ isLive: true, version: 2, calls: 10, failureRate: 0, timedOutRate: 0.3 })]));
    expect(timed).toContain('Ran out of time');
    expect(timed).toContain('not counted as failed');
    // Either time limit: query understanding's own, or the whole chat turn's
    expect(timed).toContain('query understanding&#x27;s own or the whole chat turn&#x27;s');
    expect(timed).toContain('30%');
    const none = html(results(summaryVersions));
    expect(none).not.toContain('Ran out of time');
    // Tokens in one column, the slow end of the first words under the middle value
    expect(none).toContain('Tokens read / written');
    expect(none).toContain('1,520 / 89');
    expect(none).toContain('slowest 1 in 10: 2.4 s');
  });

  it('says, for the AI summary only, that summaries shown again or shared make no model call and are not counted', () => {
    const note = 'a summary shown again for the same search, or shared with an identical request, makes no model call and is not counted';
    expect(html(results(summaryVersions))).toContain(note);
    expect(html({ ...results(summaryVersions), step: 'search_summary_request' })).toContain(note);
    expect(html({ ...results(summaryVersions), step: 'query_rewrite' })).not.toContain(note);
    expect(html({ ...results(summaryVersions), step: 'agentic_loop' })).not.toContain(note);
  });

  it('says so in plain words when no version has any answers', () => {
    const out = html(results([version({ isLive: true, version: 3 })], 30));
    expect(out).toContain('No answers recorded for this prompt yet in the last 30 days.');
    expect(out).not.toContain('<table');
    expect(emptyMessage(7)).toBe('No answers recorded for this prompt yet in the last 7 days.');
  });
});

describe('results without an analytics database', () => {
  it('explains that results need it and where it is set, instead of saying no answers were recorded', () => {
    const out = html({ ...results([]), analyticsAvailable: false });
    expect(out).toContain('need the analytics database');
    expect(out).toContain('ANALYTICS_POSTGRES_URL');
    expect(out).not.toContain('No answers recorded');
    expect(out).not.toContain('<table');
    expect(ANALYTICS_UNAVAILABLE_MESSAGE).toContain('does not have set up');
  });
});

describe('prompts set on an experience', () => {
  it('get their own row, marked in plain words', () => {
    const rows = resultRows(results([
      version({ templateId: 'a', version: 2, isLive: true, calls: 5 }),
      version({ templateId: 'a', version: 2, usedAs: 'experience prompt', calls: 3 }),
    ])).rows;
    expect(rows.map((r) => r.key)).toEqual(['a:2:live', 'a:2:experience prompt']);
    expect(rows[0].usedAsNote).toBe('');
    expect(rows[1].usedAsNote).toBe('set on an experience');
    expect(html(results([version({ usedAs: 'experience prompt', calls: 3 })]))).toContain('set on an experience');
  });
});

describe('results card', () => {
  const card = (days = 30) => renderToStaticMarkup(createElement(ResultsByVersion, { templateId: 'tpl-1', days, onDaysChange: () => {} }));
  beforeEach(() => {
    hook.state = { results: undefined, isLoading: false, isError: false };
    hook.calls = [];
  });

  it('says it is loading, and shows no table yet', () => {
    hook.state = { results: undefined, isLoading: true, isError: false };
    const out = card();
    expect(out).toContain('Loading results...');
    expect(out).not.toContain('<table');
  });

  it('says in plain words when the results could not be loaded', () => {
    hook.state = { results: undefined, isLoading: false, isError: true };
    const out = card();
    expect(out).toContain('The results could not be loaded. Try again in a moment.');
    expect(out).not.toContain('Loading results');
  });

  it('shows the table once the results are in, with the period and the admin-tests switch beside it', () => {
    hook.state = { results: results(summaryVersions, 7), isLoading: false, isError: false };
    const out = card(7);
    expect(out).toContain('Results by version');
    expect(out).toContain('aria-label="Period"');
    // The period chosen on the page is the period asked for, and the choices are the three the API accepts
    expect(hook.calls).toEqual([['tpl-1', 7, false]]);
    expect([...RESULT_PERIOD_DAYS]).toEqual([7, 30, 90]);
    expect(out).toContain('Include admin tests');
    expect(out).toContain('<table');
  });

  it('asks for visitor answers only until the switch is turned on (off by default)', () => {
    card();
    expect(hook.calls).toEqual([['tpl-1', 30, false]]);
    expect(renderToStaticMarkup(createElement(ResultsByVersion, { templateId: 'tpl-1', days: 30, onDaysChange: () => {} }))).toContain('aria-checked="false"');
  });

  it('turns the note to match: admin tests left out, or added', () => {
    expect(html(results(summaryVersions))).toContain('Admin test chats and the playground are left out; switch on &quot;Include admin tests&quot;');
    expect(html({ ...results(summaryVersions), includesTests: true })).toContain('plus admin test chats and the playground');
  });
});

describe('results address', () => {
  it('sends includeTests only when switched on', () => {
    expect(resultsUrl('abc', 30)).toBe('/api/prompt-templates/abc/results?days=30');
    expect(resultsUrl('abc', 7, false)).toBe('/api/prompt-templates/abc/results?days=7');
    expect(resultsUrl('abc', 90, true)).toBe('/api/prompt-templates/abc/results?days=90&includeTests=true');
  });
});
