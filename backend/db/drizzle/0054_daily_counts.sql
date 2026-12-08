CREATE TABLE "daily_counts" (
	"scope" text NOT NULL,
	"day" date NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "daily_counts_scope_day_pk" PRIMARY KEY("scope","day")
);
