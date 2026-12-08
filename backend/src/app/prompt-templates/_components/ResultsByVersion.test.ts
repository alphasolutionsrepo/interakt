// src/app/prompt-templates/_components/ResultsByVersion.test.ts

/** The "Results by version" card: how the numbers are put in words, the live version marked, the empty state and the note */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { PromptResults, VersionResults } from '../_lib/api-client';
import { emptyMessage, resultRows } from '../_lib/results-display';

import { ResultsTable } from './ResultsByVersion';

const version = (over: Partial<VersionResults>): VersionResults => ({
  templateId: 'tpl', version: 1, isLive: false, calls: 0,
  medianTimeToFirstWordsMs: null, p90TimeToFirstWordsMs: null, medianDurationMs: null,
  avgInputTokens: null, avgOutputTokens: null, failureRate: null, noAnswerRate: null, ...over,
});
const results = (versions: VersionResults[], days = 30): PromptResults => ({ step: 'search_summary', days, includesTests: false, versions });
const html = (r: PromptResults) => renderToStaticMarkup(createElement(ResultsTable, { results: r }));

const summaryVersions = [
  version({ templateId: 'b', version: 3, isLive: true, calls: 1234, medianTimeToFirstWordsMs: 850, p90TimeToFirstWordsMs: 2400, medianDurationMs: 4200, avgInputTokens: 1520.4, avgOutputTokens: 88.6, failureRate: 0.0125, noAnswerRate: 0.2 }),
  version({ templateId: 'a', version: 2, calls: 10, medianTimeToFirstWordsMs: 1200, medianDurationMs: 900, failureRate: 0, noAnswerRate: 0.5 }),
];

describe('results rows', () => {
  it('puts times, tokens and rates in plain units', () => {
    const { rows, columns } = resultRows(results(summaryVersions));
    expect(columns).toEqual({ showNoAnswer: true, showTimeToFirstWords: true });
    expect(rows[0]).toMatchObject({
      version: 'v3', isLive: true, calls: '1,234',
      timeToFirstWords: '850 ms (slowest 1 in 10: 2.4 s)', totalTime: '4.2 s',
      inputTokens: '1,520', outputTokens: '89', failed: '1.3%', noAnswer: '20%',
    });
    expect(rows[1]).toMatchObject({ version: 'v2', isLive: false, timeToFirstWords: '1.2 s', failed: '0%', noAnswer: '50%' });
  });

  it('shows a dash where nothing was measured and names the shipped text', () => {
    const { rows } = resultRows(results([version({ templateId: null, version: null, calls: 3 })]));
    expect(rows[0]).toMatchObject({ version: 'Built-in text', timeToFirstWords: '–', totalTime: '–', failed: '–', noAnswer: '–' });
  });

  it('leaves out the columns that do not apply to this prompt', () => {
    const { columns } = resultRows(results([version({ calls: 2, medianDurationMs: 800 })]));
    expect(columns).toEqual({ showNoAnswer: false, showTimeToFirstWords: false });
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

  it('says so in plain words when no version has any answers', () => {
    const out = html(results([version({ isLive: true, version: 3 })], 30));
    expect(out).toContain('No answers recorded for this prompt yet in the last 30 days.');
    expect(out).not.toContain('<table');
    expect(emptyMessage(7)).toBe('No answers recorded for this prompt yet in the last 7 days.');
  });
});
