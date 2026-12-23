// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SpanDetail, SpanListItem } from '../_lib/api-client';

import { TurnTimeline } from './TurnTimeline';


(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let spansForTest: SpanDetail[] = [];

vi.mock('../_lib/hooks/useTraces', () => ({
  useTraceSpans: () => ({ data: spansForTest, isLoading: false }),
}));

let root: Root | undefined;
let container: HTMLElement | undefined;

function mount(node: ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(node));
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = container = undefined;
  spansForTest = [];
});

const T0 = Date.parse('2026-12-21T10:00:00.000Z');

function span(operationName: string, index: number, attributes: Record<string, unknown> = {}): SpanDetail {
  const start = T0 + index * 1000;
  return {
    id: `id-${index}`,
    traceId: 'trace-1',
    spanId: `span-${index}`,
    parentSpanId: index === 0 ? null : 'span-0',
    operationName,
    serviceName: 'interakt',
    spanKind: 'internal',
    startTime: new Date(start).toISOString(),
    endTime: new Date(start + 500).toISOString(),
    durationMs: 500,
    statusCode: 'OK',
    statusMessage: null,
    experienceId: 'exp-1',
    experienceType: 'chat',
    pipelineType: 'v2',
    requestId: 'req-1',
    sessionId: 'sess-1',
    userMessage: index === 0 ? 'Compare two pairs of jeans' : null,
    experienceSlug: 'fashion-product-assistant',
    cancelled: false,
    resultsReturned: null,
    modelKeys: null,
    totalTokens: null,
    attributes,
    events: [],
    createdAt: new Date(start).toISOString(),
  };
}

/** A turn like the one in the bug report: a guardrail, then four full Plan → Execute → Synthesize → Persist cycles */
function longV2Turn(): SpanDetail[] {
  const spans: SpanDetail[] = [
    span('pipeline.v2.turn', 0),
    span('pipeline.v2.input_guardrail', 1, { 'alpha.v2.guardrail.classification': 'domain' }),
  ];
  const cycle = [
    'pipeline.v2.context_assembly',
    'pipeline.v2.turn_planner',
    'pipeline.v2.execution_loop',
    'pipeline.v2.response_synthesis',
    'pipeline.v2.persistence',
  ];
  let i = 2;
  for (let c = 0; c < 4; c++) {
    for (const op of cycle) spans.push(span(op, i++));
  }
  return spans;
}

function getStrip(el: HTMLElement) {
  const heading = Array.from(el.querySelectorAll('p')).find((p) => p.textContent === 'Pipeline');
  expect(heading, 'pipeline heading').toBeTruthy();
  const strip = heading!.nextElementSibling as HTMLElement;
  expect(strip.tagName).toBe('DIV');
  return strip;
}

describe('TurnTimeline pipeline overview strip', () => {
  it('renders one chip per phase and lets the strip scroll instead of squeezing chips', () => {
    spansForTest = longV2Turn();
    const rootSpan = spansForTest[0] as SpanListItem;
    const el = mount(<TurnTimeline rootSpan={rootSpan} onClose={() => {}} />);

    const strip = getStrip(el);
    // The row scrolls horizontally and leaves room for the scrollbar under the chips
    expect(strip.classList.contains('overflow-x-auto')).toBe(true);
    expect(strip.classList.contains('pb-1')).toBe(true);

    // 1 guardrail + 4 × 5 phases = 21 steps
    const wrappers = Array.from(strip.children) as HTMLElement[];
    expect(wrappers).toHaveLength(21);

    for (const wrapper of wrappers) {
      // Each step keeps its natural width so the row overflows and scrolls
      expect(wrapper.classList.contains('shrink-0')).toBe(true);
      expect(wrapper.classList.contains('min-w-0')).toBe(false);
      expect(wrapper.querySelector('button')).toBeTruthy();
    }

    // Connector line before every chip except the first
    expect(wrappers[0].querySelectorAll('div.h-px')).toHaveLength(0);
    expect(wrappers[1].querySelectorAll('div.h-px')).toHaveLength(1);

    // Labels and order badges are intact
    const labels = wrappers.map((w) => w.querySelector('button span.text-xs')?.textContent);
    expect(labels[0]).toBe('Input guardrail');
    expect(labels.slice(1, 6)).toEqual(['Context loaded', 'Plan', 'Execute', 'Synthesize', 'Persist']);
    expect(wrappers[20].querySelector('button span.text-\\[9px\\]')?.textContent).toBe('21');
  });

  it('selects a chip on click and shows its phase detail', () => {
    spansForTest = longV2Turn();
    const rootSpan = spansForTest[0] as SpanListItem;
    const el = mount(<TurnTimeline rootSpan={rootSpan} onClose={() => {}} />);

    const strip = getStrip(el);
    const buttons = Array.from(strip.querySelectorAll('button'));
    expect(buttons[0].classList.contains('ring-1')).toBe(true);

    act(() => buttons[20].click());

    expect(buttons[0].classList.contains('ring-1')).toBe(false);
    expect(buttons[20].classList.contains('ring-1')).toBe(true);
    // The detail pane below the strip now shows the last Persist phase
    const detail = strip.parentElement!.nextElementSibling as HTMLElement;
    expect(detail.textContent).toContain('Persist');
  });

  it('shows the empty state when a turn has no steps', () => {
    spansForTest = [span('pipeline.v2.turn', 0)];
    const el = mount(<TurnTimeline rootSpan={spansForTest[0]} onClose={() => {}} />);
    expect(el.textContent).toContain('No detailed steps recorded for this turn.');
  });
});
