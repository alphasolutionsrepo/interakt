// src/features/prompt-templates/prompt-template.operator-chosen.ts

/**
 * Whether a person chose a system default (as opposed to it being a shipped default nobody has
 * an opinion about). The seeder only supersedes the latter; for the former it saves newer shipped
 * text beside it, and the upgrade preflight reports that.
 *
 * A person chose it when they wrote it (created_by), made it the default (promoted_by), or it was
 * made the default by someone since removed or before who-did-it was recorded (promoted_at).
 */

export function isOperatorChosen(row: { createdBy?: string | null; promotedBy?: string | null; promotedAt?: Date | null }): boolean {
  return Boolean(row.createdBy || row.promotedBy || row.promotedAt);
}
