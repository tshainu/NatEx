CREATE TABLE `parcels_parcel_transfer` (
	`id` text PRIMARY KEY NOT NULL,
	`parcel_id` text NOT NULL,
	`awb` text NOT NULL,
	`source_hub_id` text NOT NULL,
	`destination_hub_id` text NOT NULL,
	`reason` text NOT NULL,
	`requested_by_id` text NOT NULL,
	`requested_by_name` text NOT NULL,
	`requested_by_role` text NOT NULL,
	`requested_at` integer NOT NULL,
	`completed_at` integer,
	`completed_by_id` text,
	`completed_by_name` text
);
--> statement-breakpoint
CREATE INDEX `parcels_transfer_parcel_idx` ON `parcels_parcel_transfer` (`parcel_id`,`completed_at`);--> statement-breakpoint
CREATE INDEX `parcels_transfer_destination_idx` ON `parcels_parcel_transfer` (`destination_hub_id`,`completed_at`);
