// src/features/tools/data-source-tools.ts

/**
 * Giving a data source its tools, for the callers that set one up without the admin screens (the
 * demo seeder, the chat tool of the admin MCP endpoint): the same steps the admin takes, in one
 * place. Reading the fields first makes the tool descriptions say what the data holds; a data
 * source whose check fails still gets its tools.
 */

import 'server-only';


import { generateToolName, type DataSourceType } from './tools.registry';
import { createToolsForDataSource, getToolsByDataSourceId, missingOperations, splitReadyToAssign, updateTool } from './tools.service';
import type { Tool } from './tools.types';

import type { ToolDisplayConfig } from '@/db/schema/tools.schema';
import { getDataSourcesBySearchIndexId } from '@/features/data-source/data-source.repository';
import { getDataSourceById, performHealthCheck } from '@/features/data-source/data-source.service';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('data-source-tools');

/** The tools a data source has now, and those among them this call made */
export type DataSourceTools = { created: Tool[]; all: Tool[] };

/**
 * Checks the data source (a managed index is read from the database only; a failure is logged
 * and not fatal), reads its fields again, and makes the tools it does not have yet. Tools it
 * already has are kept as they are.
 */
export async function ensureToolsForDataSource(dataSourceId: string, userId: string): Promise<DataSourceTools> {
  try {
    await performHealthCheck(dataSourceId);
  } catch (error) {
    logger.warn('Data source health check failed (non-fatal)', { dataSourceId, error: error instanceof Error ? error.message : String(error) });
  }
  const dataSource = await getDataSourceById(dataSourceId);
  if (!dataSource) throw new Error(`Data source "${dataSourceId}" not found`);
  const created = await createToolsForDataSource(dataSource.id, dataSource.name, dataSource.slug, dataSource.type as DataSourceType, dataSource.schema ?? null, userId);
  logger.info('Ensured tools for data source', { dataSourceId, made: created.length });
  return { created, all: await getToolsByDataSourceId(dataSourceId) };
}

/**
 * What ensureToolsForDataSource would do, without doing it: the names of the tools it would make
 * (one for each operation no active tool covers, so a switched-off tool is made again), and of the
 * active tools already there, those an experience can use now (`uses`) and the reason for each
 * that isn't set up yet (`notReady`, the same check as when it is added). A data source not made
 * yet (no id) has no tools.
 */
export async function plannedToolsFor(dataSource: { id?: string; name: string; type: DataSourceType }): Promise<{ adds: string[]; uses: string[]; notReady: string[] }> {
  const existing = dataSource.id ? await getToolsByDataSourceId(dataSource.id) : [];
  // Only active tools, as the real call keeps (the lookup already returns only those; kept explicit so the two cannot drift)
  const { ready, notReady } = await splitReadyToAssign(existing.filter((t) => t.isActive));
  return {
    adds: missingOperations(dataSource.type, existing).map((capability) => generateToolName(dataSource.name, capability.operation)),
    uses: ready.map((t) => t.name),
    notReady,
  };
}

/** The data source an index already has that a chat can use: the first active one that is not part of the built-in help */
export async function indexDataSourceFor(searchIndexId: string) {
  const sources = await getDataSourcesBySearchIndexId(searchIndexId);
  return sources.find((s) => s.isActive && !s.isBuiltIn) ?? null;
}

/** The tools whose results are shown as cards and grids: what a search or a lookup returns */
const RESULT_OPERATIONS = new Set(['search', 'lookup']);

/**
 * Gives the result-returning tools (search, Find Record) a display config, so chat shows visual
 * presets instead of always plain text. Set on each tool itself, so a later call also heals
 * tools made before it existed. Returns the tools as they are afterwards.
 */
export async function applyResultDisplay(dataSourceId: string, tools: Tool[], displayConfig: ToolDisplayConfig, userId: string): Promise<Tool[]> {
  const targets = tools.filter((t) => t.operation && RESULT_OPERATIONS.has(t.operation));
  if (targets.length === 0) return tools;
  for (const tool of targets) await updateTool(tool.id, { displayConfig }, userId);
  logger.info('Applied tool display config', { tools: targets.map((t) => t.slug) });
  return getToolsByDataSourceId(dataSourceId);
}
