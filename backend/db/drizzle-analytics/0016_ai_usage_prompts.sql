ALTER TABLE "ai_usage_events" ADD COLUMN "prompts" jsonb;--> statement-breakpoint
CREATE INDEX "idx_ai_usage_prompts" ON "ai_usage_events" USING gin ("prompts");