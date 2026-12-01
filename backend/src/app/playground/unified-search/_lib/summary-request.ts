// app/playground/unified-search/_lib/summary-request.ts

interface SearchedResults {
  query: string;
  results: Array<{ id: string; index: { id: string; name: string }; fields: Record<string, unknown> }>;
  pagination: { totalResults: number };
}

/** The body of the playground's Generate summary request */
export function buildSummaryRequest(searched: SearchedResults, instruction: string, trace: boolean) {
  return {
    query: searched.query,
    results: searched.results.map((r) => ({ id: r.id, index: r.index, fields: r.fields })),
    totalResults: searched.pagination.totalResults,
    instruction: instruction || undefined,
    // The text as the playground shows it: with the [n] markers
    citations: 'inline' as const,
    ...(trace ? { trace: true } : {}),
  };
}
