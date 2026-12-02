CREATE TABLE `identity_region` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`manager_user_id` text,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`manager_user_id`) REFERENCES `identity_user`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `identity_region_name_unique` ON `identity_region` (`name`);--> statement-breakpoint
CREATE INDEX `identity_region_manager_idx` ON `identity_region` (`manager_user_id`);--> statement-breakpoint
CREATE TABLE `identity_region_branch` (
	`region_id` text NOT NULL,
	`branch_id` text NOT NULL,
	PRIMARY KEY(`region_id`, `branch_id`),
	FOREIGN KEY (`region_id`) REFERENCES `identity_region`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`branch_id`) REFERENCES `identity_branch`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `identity_region_branch_branch_idx` ON `identity_region_branch` (`branch_id`);