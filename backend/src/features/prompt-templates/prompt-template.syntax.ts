// src/features/prompt-templates/prompt-template.syntax.ts

/**
 * Checks on a prompt template's text, against the variables its step provides.
 *
 * One implementation for both sides: the editor shows these as the person types, and the server
 * refuses to save text that fails them. No server or React imports, so either can use it.
 *
 * `metadata.variables` has always described what a step provides, and nothing enforced it.
 * A typo renders as empty string at runtime: the prompt silently loses a whole block and the
 * only symptom is worse answers. Catching it at save time is the difference between a typo
 * and a mystery.
 */

/** Longest template text the server saves, in characters. */
export const MAX_TEMPLATE_LENGTH = 50_000;

/** Handlebars-ish control tokens the pipeline's renderer understands. */
const CONTROL_TOKEN = /^(#if\s|\/if$|#each\s|\/each$|else$)/;

export interface TemplateValidation {
  /** Referenced but not declared — blocks a save, since it will render as nothing. */
  unknown: string[];
  /** Declared but never referenced — worth surfacing, not worth blocking. */
  unused: string[];
}

/**
 * Every `{{token}}` in the content, in first-appearance order, excluding control tokens.
 *
 * Conditionals name a variable too (`{{#if businessDomain}}`), so the name inside is
 * collected: a conditional on a misspelled variable is silently always-false, which is the
 * same class of bug with a quieter failure.
 */
export function referencedVariables(content: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();

  for (const match of content.matchAll(/\{\{([^}]+)\}\}/g)) {
    const raw = match[1].trim();

    let name = raw;
    if (CONTROL_TOKEN.test(raw)) {
      // `#if businessDomain` → businessDomain; `/if` and `else` name nothing.
      const parts = raw.split(/\s+/);
      if (parts.length < 2) continue;
      name = parts[1];
    }

    if (!name || seen.has(name)) continue;
    seen.add(name);
    found.push(name);
  }

  return found;
}

/** Compare content against the step's declared variables. */
export function validateTemplateContent(
  content: string,
  declared: ReadonlyArray<{ name: string }>,
): TemplateValidation {
  const declaredNames = new Set(declared.map((v) => v.name));
  const referenced = referencedVariables(content);
  const referencedSet = new Set(referenced);

  return {
    unknown: referenced.filter((name) => !declaredNames.has(name)),
    unused: declared.map((v) => v.name).filter((name) => !referencedSet.has(name)),
  };
}

/**
 * `{{#if x}}` / `{{/if}}` problems, the way the renderer reads them. It closes each block at the
 * first `{{/if}}`, so a block inside a block, or a stray tag, renders as visible `{{...}}` text.
 */
export function conditionalProblems(content: string): string[] {
  const problems: string[] = [];
  let open = 0;
  for (const match of content.matchAll(/\{\{\s*(#if\s[^}]*|\/if)\s*\}\}/g)) {
    if (match[1] === '/if') {
      if (open === 0) {
        problems.push('There is a {{/if}} with no {{#if ...}} before it.');
        continue;
      }
      open--;
    } else {
      if (open > 0) problems.push('An {{#if ...}} block inside another one is not supported.');
      open++;
    }
  }
  if (open > 0) problems.push('An {{#if ...}} block is never closed with {{/if}}.');
  return [...new Set(problems)];
}

/**
 * `{{...}}` text the renderer would leave in the prompt as it is: it only fills `{{name}}`
 * (no spaces), and understands only `{{#if name}}` and `{{/if}}`.
 */
export function malformedPlaceholders(content: string): string[] {
  const bad: string[] = [];
  for (const match of content.matchAll(/\{\{([^}]*)\}\}/g)) {
    if (!/^((?!else$)\w+|#if\s+\w+|\/if)$/.test(match[1])) bad.push(match[0]);
  }
  return [...new Set(bad)];
}

/**
 * Variables a template must use for its step to work, that it does not. A use inside an
 * `{{#if}}` block does not count: the block is dropped when its condition is empty, and the
 * step would run without the variable. The exception is a block that checks the variable itself
 * (`{{#if x}}...{{x}}...{{/if}}`): it is dropped only when `x` is empty, so there is nothing to lose.
 */
export function missingRequired(content: string, required: readonly string[]): string[] {
  const used = new Set<string>();
  const add = (text: string, only?: string) => {
    for (const m of text.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) if (only === undefined || m[1] === only) used.add(m[1]);
  };
  let outside = '';
  let last = 0;
  for (const block of content.matchAll(/\{\{\s*#if\s+(\w+)\s*\}\}([\s\S]*?)(?:\{\{\s*\/if\s*\}\}|$)/g)) {
    outside += content.slice(last, block.index);
    add(block[2], block[1]);
    last = block.index + block[0].length;
  }
  add(outside + content.slice(last));
  return required.filter((name) => !used.has(name));
}
