// src/features/mcp-oauth/pairing.test.ts

/** The words an AI app passes on when it needs write access: where the code is entered, and for how long it works. */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { codeInstructions } from './pairing';

vi.mock('@/db/index', () => ({ db: {} }));

describe('codeInstructions', () => {
  afterEach(() => vi.unstubAllEnvs());

  it("gives the page's address and the way to it from the user menu", () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://admin.example.test/');
    expect(codeInstructions('Claude Code', '482913', 600)).toBe(
      'This connection is read-only. To grant Claude Code write access for 30 days, the person who signed in opens https://admin.example.test/account/ai-apps (in Interakt, click your initials at the top right, then Connected AI apps) and enters this code: 482-913. The code expires in 10 minutes.',
    );
  });

  it('counts down the minutes left once some have passed', () => {
    expect(codeInstructions('Claude', '482913', 90)).toMatch(/The code expires in 2 more minutes\.$/);
    expect(codeInstructions('Claude', '482913', 30)).toMatch(/The code expires in 1 more minute\.$/);
  });
});
