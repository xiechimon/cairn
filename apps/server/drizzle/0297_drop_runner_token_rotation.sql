DELETE FROM `due_event` WHERE `kind` = 'machine-token-rotate';--> statement-breakpoint
ALTER TABLE `machine` DROP COLUMN `pendingTokenHash`;--> statement-breakpoint
ALTER TABLE `machine` DROP COLUMN `tokenReauthRequired`;