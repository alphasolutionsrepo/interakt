// src/features/chat/summary-answer-gate.test.ts

/** The gate tells an answer from a NO_ANSWER reply while the text streams in pieces. */

import { describe, expect, it } from 'vitest';
import { AnswerGate, type GateEvent } from './summary-answer-gate';

/** Feed the pieces, then end the reply; returns every event in order */
function run(...pieces: string[]): { events: GateEvent[]; outcome: string | undefined; sent: string } {
  const gate = new AnswerGate();
  const events = [...pieces.flatMap((p) => gate.push(p)), ...gate.end()];
  const sent = events.flatMap((e) => (e.type === 'text' ? [e.text] : [])).join('');
  return { events, outcome: gate.outcome, sent };
}

const answered: GateEvent = { type: 'outcome', outcome: 'answered' };
const noAnswer: GateEvent = { type: 'outcome', outcome: 'no_answer' };

describe('AnswerGate: the start of a reply', () => {
  it('declines on NO_ANSWER split across pieces, sending no text', () => {
    const r = run('NO_', 'ANS', 'WER');
    expect(r.events).toEqual([noAnswer]);
    expect(r.outcome).toBe('no_answer');
  });

  it.each(['NO_ANSWER', 'no_answer', 'No_Answer', 'NO ANSWER', 'NO-ANSWER', '**NO_ANSWER**', '  "NO_ANSWER"', '> NO-ANSWER', 'NO_ANSWER.'])('declines on %j', (reply) => {
    expect(run(reply).events).toEqual([noAnswer]);
  });

  it('ignores everything the model says after the marker', () => {
    const gate = new AnswerGate();
    expect(gate.push('NO_ANSWER')).toEqual([noAnswer]);
    expect(gate.push(' Sorry, I could not find anything.')).toEqual([]);
    expect(gate.end()).toEqual([]);
  });

  it.each([
    ['No, the pan is not dishwasher safe [1].'],
    ['Nej, den er ikke egnet til opvaskemaskine.'],
    ['Nicht alle Pfannen sind geeignet.'],
    ['No answers were needed, the fee is 40 dollars [2].'],
    ['Normally the fee is 40 dollars.'],
    ['No answer to the fee question is in these pages, but the deadline is in May [1].'],
    ['No-answer policy: the office replies within two days [2].'],
    ['No answer is needed from you, the fee is waived [1].'],
  ])('releases %j as an answer in one go', (reply) => {
    const gate = new AnswerGate();
    const first = gate.push(reply);
    expect(first[0]).toEqual(answered);
    expect(first.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('') + gate.end().map((e) => (e.type === 'text' ? e.text : '')).join('')).toBe(reply);
    expect(gate.outcome).toBe('answered');
  });

  it('releases text that starts with a citation at once, never holding "[1]"', () => {
    const gate = new AnswerGate();
    expect(gate.push('[1] says the fee is 40 dollars.')).toEqual([answered, { type: 'text', text: '[1] says the fee is 40 dollars.' }]);
  });

  it('holds only a possible marker start, then releases it when the next piece rules it out', () => {
    const gate = new AnswerGate();
    expect(gate.push('No')).toEqual([]);
    expect(gate.push('t this one.')).toEqual([answered, { type: 'text', text: 'Not this one.' }]);
  });

  it('answers after 40 held characters without the marker', () => {
    const gate = new AnswerGate();
    expect(gate.push('   '.repeat(14))[0]).toEqual(answered);
  });

  it('sends a reply that ends while it is still a possible marker start', () => {
    const r = run('NO_ANS');
    expect(r.events).toEqual([answered, { type: 'text', text: 'NO_ANS' }]);
  });

  it('declines when the marker follows blank lines', () => {
    expect(run('\n\n', 'NO_ANSWER').events).toEqual([noAnswer]);
  });

  it('emits nothing and decides nothing for an empty or blank reply', () => {
    expect(run().events).toEqual([]);
    const blank = run('  ', '\n');
    expect(blank.events).toEqual([]);
    expect(blank.outcome).toBeUndefined();
  });

  it('decides a short reply that is still undecided when the model ends', () => {
    const gate = new AnswerGate();
    expect(gate.push('NO')).toEqual([]);
    expect(gate.outcome).toBeUndefined();
    expect(gate.end()).toEqual([answered, { type: 'text', text: 'NO' }]);
    expect(gate.outcome).toBe('answered');
  });
});

describe('AnswerGate: after the answer started', () => {
  it('streams an answer in order, keeping text intact', () => {
    const r = run('The fee is ', '40 dollars [1].', ' It is due in May [2].');
    expect(r.events[0]).toEqual(answered);
    expect(r.sent).toBe('The fee is 40 dollars [1]. It is due in May [2].');
    expect(r.outcome).toBe('answered');
  });

  it('catches a marker that arrives late, even split across pieces, and takes the answer back', () => {
    const r = run('Here is what I found about the fee.', ' NO', '_ANS', 'WER');
    expect(r.events[0]).toEqual(answered);
    expect(r.events[r.events.length - 1]).toEqual(noAnswer);
    expect(r.outcome).toBe('no_answer');
    expect(r.sent).not.toContain('NO_ANS');
  });

  it('sends a held tail that turns out not to be a marker', () => {
    const r = run('Fees are due in MAY and the cutoff is NO', 'T extended.');
    expect(r.sent).toBe('Fees are due in MAY and the cutoff is NOT extended.');
    expect(r.outcome).toBe('answered');
  });

  it('flushes a held tail when the reply ends', () => {
    expect(run('Ask the office, they say NO_AN').sent).toBe('Ask the office, they say NO_AN');
  });

  it('does not take "No answer" or NO ANSWER in the middle of an answer as a marker', () => {
    expect(run('The fees are listed. No answer is given for parking. NO ANSWER there.').outcome).toBe('answered');
  });

  it('does not take a lowercase mention of the words as a marker', () => {
    expect(run('There is no_answer here but the fee is 40 dollars.').outcome).toBe('answered');
  });

  it('keeps thinking text that comes before a marker out of an answer', () => {
    // A model that thinks aloud first (a local model without a separate thinking channel)
    const r = run('The user asks about parking, which the pages never mention. ', 'NO_ANSWER');
    expect(r.outcome).toBe('no_answer');
    expect(r.events.at(-1)).toEqual(noAnswer);
  });
});
