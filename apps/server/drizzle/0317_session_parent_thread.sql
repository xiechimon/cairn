ALTER TABLE `session` ADD `parent_chief_thread_id` text;--> statement-breakpoint
CREATE INDEX `session_parent_chief_thread_idx` ON `session` (`parent_chief_thread_id`);
