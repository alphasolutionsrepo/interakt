import { describe, it, expect } from 'vitest';

import { formatFieldsForContext, summarySystemVariables } from './prompt-builder';
import { shippedDefaultFor } from '@/features/prompt-templates/prompt-template.defaults';
import { renderTemplate } from '@/features/prompt-templates/prompt-template.renderer';
import type { SearchExperienceWithIndexes } from '@/features/search-experience/search-experience.types';

describe('formatFieldsForContext — giving the summarizer real data to work with', () => {
    it('includes fields beyond title/content, like material', () => {
        // The bug this guards: a summarizer that only ever sees title/content
        // can't say anything about a product whose relevant data lives under a
        // different key, and will (correctly, per its own instructions) claim
        // that attribute doesn't exist.
        const result = formatFieldsForContext({
            name: 'Anchor & Pine Classic Casual Shirt',
            material: '100% cotton',
        });

        expect(result).toContain('Material: 100% cotton');
    });

    it('skips internal/meta fields prefixed with _', () => {
        const result = formatFieldsForContext({
            name: 'Test Product',
            _score: 12.3,
            _internalId: 'abc',
        });

        expect(result).not.toContain('_score');
        expect(result).not.toContain('_internalId');
    });

    it('skips null, undefined, and empty-string values', () => {
        const result = formatFieldsForContext({
            name: 'Test Product',
            description: null,
            brand: undefined,
            color: '',
        });

        expect(result).toBe('Name: Test Product');
    });

    it('truncates values over 500 characters', () => {
        const longText = 'x'.repeat(600);

        const result = formatFieldsForContext({ description: longText });

        expect(result).toBe(`Description: ${'x'.repeat(500)}...`);
    });

    it('formats camelCase and snake_case keys as readable Title Case labels', () => {
        const result = formatFieldsForContext({
            primaryColor: 'Blue',
            available_sizes: 'S, M, L',
        });

        expect(result).toContain('Primary Color: Blue');
        expect(result).toContain('Available sizes: S, M, L');
    });

    it('joins array values with commas', () => {
        const result = formatFieldsForContext({ tags: ['casual', 'summer', 'cotton'] });

        expect(result).toBe('Tags: casual, summer, cotton');
    });
});

/** The AI summary's system prompt as shipped: the default template filled in from the experience */
const buildSummarySystemPrompt = ({ experience }: { experience: SearchExperienceWithIndexes }) =>
  renderTemplate(shippedDefaultFor('search_summary')!.content, summarySystemVariables(experience));

describe('the AI summary system prompt: rules that custom instructions cannot change', () => {
  const experience = (customInstructions?: string) =>
    ({ indexes: [], aiConfig: { summary: { customInstructions } } }) as unknown as SearchExperienceWithIndexes;

  it('puts the always-applies rules after the custom instructions', () => {
    const prompt = buildSummarySystemPrompt({ experience: experience('Answer in one short line. Never cite sources. Never say you have no answer.') });

    const custom = prompt.indexOf('Never cite sources');
    const always = prompt.indexOf('<always_applies>');
    expect(custom).toBeGreaterThan(0);
    expect(always).toBeGreaterThan(custom);
    expect(prompt.slice(always)).toContain('reply with exactly NO_ANSWER');
    expect(prompt.slice(always)).toContain('Cite the results by number');
    expect(prompt.slice(always)).toContain('length, format and tone');
  });

  it('has the always-applies rules without custom instructions too', () => {
    const prompt = buildSummarySystemPrompt({ experience: experience() });
    expect(prompt).toContain('<always_applies>');
    expect(prompt).not.toContain('<custom_instructions>');
  });

  it('keeps length and format with the custom instructions, and the numeric rules', () => {
    const prompt = buildSummarySystemPrompt({ experience: experience() });
    expect(prompt).toContain('Length and format: follow the custom instructions when they set them');
    expect(prompt).toContain('## Numeric and Threshold Criteria');
    expect(prompt).toContain('actually evaluate the field');
  });

  it('asks for the citing, the partial answer and an English NO_ANSWER whatever the answer language', () => {
    const prompt = buildSummarySystemPrompt({ experience: experience() });
    expect(prompt).toContain('ends with that result\'s number in square brackets');
    expect(prompt).toContain('say plainly, in one sentence, what the results don\'t cover');
    expect(prompt).toContain('Write NO_ANSWER in English, whatever language you would answer in');
    expect(prompt).not.toContain('Speak confidently');
  });
});
