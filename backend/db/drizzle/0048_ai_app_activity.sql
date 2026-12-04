CREATE TABLE "ai_app_activity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"user_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"grant_id" text,
	"app_name" text NOT NULL,
	"tool" text NOT NULL,
	"outcome" text NOT NULL,
	"summary" text NOT NULL,
	"target" jsonb
);
--> statement-breakpoint
CREATE INDEX "ai_app_activity_grant_created_idx" ON "ai_app_activity" USING btree ("grant_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_app_activity_created_at_idx" ON "ai_app_activity" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "ai_app_activity_user_created_idx" ON "ai_app_activity" USING btree ("user_id","created_at");