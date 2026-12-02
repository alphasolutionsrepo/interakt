CREATE TABLE "demo_items" (
	"kind" text NOT NULL,
	"item_id" uuid NOT NULL,
	"demo_name" text NOT NULL,
	"user_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"grant_id" text,
	"app_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "demo_items_kind_item_id_pk" PRIMARY KEY("kind","item_id")
);
--> statement-breakpoint
CREATE INDEX "demo_items_user_created_idx" ON "demo_items" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "demo_items_demo_name_idx" ON "demo_items" USING btree ("demo_name");