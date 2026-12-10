// src/shared/test/prompt-template-resolver-stub.ts

/**
 * For unit tests about something other than prompt templates: no template is stored, so the
 * summary and query-understanding paths use their shipped default without asking the database
 * (the real resolver would try to connect and hang where no database is running):
 *
 *   vi.mock('@/features/prompt-templates/prompt-template.resolver', async () => (await import('@/shared/test/prompt-template-resolver-stub')).promptTemplateResolver);
 *
 * Template storage and resolution are tested against a real database in features/prompt-templates/*.test.ts.
 */

export const promptTemplateResolver = {
  resolveTemplate: async () => null,
};
