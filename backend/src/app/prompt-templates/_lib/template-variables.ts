// app/prompt-templates/_lib/template-variables.ts

/**
 * The editor's checks on template text. The rules live in the feature (the server applies the
 * same ones when a version is saved); this keeps the editor's import path.
 */

export {
  referencedVariables,
  validateTemplateContent,
  MAX_TEMPLATE_LENGTH,
} from '@/features/prompt-templates/prompt-template.syntax';
