-- NatEx MySQL compatibility DDL
--
-- SQLite's partial unique index permits one collection per charge while allowing
-- refund and adjustment rows to reuse the same charge_id. MySQL has no partial
-- indexes, so represent the predicate with a stored generated key.
-- Apply after explicitly selecting the intended target database; this script
-- intentionally does not issue USE so it cannot silently target Production.

ALTER TABLE `freight_entry`
  DROP INDEX `freight_entry_one_collection_per_charge`,
  ADD COLUMN `collection_charge_key` varchar(255)
    GENERATED ALWAYS AS (
      CASE WHEN `entry_type` = 'collection' THEN `charge_id` ELSE NULL END
    ) STORED,
  ADD UNIQUE KEY `freight_entry_one_collection_per_charge` (`collection_charge_key`);
