import { eq, desc, asc, and, count, type SQL } from 'drizzle-orm';
import { dataSources } from '@/db/schema';
import { db } from '@/db/index';
import { containsAnyCase } from '@/shared/utils/like-pattern';
import { createLogger } from '@/shared/logger/logger';
import type { ListDataSourcesQuery } from './data-source.validation';
import type { DataSourceSchema, NewDataSource } from '@/db/schema/data-sources.schema';

const logger = createLogger('data-source-repository');

// ============================================================================
// DATA SOURCE CRUD
// ============================================================================

export async function getDataSourceById(id: string) {
  try {
    const result = await db.query.dataSources.findFirst({
      where: eq(dataSources.id, id),
    });
    return result ?? null;
  } catch (error) {
    logger.error('Failed to get data source by id', error as Error, { id });
    throw error;
  }
}

/**
 * All data sources backed by a given search index.
 *
 * Used to refresh their denormalized field snapshot when the index's fields
 * change.
 */
export async function getDataSourcesBySearchIndexId(searchIndexId: string) {
  try {
    return await db.query.dataSources.findMany({
      where: eq(dataSources.searchIndexId, searchIndexId),
    });
  } catch (error) {
    logger.error('Failed to get data sources by search index id', error as Error, {
      searchIndexId,
    });
    throw error;
  }
}

export async function getDataSourceBySlug(slug: string) {
  try {
    const result = await db.query.dataSources.findFirst({
      where: eq(dataSources.slug, slug),
    });
    return result ?? null;
  } catch (error) {
    logger.error('Failed to get data source by slug', error as Error, { slug });
    throw error;
  }
}

export async function listDataSources(query: ListDataSourcesQuery) {
  try {
    const conditions: SQL[] = [];

    if (query.isActive !== undefined) {
      conditions.push(eq(dataSources.isActive, query.isActive));
    }
    if (query.type) {
      conditions.push(eq(dataSources.type, query.type));
    }
    if (query.status) {
      conditions.push(eq(dataSources.status, query.status));
    }
    if (query.search) {
      conditions.push(containsAnyCase(dataSources.name, query.search));
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const sortColumn = query.sortBy === 'name'
      ? dataSources.name
      : query.sortBy === 'type'
        ? dataSources.type
        : dataSources.createdAt;

    const orderBy = query.sortOrder === 'asc' ? asc(sortColumn) : desc(sortColumn);

    const offset = (query.page - 1) * query.pageSize;

    const [items, [{ total }]] = await Promise.all([
      db.query.dataSources.findMany({
        where,
        orderBy,
        limit: query.pageSize,
        offset,
      }),
      db.select({ total: count() }).from(dataSources).where(where),
    ]);

    return {
      items,
      total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.ceil(total / query.pageSize),
    };
  } catch (error) {
    logger.error('Failed to list data sources', error as Error);
    throw error;
  }
}

export async function createDataSource(data: NewDataSource) {
  try {
    const [created] = await db.insert(dataSources).values(data).returning();
    return created;
  } catch (error) {
    logger.error('Failed to create data source', error as Error);
    throw error;
  }
}

export async function updateDataSource(id: string, data: Partial<NewDataSource>) {
  try {
    const [updated] = await db
      .update(dataSources)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(dataSources.id, id))
      .returning();
    return updated ?? null;
  } catch (error) {
    logger.error('Failed to update data source', error as Error, { id });
    throw error;
  }
}

/**
 * Change a data source's schema under a row lock: the schema is read, `change` returns the
 * schema to store (or null for no change), and it is written, all in one transaction that
 * holds the data source row (SELECT ... FOR UPDATE). Two of these on one data source run one
 * after the other, each seeing the other's result, so neither loses an update; a plain
 * `updateDataSource` still can, so only partial changes made from a read need this.
 *
 * @param change - gets the stored schema (null when there is none yet)
 * @returns whether the schema was written (false: no such source or no change)
 */
export async function updateSchemaLocked(
  id: string,
  change: (schema: DataSourceSchema | null) => DataSourceSchema | null,
): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx.select().from(dataSources).where(eq(dataSources.id, id)).for('update');
      if (!row) return false;
      const next = change((row.schema as DataSourceSchema | null) ?? null);
      if (!next) return false;
      await tx.update(dataSources).set({ schema: next as never, updatedAt: new Date() }).where(eq(dataSources.id, id));
      return true;
    });
  } catch (error) {
    logger.error('Failed to update data source schema', error as Error, { id });
    throw error;
  }
}

export async function deleteDataSource(id: string) {
  try {
    const [deleted] = await db
      .delete(dataSources)
      .where(eq(dataSources.id, id))
      .returning();
    return deleted ?? null;
  } catch (error) {
    logger.error('Failed to delete data source', error as Error, { id });
    throw error;
  }
}

export async function isSlugAvailable(slug: string, excludeId?: string) {
  try {
    const existing = await db.query.dataSources.findFirst({
      where: eq(dataSources.slug, slug),
      columns: { id: true },
    });
    if (!existing) return true;
    return excludeId ? existing.id === excludeId : false;
  } catch (error) {
    logger.error('Failed to check slug availability', error as Error, { slug });
    throw error;
  }
}
