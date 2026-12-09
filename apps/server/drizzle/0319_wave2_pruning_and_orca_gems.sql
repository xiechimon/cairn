DROP TABLE `design_comment`;--> statement-breakpoint
DROP TABLE `design_share`;--> statement-breakpoint
DROP TABLE `mail_account`;--> statement-breakpoint
DROP TABLE `mail_event`;--> statement-breakpoint
DROP TABLE `mail_rule`;--> statement-breakpoint
DROP TABLE `computer_skill`;--> statement-breakpoint
DROP TABLE `skill_learning_event`;--> statement-breakpoint
DROP TABLE `skill_learning_suppression`;--> statement-breakpoint
DROP TABLE `memory_consolidation`;--> statement-breakpoint
ALTER TABLE `schedule` ADD `skipIfRunning` integer DEFAULT false NOT NULL;