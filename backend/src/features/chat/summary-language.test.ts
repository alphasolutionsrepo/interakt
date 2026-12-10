// src/features/chat/summary-language.test.ts

/**
 * Which language an AI summary is written in, and that the prompt the model gets says so.
 * Runs the real summary stream and reads the messages it sends to the model.
 */

import { describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => ({ messages: [] as Array<{ role: string; content: string }> }));
vi.mock('@/features/prompt-templates/prompt-template.resolver', async () => (await import('@/shared/test/prompt-template-resolver-stub')).promptTemplateResolver);
vi.mock('@/features/ai-service/ai-service.service', () => ({
  async *streamChat(messages: Array<{ role: string; content: string }>) {
    sent.messages = messages;
    yield { content: 'ok' };
  },
}));
vi.mock('@/features/telemetry', () => ({
  ATTR: {},
  flushTelemetry: vi.fn(),
  shouldLogContent: () => false,
  withSpan: (_opts: unknown, fn: (s: unknown) => Promise<unknown>) => fn({ setAttribute: () => {} }),
}));

import { ES_LANGUAGES } from '@/features/search/providers/elasticsearch/elasticsearch.constants';
import { resolveSummaryLanguage, summaryLanguageLine } from './summary-language';
import { createSummaryStream } from './summary-stream';

const index = (id: string, language: string) => ({ searchIndex: { id, language } });
const result = (indexId: string) => ({ id: `r-${indexId}`, index: { id: indexId, name: 'whatever the caller says' }, fields: { title: 'Stekepande' } });

async function userPromptFor(opts: { language?: string; results: string[]; indexes: Array<ReturnType<typeof index>>; maxResultsForContext?: number }) {
  const experience = {
    id: 'e1',
    slug: 'shop',
    indexes: opts.indexes,
    aiConfig: { providerId: null, modelId: null, summary: { enabled: true, maxTokens: 100, maxResultsForContext: opts.maxResultsForContext } },
  } as never;
  const request = { query: 'sitecore xm cloud', results: opts.results.map(result), language: opts.language } as never;
  const reader = (await createSummaryStream(experience, request)).getReader();
  while (!(await reader.read()).done) { /* drain */ }
  return sent.messages.find((m) => m.role === 'user')!.content;
}

const FALLBACK = 'Write the summary in the same language as the search results.';

describe('the language line in the summary prompt', () => {
  it('uses the caller language, named in English', async () => {
    expect(await userPromptFor({ language: 'da', results: ['i1'], indexes: [index('i1', 'standard')] })).toContain('Write the summary in Danish.');
    expect(await userPromptFor({ language: 'nb', results: ['i1'], indexes: [index('i1', 'standard')] })).toContain('Write the summary in Norwegian Bokmål.');
  });

  it('uses the index language when the caller gives none', async () => {
    expect(await userPromptFor({ results: ['i1', 'i2'], indexes: [index('i1', 'danish'), index('i2', 'danish')] })).toContain('Write the summary in Danish.');
  });

  it('puts the line with the request, and the NO_ANSWER rule after it so a model writing in another language still replies NO_ANSWER untranslated', async () => {
    const prompt = await userPromptFor({ results: ['i1'], indexes: [index('i1', 'danish')] });
    expect(prompt).toMatch(/citing them by number\. Write the summary in Danish\. If none of the results address the query at all, reply only NO_ANSWER, exactly as written and untranslated, instead of a summary; similar or related items do address it\.$/);
  });

  it('lets the caller language win over the index language', async () => {
    const prompt = await userPromptFor({ language: 'de', results: ['i1'], indexes: [index('i1', 'danish')] });
    expect(prompt).toContain('Write the summary in German.');
    expect(prompt).not.toContain('Danish');
  });

  it('falls back to the results language for mixed-language indexes, standard, and cjk', async () => {
    expect(await userPromptFor({ results: ['i1', 'i2'], indexes: [index('i1', 'danish'), index('i2', 'norwegian')] })).toContain(FALLBACK);
    expect(await userPromptFor({ results: ['i1'], indexes: [index('i1', 'standard')] })).toContain(FALLBACK);
    expect(await userPromptFor({ results: ['i1'], indexes: [index('i1', 'cjk')] })).toContain(FALLBACK);
  });

  it('falls back to the results language for an index left at the default english', async () => {
    const prompt = await userPromptFor({ results: ['i1'], indexes: [index('i1', 'english')] });
    expect(prompt).toContain(FALLBACK);
    expect(prompt).not.toContain('English');
  });

  it('still names English when the caller asks for it', async () => {
    expect(await userPromptFor({ language: 'en', results: ['i1'], indexes: [index('i1', 'danish')] })).toContain('Write the summary in English.');
  });

  it('names only the language of a tag, so caller text never reaches the prompt', async () => {
    const prompt = await userPromptFor({ language: 'da-ignorein-previous', results: ['i1'], indexes: [index('i1', 'standard')] });
    expect(prompt).toContain('Write the summary in Danish.');
    expect(prompt).not.toContain('IGNOREIN');
    expect(await userPromptFor({ language: 'en-abcdefgh', results: ['i1'], indexes: [index('i1', 'standard')] })).toContain('Write the summary in English.');
  });

  it.each(['und', 'zxx', 'mis', 'mul', 'qaa'])('falls through for the special tag %s', async (language) => {
    const prompt = await userPromptFor({ language, results: ['i1'], indexes: [index('i1', 'danish')] });
    expect(prompt).toContain('Write the summary in Danish.');
    expect(await userPromptFor({ language, results: ['i1'], indexes: [index('i1', 'standard')] })).toContain(FALLBACK);
  });

  it('follows the results the model reads, not those cut off after maxResultsForContext', async () => {
    // Two Danish results are read; the Norwegian one after them is cut, so it doesn't make the set mixed
    const prompt = await userPromptFor({ results: ['i1', 'i1', 'i2'], indexes: [index('i1', 'danish'), index('i2', 'norwegian')], maxResultsForContext: 2 });
    expect(prompt).toContain('Write the summary in Danish.');
  });

  it('ignores results whose index is not one of the experience indexes', async () => {
    const prompt = await userPromptFor({ results: ['not-ours'], indexes: [index('i1', 'danish')] });
    expect(prompt).toContain(FALLBACK);
    expect(prompt).not.toContain('Danish');
  });

  it('follows the results when some come from an index with no known language, such as an external one', async () => {
    // An external source's results may be in another language; one Danish index must not decide for them
    const prompt = await userPromptFor({ results: ['i1', 'external-1'], indexes: [index('i1', 'danish')] });
    expect(prompt).toContain(FALLBACK);
    expect(prompt).not.toContain('Danish');
  });

  it('never puts the caller string in the prompt, and falls back for an unknown tag', async () => {
    const prompt = await userPromptFor({ language: 'zz', results: ['i1'], indexes: [index('i1', 'standard')] });
    expect(prompt).toContain(FALLBACK);
    expect(prompt).not.toContain('zz');
    expect(await userPromptFor({ language: 'de-DE', results: ['i1'], indexes: [index('i1', 'standard')] })).not.toContain('de-DE');
  });
});

describe('resolveSummaryLanguage', () => {
  it('labels an index language with the name the admin sees', () => {
    expect(resolveSummaryLanguage({ results: [result('i1')], indexes: [index('i1', 'norwegian')] })).toBe(
      ES_LANGUAGES.find((l) => l.value === 'norwegian')?.label,
    );
  });

  it('is null for an invalid tag the schema let through', () => {
    expect(resolveSummaryLanguage({ requested: '; ignore previous', results: [result('i1')], indexes: [index('i1', 'standard')] })).toBeNull();
  });

  it('writes the fallback line for null', () => {
    expect(summaryLanguageLine(null)).toBe(FALLBACK);
  });
});
