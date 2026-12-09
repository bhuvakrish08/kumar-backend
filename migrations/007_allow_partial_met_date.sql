-- Migration 007: Allow partial dates in contacts.met_date (e.g., --10-15 or 2025-10)
-- Preserves existing exact dates while enabling safe persistence of partial temporal facts.

ALTER TABLE `contacts` 
  MODIFY COLUMN `met_date` VARCHAR(50) DEFAULT NULL;
