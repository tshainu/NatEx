CREATE TABLE `delivery_local_delivery_approval` (
	`id` text PRIMARY KEY NOT NULL,
	`runsheet_id` text NOT NULL,
	`runsheet_item_id` text NOT NULL,
	`parcel_id` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`requested_by_id` text NOT NULL,
	`requested_by_name` text NOT NULL,
	`requested_at` integer NOT NULL,
	`decided_by_id` text,
	`decided_by_name` text,
	`decided_at` integer,
	`decision_reason` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `delivery_local_approval_item_unique` ON `delivery_local_delivery_approval` (`runsheet_item_id`);--> statement-breakpoint
CREATE INDEX `delivery_local_approval_status_idx` ON `delivery_local_delivery_approval` (`status`);--> statement-breakpoint
CREATE INDEX `delivery_local_approval_runsheet_idx` ON `delivery_local_delivery_approval` (`runsheet_id`);--> statement-breakpoint
CREATE INDEX `delivery_local_approval_branch_idx` ON `delivery_local_delivery_approval` (`parcel_id`);--> statement-breakpoint
CREATE TABLE `rider_open_ride` (
	`id` text PRIMARY KEY NOT NULL,
	`rider_id` text NOT NULL,
	`rider_name` text NOT NULL,
	`branch_id` text NOT NULL,
	`hub_id` text NOT NULL,
	`ride_type` text NOT NULL,
	`reason` text,
	`place` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`started_at` integer NOT NULL,
	`start_lat_e6` integer,
	`start_lng_e6` integer,
	`ended_at` integer,
	`end_lat_e6` integer,
	`end_lng_e6` integer,
	`ended_by_id` text,
	`ended_by_name` text,
	`client_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `rider_open_ride_rider_date_idx` ON `rider_open_ride` (`rider_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `rider_open_ride_branch_date_idx` ON `rider_open_ride` (`branch_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `rider_open_ride_status_idx` ON `rider_open_ride` (`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `rider_open_ride_one_active_idx` ON `rider_open_ride` (`rider_id`) WHERE "rider_open_ride"."status" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX `rider_open_ride_client_unique` ON `rider_open_ride` (`rider_id`,`client_id`) WHERE "rider_open_ride"."client_id" IS NOT NULL;