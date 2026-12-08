// app/prompt-templates/_lib/template-display.test.ts

import { describe, expect, it } from 'vitest';

import { PROMPT_TEMPLATE_STEPS } from '@/features/prompt-templates/prompt-template.validation';

import { STEP_GROUPS } from './template-display';

/** Steps that no longer have a screen card (none today) */
const RETIRED_STEPS: string[] = [];

describe('STEP_GROUPS', () => {
    it('covers every prompt template step except retired ones, each once', () => {
        const shown = STEP_GROUPS.flatMap((g) => g.steps) as string[];
        const expected = PROMPT_TEMPLATE_STEPS.filter((s) => !RETIRED_STEPS.includes(s));
        expect([...shown].sort()).toEqual([...expected].sort());
    });
});
