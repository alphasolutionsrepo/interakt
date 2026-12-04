-- The Demo builder role can also build chat demos: it gains ai-experiences:edit and tools:edit.
-- Only a role that still holds exactly the six permissions 0050 gave it (in any order) is changed;
-- one that was edited by hand is left as it is. The description is replaced only if it is still
-- 0050's text. Permissions equal DEMO_BUILDER_DEFAULT_PERMISSIONS in src/features/access/permissions.ts
-- (a test checks this).
UPDATE "roles"
SET "permissions" = ARRAY['search-indexes:edit','documents:edit','data-sources:edit','search-experiences:edit','playground:use','secrets:use','ai-experiences:edit','tools:edit'],
	"description" = CASE
		WHEN "description" = 'Builds search demos: indexes, documents, data sources, search experiences and tests; can use keys marked for demos by name, never sees them.'
		THEN 'Builds search and chat demos: indexes, documents, data sources, search and chat experiences with their tools, and tests; can use keys marked for demos by name, never sees them.'
		ELSE "description"
	END
WHERE "id" = '00000000-0000-4000-8000-000000000004'
	AND "permissions" @> ARRAY['search-indexes:edit','documents:edit','data-sources:edit','search-experiences:edit','playground:use','secrets:use']::text[]
	AND "permissions" <@ ARRAY['search-indexes:edit','documents:edit','data-sources:edit','search-experiences:edit','playground:use','secrets:use']::text[];
