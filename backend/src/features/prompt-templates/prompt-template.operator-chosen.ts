// src/features/prompt-templates/prompt-template.operator-chosen.ts

/**
 * Whether a person chose a system default (as opposed to it being a shipped default nobody has
 * an opinion about). The seeder only supersedes the latter, and the upgrade preflight reports the
 * former. One definition, in two forms that must stay equal: one for rows in memory, one for SQL.
 *
 * A person chose it when they wrote it (created_by), made it the default (promoted_by), or it was
 * made the default by someone since removed or before who-did-it was recorded (promoted_at).
 */

import { sql } from 'drizzle-orm';

export function isOperatorChosen(row: { createdBy?: string | null; promotedBy?: string | null; promotedAt?: Date | null }): boolean {
  return Boolean(row.createdBy || row.promotedBy || row.promotedAt);
}

export const OPERATOR_CHOSEN_SQL = sql.raw('(created_by IS NOT NULL OR promoted_by IS NOT NULL OR promoted_at IS NOT NULL)');
