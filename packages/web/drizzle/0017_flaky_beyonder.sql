CREATE TABLE `rider_settlement` (
	`id` text PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`rider_id` text NOT NULL,
	`rider_name` text NOT NULL,
	`runsheet_id` text NOT NULL,
	`runsheet_code` text NOT NULL,
	`branch_id` text NOT NULL,
	`status` text DEFAULT 'submitted' NOT NULL,
	`payment_method` text NOT NULL,
	`remark` text,
	`settled_cents` integer NOT NULL,
	`cod_settled_cents` integer DEFAULT 0 NOT NULL,
	`delivery_charge_settled_cents` integer DEFAULT 0 NOT NULL,
	`additional_charge_settled_cents` integer DEFAULT 0 NOT NULL,
	`submitted_by_id` text NOT NULL,
	`submitted_by_name` text NOT NULL,
	`submitted_by_role` text NOT NULL,
	`submitted_at` integer NOT NULL,
	`confirmed_by_id` text,
	`confirmed_by_name` text,
	`confirmed_at` integer,
	`rejection_reason` text,
	`client_id` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `rider_settlement_code_unique` ON `rider_settlement` (`code`);--> statement-breakpoint
CREATE UNIQUE INDEX `rider_settlement_client_id_unique` ON `rider_settlement` (`client_id`);--> statement-breakpoint
CREATE INDEX `rider_settlement_rider_idx` ON `rider_settlement` (`rider_id`,`submitted_at`);--> statement-breakpoint
CREATE INDEX `rider_settlement_runsheet_idx` ON `rider_settlement` (`runsheet_id`,`submitted_at`);--> statement-breakpoint
CREATE INDEX `rider_settlement_branch_idx` ON `rider_settlement` (`branch_id`,`submitted_at`);--> statement-breakpoint
CREATE INDEX `rider_settlement_status_idx` ON `rider_settlement` (`status`);--> statement-breakpoint
CREATE TABLE `rider_settlement_item` (
	`id` text PRIMARY KEY NOT NULL,
	`settlement_id` text NOT NULL,
	`runsheet_item_id` text NOT NULL,
	`parcel_id` text NOT NULL,
	`awb` text NOT NULL,
	`merchant_id` text,
	`merchant_name` text,
	`cod_amount_cents` integer DEFAULT 0 NOT NULL,
	`delivery_charge_cents` integer DEFAULT 0 NOT NULL,
	`additional_charge_cents` integer DEFAULT 0 NOT NULL,
	`delivery_charge_included_in_cod` integer DEFAULT false NOT NULL,
	`settled_cents` integer DEFAULT 0 NOT NULL,
	`remaining_cents` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX `rider_settlement_item_settlement_idx` ON `rider_settlement_item` (`settlement_id`);--> statement-breakpoint
CREATE INDEX `rider_settlement_item_runsheet_item_idx` ON `rider_settlement_item` (`runsheet_item_id`);--> statement-breakpoint
CREATE INDEX `rider_settlement_item_parcel_idx` ON `rider_settlement_item` (`parcel_id`);