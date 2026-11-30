ALTER TABLE `parcels_parcel` ADD `additional_amount_cents` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `parcels_parcel` ADD `additional_amount_reason` text;--> statement-breakpoint
ALTER TABLE `freight_charge` ADD `additional_amount_cents` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `freight_charge` ADD `additional_amount_reason` text;