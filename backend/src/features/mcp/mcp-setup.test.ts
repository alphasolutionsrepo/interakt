// src/features/mcp/mcp-setup.test.ts

import { describe, expect, it } from 'vitest';

import { mcpUrl, setupGuides } from './mcp-setup';

describe('connecting an AI app', () => {
  it('builds the address from the origin and the slug', () => {
    expect(mcpUrl('https://interakt.example/', 'docs')).toBe('https://interakt.example/api/v1/mcp/docs');
  });

  it('gives the steps for Claude, ChatGPT, Claude Code and Cursor, with the address in the copyable parts', () => {
    const url = mcpUrl('https://interakt.example', 'My Docs');
    const guides = setupGuides('My Docs', url);
    expect(guides.map((g) => g.app)).toEqual(['Claude', 'ChatGPT', 'Claude Code', 'Cursor']);
    expect(guides[2].code).toBe(`claude mcp add --transport http my-docs ${url}`);
    expect(JSON.parse(guides[3].code!)).toEqual({ mcpServers: { 'my-docs': { url } } });
    expect(guides[1].steps.join(' ')).toContain('No authentication');
  });
});
