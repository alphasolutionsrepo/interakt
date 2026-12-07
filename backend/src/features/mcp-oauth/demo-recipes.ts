// src/features/mcp-oauth/demo-recipes.ts

/**
 * The demo recipes: step-by-step plans for the demos people ask an AI app for most, written once
 * here and offered two ways: the `demo_recipes` tool (the plans a person's role and the switched-on
 * areas allow, and why the others are not available) and one MCP prompt per available plan
 * (`recipe_<id>`), which an AI app shows as a ready-made starting point. Both are read-only: a
 * recipe only names the tools to call, in order, and where to ask the person; each tool still
 * checks the role, the area and the connection's write access itself. A step names only a tool
 * that exists (demo-recipes.test.ts checks every one).
 */

import 'server-only';

import type { McpServer } from '@modelcontextprotocol/server';

import { requireAll, requireArea } from './tool-guards';
import { ToolRefusal, readTool } from './tool-types';

import { AccessDeniedError } from '@/features/access/access-policy';
import type { Permission } from '@/features/access/permissions';
import type { UserAccess } from '@/features/access/user-access';
import type { Area } from '@/features/feature-switches/areas';
import { createLogger } from '@/shared/logger/logger';
import { z } from '@/shared/validation/zod';

const logger = createLogger('admin-mcp-demo-recipes');

type Step = { tool: string; do: string; ask?: string };

type Recipe = {
  id: string;
  title: string;
  summary: string;
  /** The permissions the plan's tools need together */
  needs: Permission[];
  /** The areas an Admin can switch off that the plan's tools need */
  areas: Area[];
  steps: Step[];
};

const ASK_DEMO_NAME: Step = {
  tool: 'overview',
  do: 'See what already exists, so nothing is made twice. Pass the demo name as `demo` on every tool that makes something, so clean_up_demo can remove the whole demo together.',
  ask: 'What should this demo be called?',
};

const CLEAN_UP: Step = {
  tool: 'clean_up_demo',
  do: 'When the demo is no longer needed, call it with the demo name: it lists what it would remove and what it keeps, and removes nothing until the person confirms and it is called again with the confirm value it gave (the person only says yes).',
};

export const RECIPES: Recipe[] = [
  {
    id: 'search-from-json',
    title: 'Search over a JSON file',
    summary: 'Turn sample JSON data into a search index with a search experience on top, ready to try and to share.',
    needs: ['search-indexes:edit', 'documents:edit', 'search-experiences:edit', 'playground:use'],
    areas: ['managed-indexes', 'search', 'playground'],
    steps: [
      ASK_DEMO_NAME,
      { tool: 'request_write_access', do: 'If the connection is read-only, get the code and tell the person where to enter it. Carry on once they say it is done.' },
      { tool: 'suggest_fields', do: 'Send a few sample documents to get suggested fields.', ask: 'Paste or attach the sample JSON. Which fields should people filter by, and which should results show?' },
      { tool: 'create_index', do: 'Create the index with the confirmed fields, passing the same `demo` name.', ask: 'Do these field names and types look right?' },
      { tool: 'load_documents', do: 'Load the documents (up to 500 per call). For a larger file, use make_upload_link instead.' },
      { tool: 'make_upload_link', do: 'Only for a file too large to send in a message: make the link.', ask: 'Please open this link and add the file, then tell me when it is done.' },
      { tool: 'check_index', do: 'Check the document count and how full each field is. Fix a field that reads the wrong place with change_field.' },
      { tool: 'create_search_experience', do: 'Create the search experience on the index, passing the same `demo` name.', ask: 'Should results get an AI summary? (It uses AI tokens on every search.)' },
      { tool: 'try_experience', do: 'Search to show it works.', ask: 'What would you like to search for?' },
      { tool: 'share_experience', do: 'Get the embed code, and with previewLink true a link to a preview page that shows the search working (the demo link to give the person), and the AI-app link.', ask: 'Do you want a preview page link, to show it working to others (anyone with it can use the search for 30 days), and the link to use it from an AI app?' },
      CLEAN_UP,
    ],
  },
  {
    id: 'search-on-external-index',
    title: 'Search over an index on another server',
    summary: 'Connect an Elasticsearch, Azure AI Search or Sitecore Search index that already exists, and put a search experience on it.',
    needs: ['data-sources:edit', 'playground:use', 'search-experiences:edit'],
    areas: ['search', 'playground'],
    steps: [
      ASK_DEMO_NAME,
      { tool: 'connect_external_index', do: 'Connect the index, passing the same `demo` name. The key is never sent here: it is named, and stored on the Secrets page.', ask: 'Which engine is it (Elasticsearch, Azure AI Search or Sitecore Search), what is its address and what is the index called? Please save the key on the Secrets page, marked for demo use, under a name you tell me, and say when it is done.' },
      { tool: 'create_search_experience', do: 'Create the search experience on the connected index, passing its id as externalSourceIds and the same `demo` name.', ask: 'Should results get an AI summary? (It uses AI tokens on every search.)' },
      { tool: 'try_experience', do: 'Search to show it works.', ask: 'What would you like to search for?' },
      { tool: 'share_experience', do: 'Get the embed code, and with previewLink true a link to a preview page that shows the search working (the demo link to give the person), and the AI-app link.', ask: 'Do you want a preview page link, to show it working to others (anyone with it can use the search for 30 days), and the link to use it from an AI app?' },
      CLEAN_UP,
    ],
  },
  {
    id: 'shopping-assistant',
    title: 'A chat assistant over your data',
    summary: 'Put an AI chat assistant on a JSON file or on an index that lives on another server, with search tools and card results, ready to ask a question and to share.',
    needs: ['search-indexes:edit', 'documents:edit', 'data-sources:edit', 'ai-experiences:edit', 'tools:edit', 'playground:use'],
    areas: ['managed-indexes', 'chat', 'playground'],
    steps: [
      ASK_DEMO_NAME,
      { tool: 'request_write_access', do: 'If the connection is read-only, get the code and tell the person where to enter it. Carry on once they say it is done.' },
      { tool: 'create_index', do: 'For data in a file: suggest the fields with suggest_fields, then create the index with the confirmed fields, passing the same `demo` name.', ask: 'Paste or attach the sample JSON. Do the suggested field names and types look right?' },
      { tool: 'load_documents', do: 'Load the documents (up to 500 per call; make_upload_link for a larger file) and check them with check_index.' },
      { tool: 'connect_external_index', do: 'Instead of the two steps above, for an index that lives on another server: connect it, passing the same `demo` name. The key is never sent here: it is named, and stored on the Secrets page.', ask: 'Which engine is it, what is its address and what is the index called? Please save the key on the Secrets page, marked for demo use, and say when it is done.' },
      { tool: 'create_chat_experience', do: 'Create the assistant on the index (indexIds) or the connected index (externalSourceIds), passing the same `demo` name. Its data source and tools are made for you.', ask: 'What should the assistant be called and how should it sound? Should it only talk about certain topics? Which chat model should it use (or the default)?' },
      { tool: 'try_experience', do: 'Ask the assistant a question to show it works. Every question uses AI tokens.', ask: 'What would you like to ask it?' },
      { tool: 'share_experience', do: 'Get the chat widget code and the page in Interakt where it is managed. With previewLink true it also makes a link to a preview page that shows the assistant working (the demo link to give the person).', ask: 'Do you want a preview page link, to show it working to others? (Anyone with it can chat with the assistant for 30 days, which uses AI tokens.)' },
      CLEAN_UP,
    ],
  },
];

/** The tools that take `preview`: a recipe step that makes something with one shows the plan first */
export const TOOLS_WITH_PREVIEW: readonly string[] = ['create_index', 'create_search_experience', 'create_chat_experience'];
const PLAN_FIRST = ' First call it with preview: true, show the person what it would make and what they can change, and wait for their yes.';

/** The plan as the AI app reads it: the same words for the tool's answer and the prompt */
export function renderRecipe(recipe: Recipe): string {
  const steps = recipe.steps.map((s, i) => `${i + 1}. \`${s.tool}\`: ${s.do}${TOOLS_WITH_PREVIEW.includes(s.tool) ? PLAN_FIRST : ''}${s.ask ? ` Ask the person: ${s.ask}` : ''}`);
  return `# ${recipe.title}\n\n${recipe.summary}\n\n${steps.join('\n')}`;
}

type Unavailable = { title: string; why: string; byRole: boolean };

/** Why the person cannot follow a plan now, in the words the tools themselves use, or null when they can */
async function whyNot(access: UserAccess, recipe: Recipe): Promise<Omit<Unavailable, 'title'> | null> {
  try {
    requireAll(access, ...recipe.needs);
  } catch (error) {
    if (error instanceof AccessDeniedError) return { why: error.message, byRole: true };
    throw error;
  }
  for (const area of recipe.areas) {
    try {
      await requireArea(area);
    } catch (error) {
      if (error instanceof ToolRefusal) return { why: error.message, byRole: false };
      throw error;
    }
  }
  return null;
}

/** The plans this person can follow now, and for each other plan why not */
async function recipesFor(access: UserAccess): Promise<{ available: Recipe[]; unavailable: Unavailable[] }> {
  const available: Recipe[] = [];
  const unavailable: Unavailable[] = [];
  for (const recipe of RECIPES) {
    const no = await whyNot(access, recipe);
    if (no === null) available.push(recipe);
    else unavailable.push({ title: recipe.title, ...no });
  }
  return { available, unavailable };
}

export const demoRecipesTool = readTool({
  name: 'demo_recipes',
  title: 'Demo recipes',
  description: 'The step-by-step plans for common demos (search over a JSON file, search over an index on another server) that your role and the switched-on features allow, with the tools to call in order and where to ask the person. Also offered as prompts. Start here when someone asks for a demo. Ask the person for a demo name first and pass it as `demo` on every tool that makes something, so clean_up_demo can remove the whole demo together.',
  inputSchema: z.object({}),
  async run(_input, { access }) {
    const { available, unavailable } = await recipesFor(access);
    // Nothing the role could follow is refused like any other tool the role cannot use
    if (available.length === 0 && unavailable.every((u) => u.byRole)) throw new AccessDeniedError('Your role cannot follow any demo recipe');
    return {
      data: {
        recipes: available.map((r) => ({ id: r.id, title: r.title, summary: r.summary, steps: r.steps.map((s, i) => ({ n: i + 1, tool: s.tool, do: s.do, ...(TOOLS_WITH_PREVIEW.includes(s.tool) && { first: PLAN_FIRST.trim() }), ...(s.ask && { ask: s.ask }) })) })),
        unavailable: unavailable.map(({ title, why }) => ({ title, why })),
      },
    };
  },
});

/** One MCP prompt per plan the person can follow: the plan as a message the AI app starts from */
export async function registerRecipePrompts(server: McpServer, access: UserAccess): Promise<void> {
  let available: Recipe[];
  try {
    ({ available } = await recipesFor(access));
  } catch (error) {
    // Prompts are a convenience: a failed feature-switch read must not take the tools down with them
    logger.error('Admin MCP: the demo recipe prompts could not be listed', error instanceof Error ? error : new Error(String(error)), { userId: access.userId });
    return;
  }
  for (const recipe of available) {
    server.registerPrompt(
      `recipe_${recipe.id}`,
      { title: recipe.title, description: recipe.summary },
      () => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: `${renderRecipe(recipe)}\n\nFollow these steps; ask me where a step says ask.` } }] }),
    );
  }
}
