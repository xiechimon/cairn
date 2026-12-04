ALTER TABLE `build` ADD `retryStreak` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `build` ADD `retryStreakCode` text;--> statement-breakpoint
ALTER TABLE `build` ADD `retryStreakDone` integer DEFAULT 0 NOT NULL;
