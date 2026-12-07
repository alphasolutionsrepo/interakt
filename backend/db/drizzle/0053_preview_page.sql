ALTER TABLE "search_experiences" ADD COLUMN "preview_token" text;--> statement-breakpoint
ALTER TABLE "search_experiences" ADD COLUMN "preview_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ai_experiences" ADD COLUMN "preview_token" text;--> statement-breakpoint
ALTER TABLE "ai_experiences" ADD COLUMN "preview_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "search_experiences" ADD CONSTRAINT "search_experiences_preview_token_unique" UNIQUE("preview_token");--> statement-breakpoint
ALTER TABLE "ai_experiences" ADD CONSTRAINT "ai_experiences_preview_token_unique" UNIQUE("preview_token");