// src/features/mcp/mcp-setup.ts

/**
 * What the admin page shows for connecting an AI app to an experience: its MCP address and
 * the steps for each app. Plain data and strings, safe to import from client code.
 */

/** The address of an experience's MCP endpoint, for an origin such as https://interakt.example */
export function mcpUrl(origin: string, slug: string): string {
  return `${origin.replace(/\/+$/, '')}/api/v1/mcp/${encodeURIComponent(slug)}`;
}

export interface McpSetupGuide {
  app: string;
  /** Numbered steps, in the app's own words */
  steps: string[];
  /** Something to copy: a command or a config file */
  code?: string;
}

/** A short name for the app's server list: letters, digits and dashes. */
function serverName(slug: string): string {
  return slug.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'interakt-search';
}

export function setupGuides(slug: string, url: string): McpSetupGuide[] {
  const name = serverName(slug);
  return [
    {
      app: 'Claude',
      steps: [
        'Open Settings, then Connectors.',
        'Choose Add custom connector.',
        'Paste the address above and save. No sign-in is needed.',
      ],
    },
    {
      app: 'ChatGPT',
      steps: [
        'Turn on developer mode in Settings, under Apps.',
        'Add an MCP server and paste the address above.',
        'Choose No authentication and save.',
      ],
    },
    {
      app: 'Claude Code',
      steps: ['Run this command in your terminal.'],
      code: `claude mcp add --transport http ${name} ${url}`,
    },
    {
      app: 'Cursor',
      steps: ['Add this to your mcp.json file.'],
      code: JSON.stringify({ mcpServers: { [name]: { url } } }, null, 2),
    },
  ];
}
