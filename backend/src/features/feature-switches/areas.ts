// src/features/feature-switches/areas.ts

/**
 * The feature switches: the areas of Interakt an installation can turn off. One catalogue,
 * the only owner of area ids. The route table (route-areas.ts), the server check (gate.ts),
 * the settings API and later the admin UI all read it. Safe to import from client code.
 *
 * Areas are grouped by what someone uses, not by permissions (tools:* also covers MCP,
 * prompts:* the knowledge base, playground:use every Test button), so they are their own
 * dimension. Everything not listed here is always on: AI providers, data sources, users and
 * roles, settings, jobs, health and the docs pages.
 *
 * Turning an area off hides it and refuses its routes; its data is kept, so turning it back
 * on restores everything as it was.
 */

export const AREAS = [
  {
    id: 'search',
    label: 'Search',
    description: 'Search experiences, public search, autocomplete, documents and the search widget.',
  },
  {
    id: 'ai-summaries',
    label: 'AI summaries',
    description: 'Summaries and query understanding on search experiences, and the summarize routes.',
    needsAnyOf: ['search'],
  },
  {
    id: 'ai-apps',
    label: 'AI apps (MCP)',
    description: 'Letting AI apps such as Claude and ChatGPT search a search experience over MCP, and the MCP address of each experience.',
    needsAnyOf: ['search'],
  },
  {
    id: 'chat',
    label: 'Chat',
    description: 'Chat experiences and the chat widget, with tools, MCP connections, prompt templates, making user memories and the knowledge base. Stored memories stay reachable for an Admin.',
  },
  {
    id: 'managed-indexes',
    label: 'Managed indexes',
    description: 'Indexes Interakt hosts, their documents and uploads, ingestion keys, domain knowledge and the search provider health.',
  },
  {
    id: 'analytics',
    label: 'Analytics',
    description: 'Analytics pages, Ask, traces and the nightly insights job.',
  },
  {
    id: 'playground',
    label: 'Playground',
    description: 'The Test pages and every Test button elsewhere.',
    needsAnyOf: ['search', 'chat'],
  },
  {
    id: 'ai-apps-admin',
    label: 'AI apps: admin access',
    description: 'Lets people connect Claude, ChatGPT and other AI apps to Interakt as themselves, to see and set up indexes, experiences and data sources within their role. Each person manages their connections under Connected AI apps in their user menu; user managers see those of the people they manage on the Users page. Switching it off stops sign-in and the admin address but leaves the apps already connected listed and removable. Off until an Admin turns it on.',
    defaultOff: true,
  },
  {
    id: 'help-assistant',
    label: 'Help assistant',
    description: 'The Help drawer (docs search and Ask), its setup and the docs build at start-up. Keeps working when Chat is off.',
  },
] as const satisfies ReadonlyArray<{ id: string; label: string; description: string; needsAnyOf?: readonly string[]; defaultOff?: true }>;

export type Area = (typeof AREAS)[number]['id'];

export const AREA_IDS: readonly Area[] = AREAS.map((a) => a.id);

export function isArea(value: unknown): value is Area {
  return typeof value === 'string' && (AREA_IDS as readonly string[]).includes(value);
}

/**
 * The areas that are off until an Admin turns them on (new capabilities that must not change an
 * existing installation). Everything else is on until switched off.
 */
export const DEFAULT_OFF_AREAS: readonly Area[] = AREAS.flatMap((a) => ('defaultOff' in a ? [a.id] : []));

/** The areas of which at least one must be on for this one to work (none: it stands alone). */
export function needsOf(area: Area): readonly Area[] {
  const entry = AREAS.find((a) => a.id === area);
  return entry && 'needsAnyOf' in entry ? entry.needsAnyOf : [];
}

/** The area an experience of each type belongs to (chat experiences need Chat, search ones Search). */
export const EXPERIENCE_TYPE_AREA: Record<'ai' | 'search', Area> = { ai: 'chat', search: 'search' };

/** What a request to a turned-off area is told (404, so a widget treats the area as absent). */
export const TURNED_OFF_MESSAGE = 'This feature is turned off for this installation.';
export const TURNED_OFF_CODE = 'FEATURE_OFF';

/** What the admin is told about an area the deployment settings turn off. */
export const PINNED_OFF_MESSAGE = 'Turned off for this installation by its deployment settings.';

/** The deployment setting that turns areas off for good: INTERAKT_FEATURES_OFF=chat,analytics */
export const FEATURES_OFF_ENV = 'INTERAKT_FEATURES_OFF';
