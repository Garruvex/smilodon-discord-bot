ALTER TABLE `provenance_revisions` ADD `expires_at` integer;--> statement-breakpoint
CREATE INDEX `provenance_revisions_expires_idx` ON `provenance_revisions` (`expires_at`);