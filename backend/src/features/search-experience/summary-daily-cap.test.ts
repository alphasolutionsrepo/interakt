// src/features/search-experience/summary-daily-cap.test.ts

/**
 * Every path that makes an AI summary checks the daily cap first: a new caller of the summary
 * stream that skips it fails here.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

import { dailyCapMessage } from './summary-daily-cap';

const SRC = join(__dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$|\.test-support\.ts$/.test(name) ? [path] : [];
  });
}

describe('the daily cap on AI summaries', () => {
  it('is checked by every file that starts a summary stream', () => {
    const callers = sourceFiles(SRC)
      .filter((file) => /\b(?:createSummaryStream|prepareSummary)\(/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(SRC, file))
      .filter((file) => file !== join('features', 'chat', 'summary-stream.ts'));
    expect(callers.sort()).toEqual([
      join('app', 'api', 'v1', 'search', '[slug]', 'summarize', 'route.ts'),
      join('features', 'chat', 'chat.api.handlers.ts'),
      join('features', 'mcp-oauth', 'experience-tools.ts'),
    ]);
    for (const file of callers) {
      const text = readFileSync(join(SRC, file), 'utf8');
      // That it runs before the model is called is shown by each path's own tests
      expect(text, file).toContain('await refuseOverDailyCap(');
    }
  });

  it('says one summary, or many', () => {
    expect(dailyCapMessage(1)).toContain('made its 1 AI summary for today');
    expect(dailyCapMessage(5000)).toContain('made its 5,000 AI summaries for today');
  });
});
