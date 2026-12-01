CREATE SCHEMA "wayback";
--> statement-breakpoint
CREATE TYPE "wayback"."ai_status" AS ENUM('pending', 'succeeded', 'failed', 'skipped');--> statement-breakpoint
CREATE TYPE "wayback"."request_origin" AS ENUM('api', 'mcp');--> statement-breakpoint
CREATE TYPE "wayback"."request_status" AS ENUM('pending', 'succeeded', 'failed');--> statement-breakpoint
CREATE TABLE "wayback"."requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"origin" "wayback"."request_origin" NOT NULL,
	"operation" text NOT NULL,
	"search_term" text,
	"status" "wayback"."request_status" DEFAULT 'pending' NOT NULL,
	"error" text,
	"ts" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp (3) with time zone,
	CONSTRAINT "requests_operation_not_blank" CHECK (btrim("wayback"."requests"."operation") <> ''),
	CONSTRAINT "requests_search_term_not_blank" CHECK ("wayback"."requests"."search_term" is null or btrim("wayback"."requests"."search_term") <> ''),
	CONSTRAINT "requests_error_iff_failed" CHECK (("wayback"."requests"."status" = 'failed') = ("wayback"."requests"."error" is not null)),
	CONSTRAINT "requests_completed_iff_terminal" CHECK (("wayback"."requests"."status" <> 'pending') = ("wayback"."requests"."completed_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "wayback"."results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"source_url" text NOT NULL,
	"snapshot_timestamp" text,
	"media_type" text NOT NULL,
	"byte_size" bigint NOT NULL,
	"sha256" text NOT NULL,
	"disk_location" text NOT NULL,
	"ai_status" "wayback"."ai_status" DEFAULT 'pending' NOT NULL,
	"ai_location" text,
	"ai_media_type" text,
	"ai_byte_size" bigint,
	"ai_sha256" text,
	"ai_error" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "results_request_ordinal_uq" UNIQUE("request_id","ordinal"),
	CONSTRAINT "results_disk_location_uq" UNIQUE("disk_location"),
	CONSTRAINT "results_ai_location_uq" UNIQUE("ai_location"),
	CONSTRAINT "results_ordinal_nonnegative" CHECK ("wayback"."results"."ordinal" >= 0),
	CONSTRAINT "results_byte_size_nonnegative" CHECK ("wayback"."results"."byte_size" >= 0),
	CONSTRAINT "results_sha256_hex" CHECK ("wayback"."results"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "results_snapshot_timestamp_format" CHECK ("wayback"."results"."snapshot_timestamp" is null or "wayback"."results"."snapshot_timestamp" ~ '^[0-9]{14}$'),
	CONSTRAINT "results_disk_location_absolute" CHECK ("wayback"."results"."disk_location" ~ '^/[^/]' and "wayback"."results"."disk_location" !~ '(^|/)[.][.](/|$)'),
	CONSTRAINT "results_ai_location_absolute" CHECK ("wayback"."results"."ai_location" is null or ("wayback"."results"."ai_location" ~ '^/[^/]' and "wayback"."results"."ai_location" !~ '(^|/)[.][.](/|$)')),
	CONSTRAINT "results_ai_copy_complete" CHECK (("wayback"."results"."ai_status" = 'succeeded') = ("wayback"."results"."ai_location" is not null) and ("wayback"."results"."ai_status" = 'succeeded') = ("wayback"."results"."ai_media_type" is not null) and ("wayback"."results"."ai_status" = 'succeeded') = ("wayback"."results"."ai_byte_size" is not null) and ("wayback"."results"."ai_status" = 'succeeded') = ("wayback"."results"."ai_sha256" is not null)),
	CONSTRAINT "results_ai_error_iff_failed" CHECK (("wayback"."results"."ai_status" = 'failed') = ("wayback"."results"."ai_error" is not null)),
	CONSTRAINT "results_ai_sha256_hex" CHECK ("wayback"."results"."ai_sha256" is null or "wayback"."results"."ai_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "results_ai_byte_size_nonnegative" CHECK ("wayback"."results"."ai_byte_size" is null or "wayback"."results"."ai_byte_size" >= 0)
);
--> statement-breakpoint
ALTER TABLE "wayback"."results" ADD CONSTRAINT "results_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "wayback"."requests"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "requests_ts_idx" ON "wayback"."requests" USING btree ("ts","id");--> statement-breakpoint
CREATE INDEX "requests_origin_ts_idx" ON "wayback"."requests" USING btree ("origin","ts","id");--> statement-breakpoint
CREATE INDEX "requests_search_term_ts_idx" ON "wayback"."requests" USING btree ("search_term","ts","id");--> statement-breakpoint
CREATE INDEX "results_ai_pending_idx" ON "wayback"."results" USING btree ("created_at") WHERE "wayback"."results"."ai_status" = 'pending';