import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { bucketAt, SeriesTooltip } from './TimeSeriesChart';
import { formatBucket } from './time-buckets';

const t = Date.UTC(2026, 9, 13, 12);
const series = [
  { key: 'searches', label: 'Searches', color: 'var(--viz-1)' },
  { key: 'clicks', label: 'Clicks', color: 'var(--viz-2)' },
];
const payload = [{ payload: { t, searches: 42, clicks: 7 } }];

function render(props: Record<string, unknown>) {
  return renderToStaticMarkup(
    createElement(SeriesTooltip, {
      series,
      hidden: new Set<string>(),
      granularity: 'day',
      formatValue: (v: number) => `${v} units`,
      ...props,
    } as never),
  );
}

describe('SeriesTooltip', () => {
  it('shows the bucket label and each series value', () => {
    const html = render({ active: true, payload, label: t });
    expect(html).toContain(formatBucket(t, 'day'));
    expect(html).toContain('42 units');
    expect(html).toContain('Searches');
    expect(html).toContain('7 units');
    expect(html).toContain('Clicks');
  });

  it('shows the bucket label when Recharts passes it as a string', () => {
    const html = render({ active: true, payload, label: String(t) as never });
    expect(html).toContain(formatBucket(t, 'day'));
    expect(html).toContain('42 units');
  });

  it('leaves out hidden series', () => {
    const html = render({ active: true, payload, label: t, hidden: new Set(['clicks']) });
    expect(html).toContain('Searches');
    expect(html).not.toContain('Clicks');
  });

  it('renders nothing when inactive or without a label', () => {
    expect(render({ active: false, payload, label: t })).toBe('');
    expect(render({ active: true, payload, label: undefined })).toBe('');
  });
});

describe('bucketAt (click and drag to pick buckets)', () => {
  it('reads the bucket under the pointer from a numeric label', () => {
    expect(bucketAt({ activeLabel: 1765411200000 })).toBe(1765411200000);
  });

  it('reads a label Recharts 3 passes as a string', () => {
    expect(bucketAt({ activeLabel: '1765411200000' })).toBe(1765411200000);
  });

  it('ignores a pointer outside the data or a label that is not a time', () => {
    expect(bucketAt(null)).toBeNull();
    expect(bucketAt({})).toBeNull();
    expect(bucketAt({ activeLabel: '' })).toBeNull();
    expect(bucketAt({ activeLabel: 'Monday' })).toBeNull();
    expect(bucketAt({ activeLabel: Number.NaN })).toBeNull();
  });
});
