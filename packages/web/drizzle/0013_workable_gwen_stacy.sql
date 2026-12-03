CREATE TABLE `rider_open_ride_point` (
	`id` text PRIMARY KEY NOT NULL,
	`ride_id` text NOT NULL,
	`rider_id` text NOT NULL,
	`client_point_id` text NOT NULL,
	`captured_at` integer NOT NULL,
	`latitude_e6` integer NOT NULL,
	`longitude_e6` integer NOT NULL,
	`accuracy_meters` integer NOT NULL,
	`speed_mps` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`ride_id`) REFERENCES `rider_open_ride`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `rider_open_ride_point_client_uq` ON `rider_open_ride_point` (`ride_id`,`client_point_id`);--> statement-breakpoint
CREATE INDEX `rider_open_ride_point_ride_time_idx` ON `rider_open_ride_point` (`ride_id`,`captured_at`);--> statement-breakpoint
ALTER TABLE `rider_open_ride` ADD `route_distance_meters` integer;