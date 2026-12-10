// src/features/prompt-templates/prompt-template.content-check.test.ts

import { describe, expect, it } from 'vitest';

import { contentProblems, liveCheck } from './prompt-template.content-check';
import { REQUIRED_VARIABLES, SYSTEM_DEFAULT_TEMPLATES } from './prompt-template.defaults';
import { conditionalProblems, malformedPlaceholders, missingRequired, MAX_TEMPLATE_LENGTH } from './prompt-template.syntax';

describe('the shipped defaults', () => {
  it.each(SYSTEM_DEFAULT_TEMPLATES.map((t) => [t.step, t] as const))('%s passes the check a saved version has to pass', (_step, template) => {
    expect(contentProblems(template.step, template.content)).toEqual([]);
  });

  it.each(Object.entries(REQUIRED_VARIABLES))('%s requires only variables the step declares', (step, required) => {
    const declared = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === step)!.metadata.variables.map((v) => v.name);
    for (const name of required) expect(declared).toContain(name);
  });
});

describe('conditionalProblems', () => {
  it('accepts balanced blocks, one after another', () => {
    expect(conditionalProblems('{{#if a}}x{{/if}} {{#if b}}y{{/if}}')).toEqual([]);
  });
  it('names an unclosed block, a stray close, and a block inside a block', () => {
    expect(conditionalProblems('{{#if a}}x')).toEqual([expect.stringContaining('never closed')]);
    expect(conditionalProblems('x{{/if}}')).toEqual([expect.stringContaining('no {{#if')]);
    expect(conditionalProblems('{{#if a}}{{#if b}}x{{/if}}{{/if}}')).toEqual([expect.stringContaining('inside another')]);
  });
});

describe('malformedPlaceholders', () => {
  it('accepts what the renderer fills and flags the rest', () => {
    expect(malformedPlaceholders('{{a}} {{#if b}}{{/if}}')).toEqual([]);
    expect(malformedPlaceholders('{{ a }} {{else}} {{#each x}}')).toEqual(['{{ a }}', '{{else}}', '{{#each x}}']);
  });
});

describe('missingRequired', () => {
  it('does not count a variable used only inside an {{#if}} block, which may be dropped', () => {
    expect(missingRequired('{{#if a}}x{{/if}}', ['a', 'b'])).toEqual(['a', 'b']);
    expect(missingRequired('{{#if b}}{{a}}{{/if}}', ['a'])).toEqual(['a']);
    // A block that checks the variable itself is dropped only when it is empty: nothing is lost
    expect(missingRequired('{{#if a}}Q: {{a}}{{/if}}', ['a'])).toEqual([]);
    expect(missingRequired('{{#if a}}x{{/if}} {{a}}', ['a'])).toEqual([]);
    expect(missingRequired('{{#if a}}x{{/if}} {{b}} {{#if c}}{{b}}', ['a', 'b'])).toEqual(['a']);
  });
  it('refuses a saved version whose required variables are only inside {{#if}} blocks', () => {
    const problems = contentProblems('response_synthesis', '{{#if resultData}}x{{/if}}{{#if actionSummary}}y{{/if}}');
    expect(problems.join(' ')).toMatch(/must use: resultData, actionSummary.*not inside an \{\{#if/);
  });
});

describe('contentProblems', () => {
  it('refuses a step with no shipped default', () => {
    expect(contentProblems('agentic_loop', 'anything')).toEqual(["Prompts for this step can't be edited."]);
  });
  it('lists every problem at once, in plain words', () => {
    const problems = contentProblems('turn_planner', `{{nope}} {{#if x}}${'a'.repeat(MAX_TEMPLATE_LENGTH)}`);
    expect(problems.join(' ')).toMatch(/too long/);
    expect(problems.join(' ')).toMatch(/never closed/);
    expect(problems.join(' ')).toMatch(/do not exist for this step: nope, x/);
    expect(problems.join(' ')).toMatch(/must use: toolList/);
  });
  it('takes the available variables from the shipped default of that step', () => {
    expect(contentProblems('turn_planner', '{{toolList}} {{resultData}}').join(' ')).toMatch(/resultData/);
    expect(contentProblems('response_synthesis', '{{resultData}} {{actionSummary}}')).toEqual([]);
  });
});

describe('the search steps', () => {
  it('require what code reads from the answer, which a template cannot drop or hide in a condition', () => {
    const summary = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === 'search_summary')!.content;
    expect(contentProblems('search_summary', summary.replace('{{alwaysApplies}}', '')).join(' ')).toMatch(/must use: alwaysApplies/);
    expect(contentProblems('search_summary', summary.replace('{{citingRules}}', '')).join(' ')).toMatch(/must use: citingRules/);
    expect(contentProblems('search_summary', summary.replace('{{alwaysApplies}}', '{{#if customInstructions}}{{alwaysApplies}}{{/if}}')).join(' ')).toMatch(/must use: alwaysApplies/);

    const request = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === 'search_summary_request')!.content;
    for (const name of ['query', 'resultsText', 'languageLine', 'noAnswerRule']) {
      expect(contentProblems('search_summary_request', request.replaceAll(`{{${name}}}`, '')).join(' ')).toContain(`must use: ${name}`);
    }
  });

  it('lets length, format and tone be changed freely', () => {
    const summary = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === 'search_summary')!.content;
    expect(contentProblems('search_summary', `Answer in one line.\n\n{{customInstructions}}\n\n{{citingRules}}\n\n{{alwaysApplies}}`)).toEqual([]);
    expect(contentProblems('search_summary', summary)).toEqual([]);
  });

  it('requires the field list of the interpreter, and no format of the rewrite (its reply format is the response schema)', () => {
    expect(contentProblems('query_interpretation', 'Convert the phrase.').join(' ')).toMatch(/must use: fieldList/);
    expect(contentProblems('query_rewrite', 'Rewrite the phrase as search terms. {{customInstructions}}')).toEqual([]);
  });

  it.each(['search_summary', 'query_interpretation', 'query_rewrite'])(
    '%s requires the custom instructions, since one prompt serves every search experience',
    (step) => {
      const shipped = SYSTEM_DEFAULT_TEMPLATES.find((t) => t.step === step)!.content;
      expect(contentProblems(step, shipped)).toEqual([]);
      const without = shipped.replace(/\{\{#if customInstructions\}\}[\s\S]*?\{\{\/if\}\}/, '');
      expect(without).not.toContain('customInstructions');
      expect(contentProblems(step, without).join(' ')).toContain('must use: customInstructions');
      expect(liveCheck(step, without).problems.join(' ')).toContain('must use: customInstructions');
      // Hidden behind a different variable's condition, it could be left out: refused too
      const hidden = `${without}\n{{#if indexNames}}{{customInstructions}}{{/if}}`;
      expect(contentProblems(step, hidden).join(' ')).toContain('must use: customInstructions');
    },
  );

  it('refuses a variable of another step', () => {
    expect(contentProblems('query_rewrite', '{{fieldList}}').join(' ')).toMatch(/do not exist for this step: fieldList/);
  });
});
