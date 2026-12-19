CREATE TABLE `delivery_runsheet_transfer` (
  `id` text PRIMARY KEY NOT NULL,
  `parcel_id` text NOT NULL,
  `awb` text NOT NULL,
  `source_runsheet_id` text NOT NULL,
  `source_runsheet_item_id` text NOT NULL,
  `target_runsheet_id` text NOT NULL,
  `target_runsheet_item_id` text NOT NULL,
  `transfer_type` text NOT NULL,
  `reason` text NOT NULL,
  `actor_id` text NOT NULL,
  `actor_name` text NOT NULL,
  `actor_role` text NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `delivery_runsheet_transfer_parcel_idx` ON `delivery_runsheet_transfer` (`parcel_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `delivery_runsheet_transfer_source_idx` ON `delivery_runsheet_transfer` (`source_runsheet_id`);
--> statement-breakpoint
CREATE INDEX `delivery_runsheet_transfer_target_idx` ON `delivery_runsheet_transfer` (`target_runsheet_id`);
