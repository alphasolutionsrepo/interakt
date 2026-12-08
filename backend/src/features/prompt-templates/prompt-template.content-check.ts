// src/features/prompt-templates/prompt-template.content-check.ts

/**
 * What the server checks before it saves template text. The variable list and the required list
 * come from the step's shipped default (never from the request), so a client cannot widen them.
 */

import { REQUIRED_VARIABLES, shippedDefaultFor } from './prompt-template.defaults';
import {
  MAX_TEMPLATE_LENGTH,
  conditionalProblems,
  malformedPlaceholders,
  missingRequired,
  validateTemplateContent,
} from './prompt-template.syntax';

/**
 * Problems that would break the step when the text is used: bad syntax, a missing required
 * variable. Applies to making an existing version live as well as to saving.
 */
function breakingProblems(step: string, content: string, shipped: NonNullable<ReturnType<typeof shippedDefaultFor>>): string[] {
  const problems: string[] = [];
  const bad = malformedPlaceholders(content);
  if (bad.length > 0) problems.push(`These placeholders are not written as {{name}}: ${bad.join(', ')}.`);
  problems.push(...conditionalProblems(content));
  const missing = missingRequired(content, REQUIRED_VARIABLES[step] ?? []);
  if (missing.length > 0) problems.push(`The prompt must use: ${missing.join(', ')}. Place ${missing.length === 1 ? 'it' : 'them'} where it is always shown, not inside an {{#if ...}} block for a different variable, which can be left out.`);
  return problems;
}

/** Variables the step does not fill (they render empty), as a message, or none. */
function unknownVariableProblems(content: string, shipped: NonNullable<ReturnType<typeof shippedDefaultFor>>): string[] {
  const { unknown } = validateTemplateContent(content, shipped.metadata.variables);
  if (unknown.length === 0) return [];
  return [`These variables do not exist for this step: ${unknown.join(', ')}. Available: ${shipped.metadata.variables.map((v) => v.name).join(', ')}.`];
}

/** Plain-language problems with new text, empty when it can be saved. */
export function contentProblems(step: string, content: string): string[] {
  const shipped = shippedDefaultFor(step);
  if (!shipped) return ["Prompts for this step can't be edited."];

  const problems: string[] = [];
  if (content.length > MAX_TEMPLATE_LENGTH) {
    problems.push(`The prompt is too long (${content.length} characters; the limit is ${MAX_TEMPLATE_LENGTH}).`);
  }
  // Same order as before: placeholders, blocks, unknown variables, required
  const breaking = breakingProblems(step, content, shipped);
  const unknown = unknownVariableProblems(content, shipped);
  const required = breaking.filter((m) => m.startsWith('The prompt must use'));
  problems.push(...breaking.filter((m) => !required.includes(m)), ...unknown, ...required);
  return problems;
}

/**
 * Checks for making an EXISTING version live. Only what would break the step is a problem; a
 * variable the step no longer fills renders empty, so it is a warning. No length limit.
 */
export function liveCheck(step: string, content: string): { problems: string[]; warnings: string[] } {
  const shipped = shippedDefaultFor(step);
  if (!shipped) return { problems: ["Prompts for this step can't be edited."], warnings: [] };
  return { problems: breakingProblems(step, content, shipped), warnings: unknownVariableProblems(content, shipped) };
}
