DROP INDEX "pt_step_version_idx";--> statement-breakpoint
ALTER TABLE "ai_experience_prompt_overrides" ADD COLUMN "updated_by" uuid;--> statement-breakpoint
ALTER TABLE "prompt_templates" ADD COLUMN "promoted_by" uuid;--> statement-breakpoint
ALTER TABLE "prompt_templates" ADD COLUMN "promoted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "prompt_templates" ADD CONSTRAINT "prompt_templates_promoted_by_user_id_fk" FOREIGN KEY ("promoted_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Clean up before the new unique indexes, so this applies to data that already exists.
-- 1. More than one system default for a step: the most recently updated stays the default.
UPDATE "prompt_templates" SET "is_system_default" = false
WHERE "is_system_default"
  AND id NOT IN (
    SELECT DISTINCT ON (step) id FROM "prompt_templates"
    WHERE "is_system_default"
    ORDER BY step, "updated_at" DESC, "created_at" DESC, id
  );--> statement-breakpoint
-- 2. A default with a newer shipped version (one the seeder made, created_by null) can only be
--    there because a person rolled back to it: the seeder always makes its newest version the
--    default. Rollbacks before this migration recorded nobody, so mark them as chosen; the seeder
--    leaves rows with promoted_at set alone. A newer version a person saved but never made live
--    says nothing about the default, so it doesn't count. Runs before step 3, so a row that was
--    only renumbered there doesn't count as newer either.
UPDATE "prompt_templates" p SET "promoted_at" = p."updated_at"
WHERE p."is_system_default"
  AND p."promoted_at" IS NULL
  AND EXISTS (
    SELECT 1 FROM "prompt_templates" q
    WHERE q."step" = p."step" AND q."version" > p."version" AND q."created_by" IS NULL
  );--> statement-breakpoint
-- 3. Two rows with the same (step, version): the oldest keeps its number, the others are
--    numbered after the step's highest, oldest first.
WITH ranked AS (
  SELECT id, step, ROW_NUMBER() OVER (PARTITION BY step, version ORDER BY created_at, id) AS rn
  FROM "prompt_templates"
), extra AS (
  SELECT id, step, ROW_NUMBER() OVER (PARTITION BY step ORDER BY created_at, id) AS k
  FROM "prompt_templates"
  WHERE id IN (SELECT id FROM ranked WHERE rn > 1)
), tops AS (
  SELECT step, MAX(version) AS top FROM "prompt_templates" GROUP BY step
)
UPDATE "prompt_templates" p
SET "version" = tops.top + extra.k
FROM extra JOIN tops ON tops.step = extra.step
WHERE p.id = extra.id;--> statement-breakpoint
CREATE UNIQUE INDEX "pt_step_version_unique" ON "prompt_templates" USING btree ("step","version");--> statement-breakpoint
CREATE UNIQUE INDEX "pt_one_default_per_step" ON "prompt_templates" USING btree ("step") WHERE "prompt_templates"."is_system_default";