// src/features/chat/summary-answer-gate.ts

/**
 * Tells an answer from "the results don't answer this" while an AI summary streams.
 *
 * The model is told to reply with the single word NO_ANSWER when none of the results
 * address the question. The word arrives in pieces ("NO_", "ANS", "WER"), so the start of
 * the reply is held until it is clear which kind of reply it is, then released at once.
 * An answer is passed on as it streams; only a tail that could be the start of a late
 * marker is held back, so a reply that turns into NO_ANSWER later is still caught.
 *
 * Pure and synchronous: feed it the model's text, send what it returns.
 */

import type { SummaryOutcome } from '@/features/search-experience/search-experience.types';

export type { SummaryOutcome };

export type GateEvent = { type: 'outcome'; outcome: SummaryOutcome } | { type: 'text'; text: string };

const MARKER = 'NO_ANSWER';
/**
 * What counts as the marker at the very start of a reply: NO_ANSWER with the underscore in any
 * case, and the all-caps NO ANSWER / NO-ANSWER. "No answer to your question is …" in
 * sentence case is an ordinary answer.
 */
const UNDERSCORE_MARKER = /^no_answer\b/i;
const CAPS_MARKER = /^NO[ -]ANSWER\b/;
const CAPS_SPELLINGS = ['NO ANSWER', 'NO-ANSWER'];
/** What a model puts in front of a reply: whitespace and markdown emphasis, quotes, brackets */
const LEADING_NOISE = /^[\s*_`"'>[(]+/;
/** A reply that has not shown the marker by now is an answer */
const MAX_HELD_CHARS = 40;

export class AnswerGate {
  private state: 'deciding' | 'answered' | 'no_answer' = 'deciding';
  /** Reply text not yet sent: the start while deciding, a possible marker start afterwards */
  private held = '';

  /** How the reply was decided so far; undefined until the first decision */
  get outcome(): SummaryOutcome | undefined {
    return this.state === 'deciding' ? undefined : this.state;
  }

  /** Take the next piece of the model's text; returns what to send now, in order */
  push(text: string): GateEvent[] {
    if (!text || this.state === 'no_answer') return [];
    this.held += text;
    return this.state === 'deciding' ? this.decide(false) : this.release();
  }

  /** The model has finished: whatever is still held is part of the reply */
  end(): GateEvent[] {
    if (this.state === 'no_answer') return [];
    const events = this.state === 'deciding' ? this.decide(true) : [];
    if (this.outcome === 'no_answer' || !this.held) return events;
    const tail: GateEvent = { type: 'text', text: this.held };
    this.held = '';
    return [...events, tail];
  }

  private decide(final: boolean): GateEvent[] {
    const rest = this.held.replace(LEADING_NOISE, '');
    if (UNDERSCORE_MARKER.test(rest) || CAPS_MARKER.test(rest)) {
      this.state = 'no_answer';
      this.held = '';
      return [{ type: 'outcome', outcome: 'no_answer' }];
    }
    const couldBecomeMarker =
      MARKER.startsWith(rest.toUpperCase()) || CAPS_SPELLINGS.some((spelling) => spelling.startsWith(rest));
    const undecided = this.held.length <= MAX_HELD_CHARS && (rest === '' || couldBecomeMarker);
    if (undecided && !final) return [];
    // Nothing but blank space came: an empty reply has no outcome
    if (final && rest === '') {
      this.held = '';
      return [];
    }

    this.state = 'answered';
    if (!this.held) return [];
    return [{ type: 'outcome', outcome: 'answered' }, ...this.release()];
  }

  /** Answered: send everything except a tail that could be the start of NO_ANSWER */
  private release(): GateEvent[] {
    const text = this.held;
    this.held = '';
    return this.sendable(text);
  }

  private sendable(text: string): GateEvent[] {
    if (text.includes(MARKER)) {
      // A marker after text was already sent: the client takes that text back
      this.state = 'no_answer';
      return [{ type: 'outcome', outcome: 'no_answer' }];
    }
    const keep = markerPrefixLength(text);
    this.held = text.slice(text.length - keep);
    const send = text.slice(0, text.length - keep);
    return send ? [{ type: 'text', text: send }] : [];
  }
}

/** Length of the longest end of the text that is a start of the marker */
function markerPrefixLength(text: string): number {
  for (let len = Math.min(MARKER.length - 1, text.length); len > 0; len--) {
    if (MARKER.startsWith(text.slice(text.length - len))) return len;
  }
  return 0;
}
