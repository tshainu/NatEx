CREATE TABLE `shared_database_backup` (
	`id` text PRIMARY KEY NOT NULL,
	`actor_id` text NOT NULL,
	`filename` text NOT NULL,
	`status` text NOT NULL,
	`size_bytes` integer,
	`git_commit` text NOT NULL,
	`git_commit_date` text,
	`error` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `shared_database_backup_created_idx` ON `shared_database_backup` (`created_at`);