DROP TABLE `autonomy_pause`;--> statement-breakpoint
UPDATE `project` SET `autonomy` = json_remove(`autonomy`, '$.planAutoApproveEnabled') WHERE `autonomy` IS NOT NULL;--> statement-breakpoint
ALTER TABLE `plan` DROP COLUMN `autoApprovePausedAt`;--> statement-breakpoint
ALTER TABLE `project` DROP COLUMN `splitPolicy`;--> statement-breakpoint
ALTER TABLE `team` DROP COLUMN `maxAutonomousMergesPerDay`;