-- D1 coordination state (src/db/d1-schema.ts, contracts.md section 1).
-- Written by hand to match the Drizzle schema: drizzle-kit could not be
-- installed under this machine's npm minimum-release-age policy. Every
-- statement is re-runnable.

CREATE TABLE IF NOT EXISTS `save_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text,
	`url` text NOT NULL,
	`options` text NOT NULL,
	`credential_source` text NOT NULL,
	`state` text NOT NULL,
	`spn2_job_id` text,
	`archived_url` text,
	`snapshot_timestamp` text,
	`error_code` text,
	`error_message` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_run_at` integer NOT NULL,
	`lease_until` integer,
	`version` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	CONSTRAINT "save_jobs_succeeded_has_url" CHECK("save_jobs"."state" <> 'succeeded' or "save_jobs"."archived_url" is not null),
	CONSTRAINT "save_jobs_error_iff_failed" CHECK(("save_jobs"."state" = 'failed') = ("save_jobs"."error_code" is not null)),
	CONSTRAINT "save_jobs_polling_has_spn2_id" CHECK("save_jobs"."state" <> 'polling' or "save_jobs"."spn2_job_id" is not null)
);
CREATE INDEX IF NOT EXISTS `save_jobs_due_idx` ON `save_jobs` (`state`,`next_run_at`);
CREATE INDEX IF NOT EXISTS `save_jobs_expires_idx` ON `save_jobs` (`expires_at`);

CREATE TABLE IF NOT EXISTS `oauth_consumed_codes` (
	`jti` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL
);
CREATE INDEX IF NOT EXISTS `oauth_consumed_codes_expires_idx` ON `oauth_consumed_codes` (`expires_at`);
