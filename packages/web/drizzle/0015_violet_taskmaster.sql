ALTER TABLE `rider_open_ride` ADD `runsheet_id` text;--> statement-breakpoint
ALTER TABLE `rider_open_ride` ADD `start_odometer_meters` integer;--> statement-breakpoint
ALTER TABLE `rider_open_ride` ADD `end_odometer_meters` integer;--> statement-breakpoint
CREATE INDEX `rider_open_ride_runsheet_idx` ON `rider_open_ride` (`runsheet_id`);