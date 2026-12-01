// src/features/chat/summary-answers.test-support.ts

/**
 * Shared by the two route tests for answers and NO_ANSWER (the slug route and /api/v1/summarize):
 * the request, the model replies they stub, and a reader for the event stream.
 */

export const summarizeBody = {
  query: 'student fees',
  results: [
    { id: 'p1', index: { id: 'i1', name: 'pages' }, fields: { title: 'Parking', url: 'https://example.com/parking' }, title: 'Parking on campus' },
    { id: 'p2', index: { id: 'i1', name: 'pages' }, fields: { headline: 'Student fees', link: '/fees', url: 'javascript:alert(1)' } },
  ],
};

/** The experience's own field for page titles (the second result has no `title`) */
export const displayConfig = { displayFields: [{ fieldName: 'headline', role: 'title' as const, order: 0 }] };

const usage = { inputTokens: 5, outputTokens: 3, totalTokens: 8 };

/** What the stubbed model streams, as the pieces its text arrives in */
export const modelReplies = {
  answer: ['The fee is ', '40 dollars [2].', ' Parking is free [1][2].'],
  noAnswer: ['NO_', 'ANSWER'],
  lateNoAnswer: ['Here is what I found. ', 'NO', '_ANSWER'],
};

export function* modelChunks(pieces: string[]) {
  for (const content of pieces) yield { content };
  yield { content: '', done: true, usage };
}

export async function readEvents(res: Response): Promise<Array<Record<string, unknown> | '[DONE]'>> {
  return (await res.text())
    .split('\n\n')
    .filter((part) => part.startsWith('data: '))
    .map((part) => part.slice(6))
    .map((data) => (data === '[DONE]' ? '[DONE]' : (JSON.parse(data) as Record<string, unknown>)));
}

/** The expected events, with the ids and titles of summarizeBody */
export const expectedSources = {
  type: 'sources',
  sources: [
    { id: 'p1', indexId: 'i1', indexName: 'pages', title: 'Parking on campus', n: 1, url: 'https://example.com/parking' },
    { id: 'p2', indexId: 'i1', indexName: 'pages', title: 'Student fees', n: 2, url: '/fees' },
  ],
};
export const doneUsage = { promptTokens: 5, completionTokens: 3, totalTokens: 8 };
