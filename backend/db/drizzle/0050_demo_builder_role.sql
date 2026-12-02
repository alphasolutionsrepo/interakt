ALTER TABLE "secrets" ADD COLUMN "usable_for_demos" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- The Demo builder role: builds search demos, and can use stored keys that an Admin marked for demo use
-- (never sees them). Permissions equal DEMO_BUILDER_DEFAULT_PERMISSIONS in src/features/access/permissions.ts
-- (a test checks this). No conflict target: a role already named "Demo builder" is left as it is.
INSERT INTO "roles" ("id", "name", "description", "permissions", "is_built_in") VALUES
	('00000000-0000-4000-8000-000000000004', 'Demo builder', 'Builds search demos: indexes, documents, data sources, search experiences and tests; can use keys marked for demos by name, never sees them.',
		ARRAY['search-indexes:edit','documents:edit','data-sources:edit','search-experiences:edit','playground:use','secrets:use'], false)
ON CONFLICT DO NOTHING;
