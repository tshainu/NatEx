CREATE TABLE `sms_platform_audience_rule` (
	`id` text PRIMARY KEY NOT NULL,
	`category` text NOT NULL,
	`audience` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`filters_json` text DEFAULT '{}' NOT NULL,
	`updated_by_id` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`updated_by_id`) REFERENCES `identity_user`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sms_platform_audience_rule_uq` ON `sms_platform_audience_rule` (`category`,`audience`);--> statement-breakpoint
CREATE TABLE `sms_platform_balance` (
	`id` text PRIMARY KEY NOT NULL,
	`balance` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by_id` text,
	FOREIGN KEY (`updated_by_id`) REFERENCES `identity_user`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `sms_platform_birthday_run` (
	`id` text PRIMARY KEY NOT NULL,
	`run_date` text NOT NULL,
	`audience` text NOT NULL,
	`target_key` text NOT NULL,
	`phone` text NOT NULL,
	`state` text DEFAULT 'queued' NOT NULL,
	`campaign_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sms_platform_birthday_dedupe_uq` ON `sms_platform_birthday_run` (`run_date`,`audience`,`target_key`);--> statement-breakpoint
CREATE INDEX `sms_platform_birthday_run_date_idx` ON `sms_platform_birthday_run` (`run_date`);--> statement-breakpoint
CREATE TABLE `sms_platform_birthday_setting` (
	`id` text PRIMARY KEY NOT NULL,
	`audience` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`template_id` text,
	`updated_by_id` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`template_id`) REFERENCES `sms_platform_template`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`updated_by_id`) REFERENCES `identity_user`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sms_platform_birthday_setting_audience_unique` ON `sms_platform_birthday_setting` (`audience`);--> statement-breakpoint
CREATE TABLE `sms_platform_campaign` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`source` text NOT NULL,
	`message` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`recipient_count` integer DEFAULT 0 NOT NULL,
	`sent_count` integer DEFAULT 0 NOT NULL,
	`failed_count` integer DEFAULT 0 NOT NULL,
	`created_by_id` text NOT NULL,
	`created_by_name` text NOT NULL,
	`created_at` integer NOT NULL,
	`completed_at` integer,
	FOREIGN KEY (`created_by_id`) REFERENCES `identity_user`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `sms_platform_campaign_created_idx` ON `sms_platform_campaign` (`created_at`);--> statement-breakpoint
CREATE INDEX `sms_platform_campaign_creator_idx` ON `sms_platform_campaign` (`created_by_id`);--> statement-breakpoint
CREATE TABLE `sms_platform_ledger` (
	`id` text PRIMARY KEY NOT NULL,
	`delta` integer NOT NULL,
	`balance_after` integer NOT NULL,
	`reason` text NOT NULL,
	`actor_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`actor_id`) REFERENCES `identity_user`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `sms_platform_ledger_created_idx` ON `sms_platform_ledger` (`created_at`);--> statement-breakpoint
CREATE TABLE `sms_platform_recipient` (
	`id` text PRIMARY KEY NOT NULL,
	`campaign_id` text NOT NULL,
	`phone` text NOT NULL,
	`display_name` text,
	`state` text DEFAULT 'queued' NOT NULL,
	`sms_log_id` text,
	`reason` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`campaign_id`) REFERENCES `sms_platform_campaign`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sms_platform_recipient_campaign_phone_uq` ON `sms_platform_recipient` (`campaign_id`,`phone`);--> statement-breakpoint
CREATE INDEX `sms_platform_recipient_campaign_idx` ON `sms_platform_recipient` (`campaign_id`);--> statement-breakpoint
CREATE TABLE `sms_platform_template` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`category` text DEFAULT 'broadcast' NOT NULL,
	`body` text NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`updated_by_id` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`updated_by_id`) REFERENCES `identity_user`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `sms_platform_template_category_idx` ON `sms_platform_template` (`category`);--> statement-breakpoint
ALTER TABLE `merchants_merchant` ADD `birthday` text;