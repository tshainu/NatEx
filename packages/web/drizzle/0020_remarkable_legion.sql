CREATE TABLE `identity_user_hub` (
	`user_id` text NOT NULL,
	`hub_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `hub_id`),
	FOREIGN KEY (`user_id`) REFERENCES `identity_user`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`hub_id`) REFERENCES `identity_branch`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `identity_user_hub_hub_idx` ON `identity_user_hub` (`hub_id`);
