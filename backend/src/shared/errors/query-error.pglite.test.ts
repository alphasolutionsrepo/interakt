// src/shared/errors/query-error.pglite.test.ts

/**
 * A real query that fails (through the real driver and Drizzle, PGlite) leaves the values it was
 * sent out of every log line and error detail, and keeps the query.
 */

import { DrizzleQueryError, sql } from 'drizzle-orm';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { toErrorDetail } from './error-detail';

import { ServiceLogger, createPinoOptions } from '@/shared/logger/pino-logger';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

const SECRET = 'pv_9fQk2LxW7mZr4TbN8sYc1Hd6JgVa3EuO5iRp0KwXyBz';

let testDb: AppTestDb;
beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(() => testDb.close());

async function failedQuery(): Promise<Error> {
  try {
    await testDb.db.execute(sql`select * from no_such_table where token = ${SECRET}`);
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected the query to fail');
}

function capture(format: 'json' | 'pretty') {
  const lines: string[] = [];
  const pinoLogger = pino(createPinoOptions(format), { write: (line: string) => lines.push(line) });
  return { lines, logger: new ServiceLogger(pinoLogger.child({ service: 'test' })) };
}

describe('a real query that fails', () => {
  it('carries the value in its own message, as Drizzle writes it', async () => {
    const err = await failedQuery();
    expect(err).toBeInstanceOf(DrizzleQueryError);
    expect(err.message).toContain(SECRET);
  });

  for (const format of ['json', 'pretty'] as const) {
    it(`is logged (${format}) with the query and without the value, as err and as error`, async () => {
      const err = await failedQuery();
      const { lines, logger } = capture(format);
      logger.error('Lookup failed', err);
      logger.warn('Lookup failed', { error: err });
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(line).not.toContain(SECRET);
        expect(line).toContain('no_such_table');
        expect(line).toContain('params: (1 left out)');
      }
    });
  }

  it('leaves the value out of the error detail an admin is shown', async () => {
    const detail = toErrorDetail(await failedQuery());
    expect(JSON.stringify(detail)).not.toContain(SECRET);
    expect(detail.message).toContain('params: (1 left out)');
  });
});
