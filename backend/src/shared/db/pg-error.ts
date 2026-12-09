// src/shared/db/pg-error.ts

/** Postgres error codes this app checks for */
export const PG_UNIQUE_VIOLATION = '23505';
export const PG_FOREIGN_KEY_VIOLATION = '23503';

/** The Postgres error code of a failed query (drizzle may wrap the driver's error as its cause). */
export function pgCode(error: unknown): string | undefined {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.code ?? e?.cause?.code;
  return typeof code === 'string' ? code : undefined;
}

/** The name of the constraint a failed query broke (drizzle may wrap the driver's error as its cause). */
export function pgConstraint(error: unknown): string | undefined {
  const e = error as { constraint?: unknown; constraint_name?: unknown; cause?: { constraint?: unknown; constraint_name?: unknown } } | null;
  const name = e?.constraint ?? e?.constraint_name ?? e?.cause?.constraint ?? e?.cause?.constraint_name;
  return typeof name === 'string' ? name : undefined;
}
