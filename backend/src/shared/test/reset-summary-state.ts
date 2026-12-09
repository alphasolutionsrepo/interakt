// Runs before every test: the summary store, running summaries and places live on globalThis (so every
// app bundle shares them), which would carry a stored answer or a held place from one test into the next.
import { beforeEach } from 'vitest';

beforeEach(() => {
  const holder = globalThis as { __interaktSummaryReuse?: unknown; __interaktSummarySlots?: unknown };
  delete holder.__interaktSummaryReuse;
  delete holder.__interaktSummarySlots;
});
