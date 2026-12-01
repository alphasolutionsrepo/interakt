// src/app/analytics/traces/_components/SearchRequestDetail.summary-outcome.test.ts

/** An AI summary's trace says when the results did not answer the search. */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { SpanDetail, SpanListItem } from '../_lib/api-client';

import { SearchRequestBody } from './SearchRequestDetail';

import { ATTR } from '@/features/telemetry/attribute-keys';

const START = '2026-11-30T02:00:00.000Z';

const summarySpan = (attributes: Record<string, unknown>): SpanDetail =>
  ({
    id: 'root', traceId: 't', spanId: 'root', parentSpanId: null, operationName: 'search_experience.summary',
    serviceName: 'interakt', spanKind: 'internal', startTime: START, endTime: START, durationMs: 100,
    statusCode: 'OK', statusMessage: null, experienceId: 'exp', experienceType: 'search',
    attributes, events: [], createdAt: START,
  }) as SpanDetail;

const render = (attributes: Record<string, unknown>) => {
  const root = summarySpan(attributes);
  return renderToStaticMarkup(createElement(SearchRequestBody, { rootSpan: root as SpanListItem, spans: [root] }));
};

describe('summary trace outcome', () => {
  it('shows a "No answer" badge when the results did not answer', () => {
    expect(render({ [ATTR.SUMMARY_OUTCOME]: 'no_answer' })).toContain('No answer from these results');
  });

  it('shows no badge for an answered summary', () => {
    expect(render({ [ATTR.SUMMARY_OUTCOME]: 'answered' })).not.toContain('No answer from these results');
  });
});
