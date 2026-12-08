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

/** Plain-language problems with the text, empty when it can be saved. */
export function contentProblems(step: string, content: string): string[] {
  const shipped = shippedDefaultFor(step);
  if (!shipped) return ["Prompts for this step can't be edited."];

  const problems: string[] = [];
  if (content.length > MAX_TEMPLATE_LENGTH) {
    problems.push(`The prompt is too long (${content.length} characters; the limit is ${MAX_TEMPLATE_LENGTH}).`);
  }
  const bad = malformedPlaceholders(content);
  if (bad.length > 0) problems.push(`These placeholders are not written as {{name}}: ${bad.join(', ')}.`);
  problems.push(...conditionalProblems(content));

  const { unknown } = validateTemplateContent(content, shipped.metadata.variables);
  if (unknown.length > 0) {
    problems.push(`These variables do not exist for this step: ${unknown.join(', ')}. Available: ${shipped.metadata.variables.map((v) => v.name).join(', ')}.`);
  }
  const missing = missingRequired(content, REQUIRED_VARIABLES[step] ?? []);
  if (missing.length > 0) problems.push(`The prompt must use: ${missing.join(', ')}. Place ${missing.length === 1 ? 'it' : 'them'} where it is always shown, not inside an {{#if ...}} block for a different variable, which can be left out.`);
  return problems;
}
