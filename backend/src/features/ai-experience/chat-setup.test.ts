// src/features/ai-experience/chat-setup.test.ts

import { describe, expect, it } from 'vitest';

import { DEFAULT_BLOCK_MESSAGE, generateSystemInstructions, toolDisplayFrom, topicGuardrail } from './chat-setup';

const ops = (...operations: string[]) => operations.map((operation) => ({ operation }));

describe('generateSystemInstructions', () => {
  it('names the assistant, adds the description, and says what the tools let it do', () => {
    const text = generateSystemInstructions('Store', '  Sells jackets.  ', ops('search', 'lookup', 'inspect', 'enumerate'));
    expect(text).toBe('You are the AI assistant for "Store". Sells jackets. When users ask questions, use your tools to search for relevant results, look up specific items, inspect available data fields, discover available filter values. Always present real data from tool results — never make up information. If the user\'s request is vague, ask a clarifying question. Use the enumerate tool to discover valid filter values before applying filters.');
  });

  it('asks about a vague request without the enumerate advice when there is a search but no enumerate tool', () => {
    const text = generateSystemInstructions('Store', '', ops('search'));
    expect(text).toContain('ask a clarifying question about what they\'re looking for before searching.');
    expect(text).not.toContain('enumerate');
  });

  it('is only the identity without tools or a name', () => {
    expect(generateSystemInstructions('', '', [])).toBe('You are a helpful AI assistant.');
    expect(generateSystemInstructions('Store', '', ops('other'))).toBe('You are the AI assistant for "Store".');
  });
});

describe('topicGuardrail', () => {
  it('is the rule the guardrails page writes: same id and name, blocking, the domains and the filter on', () => {
    expect(topicGuardrail(['jackets', 'sizing'])).toEqual({
      id: 'topic-gate-1',
      name: 'Domain Scope',
      type: 'topic_gate',
      config: { allowedDomains: ['jackets', 'sizing'], domainFilterEnabled: true },
      action: 'block',
      enabled: true,
      priority: 0,
    });
  });
});

describe('toolDisplayFrom', () => {
  it('maps the chosen fields to roles, with the formats the cards need, and prefers a grid', () => {
    const display = toolDisplayFrom({ title: 'name', image: 'img', price: 'cost', description: 'blurb', link: 'href' });
    expect(display).toEqual({
      fields: [
        { source: 'name', role: 'title', priority: 'primary' },
        { source: 'img', role: 'image', format: 'image_url', priority: 'primary' },
        { source: 'cost', role: 'price', priority: 'primary' },
        { source: 'blurb', role: 'description', priority: 'secondary' },
        { source: 'href', role: 'link', format: 'link_url', priority: 'secondary' },
      ],
      preferredPresets: ['item_grid', 'single_card'],
    });
  });

  it('is null when no field was found, so results stay plain text', () => {
    expect(toolDisplayFrom({})).toBeNull();
  });
});

describe('DEFAULT_BLOCK_MESSAGE', () => {
  it('is the message the demo seeder used', () => {
    expect(DEFAULT_BLOCK_MESSAGE).toBe('Your message was blocked by content policy.');
  });
});
