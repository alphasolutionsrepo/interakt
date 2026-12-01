// app/playground/unified-search/_lib/read-summary-stream.ts

import { apiErrorFrom, toApiError } from '@/shared/api/api-error';
import { streamEvents } from '@/shared/api/stream-events';

const FAILED = 'Failed to generate summary';

/**
 * Read a summary stream, passing each piece of text on as it arrives, and the outcome when the
 * stream says whether the results answered the search (`no_answer`: no text follows, and any
 * text before it is to be taken back). A failure, before
 * the stream starts or as its error event, is thrown as an ApiError with the hint and
 * request id the server sent.
 */
export async function readSummaryStream(
  response: Response,
  onText: (text: string) => void,
  onOutcome?: (outcome: 'answered' | 'no_answer') => void,
): Promise<void> {
  if (!response.ok) throw await toApiError(response, FAILED);

  for await (const event of streamEvents<{ type?: string; text?: string; outcome?: 'answered' | 'no_answer'; message?: string; error?: string }>(response)) {
    if (event.type === 'content') onText(event.text ?? '');
    else if (event.type === 'outcome' && event.outcome) onOutcome?.(event.outcome);
    // The error body a failed response has; the stream had already started, so its status isn't sent
    else if (event.type === 'error') throw apiErrorFrom(event, 500, FAILED);
  }
}
