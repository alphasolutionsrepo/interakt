// src/features/mcp-oauth/app-name.test.ts

import { describe, expect, it } from 'vitest';

import { cleanAppName, displayAppName, hasNonAsciiLetter, imitatesKnownApp } from './app-name';
import { NEUTRAL_APP_NAME, REGISTRATION_LIMITS } from './oauth-config';

describe('names that borrow a trusted app\'s name', () => {
  it.each(['Claude', 'claude', 'CLAUDE', 'Claude Code', 'My Claude helper', 'Cl4ude', 'C1aude', 'Cl@ude', 'Chat GPT', 'chat-gpt', 'Chat_GPT!', 'ChatGPT', 'ch@tgpt', 'Open AI', 'Open-AI', 'Op3nA1', 'openai.com', 'Anthropic', 'Anthr0pic', 'Interakt', 'Interakt Admin', 'Inter4kt', 'CIaude', 'OpenAl', 'lnterakt', 'Anthroplc', 'Сlaude', 'сhаtgрt', 'Cláudé', 'ＣＬＡＵＤＥ', 'c l a u d e'])('reads %s as imitating a trusted app', (name) => {
    expect(imitatesKnownApp(name)).toBe(true);
  });

  it.each(['Cursor', 'My App', 'Chat helper', 'Open source notes', 'Clause', 'Claudia', 'Interact', 'Anthem', 'GPT tools', 'Open', 'Notes for Teams'])('lets %s through (not a look-alike)', (name) => {
    expect(imitatesKnownApp(name)).toBe(false);
  });
});

describe('the name an app gives itself', () => {
  it('is cut by characters, never through a surrogate pair', () => {
    const name = cleanAppName(`${'a'.repeat(REGISTRATION_LIMITS.maxNameLength - 1)}😀😀😀`)!;
    expect(Array.from(name)).toHaveLength(REGISTRATION_LIMITS.maxNameLength);
    expect(name.endsWith('😀')).toBe(true);
    expect(name.isWellFormed()).toBe(true);
  });

  it.each(['\u061c', '\u200e', '\u200f', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069'])('has the direction-changing character U+%s removed', (mark) => {
    const cleaned = cleanAppName(`Safe${mark}App`)!;
    expect(cleaned).not.toContain(mark);
    expect(cleaned.replace(/\s/g, '')).toBe('SafeApp');
  });

  it('is trimmed, stripped of control characters and line breaks, and cut to the limit', () => {
    expect(cleanAppName('  My\u0000 app\n\u202e')).toBe('My app');
    expect(cleanAppName('x'.repeat(REGISTRATION_LIMITS.maxNameLength + 50))).toHaveLength(REGISTRATION_LIMITS.maxNameLength);
    expect(cleanAppName('   \n ')).toBeUndefined();
    expect(cleanAppName(42)).toBeUndefined();
  });
});

describe('names with letters outside ASCII', () => {
  it.each(['Claudı', 'Мy app', 'Notes к', 'Tо do', 'һelper', 'ɡpt tools', 'Αpp'])('shows %s as a claim, though it may match no table entry', (name) => {
    expect(hasNonAsciiLetter(name)).toBe(true);
    expect(displayAppName(name, false)).toBe(`An app that calls itself \u201c${name}\u201d (not verified)`);
  });

  it.each(['My app', 'Café notes', 'Naïve app', 'App 😀'])('does not take %s for one (accents come off first; an emoji is not a letter)', (name) => {
    expect(hasNonAsciiLetter(name)).toBe(false);
  });

  it('takes a name in another script for one', () => {
    expect(hasNonAsciiLetter('日本')).toBe(true);
  });

  it('shows a verified app with such a name as it is', () => {
    expect(displayAppName('Claudı', true)).toBe('Claudı');
  });
});

describe('how a name is shown', () => {
  it('shows a verified app, and a name that imitates nothing, as it is', () => {
    expect(displayAppName('Claude', true)).toBe('Claude');
    expect(displayAppName('My notes app', false)).toBe('My notes app');
  });

  it('shows an imitation that is not verified as the claim it is', () => {
    expect(displayAppName('ChatGPT', false)).toBe('An app that calls itself \u201cChatGPT\u201d (not verified)');
    expect(displayAppName('Cl4ude Code', false)).toContain('calls itself');
  });

  it('gives an app with no name a neutral label', () => {
    expect(displayAppName(undefined, false)).toBe(NEUTRAL_APP_NAME);
    expect(displayAppName('', true)).toBe(NEUTRAL_APP_NAME);
  });
});
