CREATE TABLE `memory_write_receipt` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`agentId` text NOT NULL,
	`scope` text NOT NULL,
	`fingerprint` text NOT NULL,
	`result` text NOT NULL,
	`createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `memory_write_receipt_fingerprint_unique` ON `memory_write_receipt` (`teamId`,`agentId`,`scope`,`fingerprint`);--> statement-breakpoint
CREATE INDEX `memory_write_receipt_created_idx` ON `memory_write_receipt` (`createdAt`);