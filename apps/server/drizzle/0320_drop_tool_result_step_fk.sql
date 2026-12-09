-- Rebuild `tool_result` without the dangling `FOREIGN KEY (stepId) REFERENCES step(id)`
-- left behind when `0310_retire_step_tables.sql` dropped `step`.
-- Matches `apps/server/src/db/schema/builds.ts` and preserves all existing rows.
CREATE TABLE `__new_tool_result` (
	`id` text PRIMARY KEY NOT NULL,
	`threadId` text NOT NULL,
	`stepId` text NOT NULL,
	`toolName` text NOT NULL,
	`body` text NOT NULL,
	`createdAt` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_tool_result`(`id`, `threadId`, `stepId`, `toolName`, `body`, `createdAt`) SELECT `id`, `threadId`, `stepId`, `toolName`, `body`, `createdAt` FROM `tool_result`;
--> statement-breakpoint
DROP TABLE `tool_result`;
--> statement-breakpoint
ALTER TABLE `__new_tool_result` RENAME TO `tool_result`;
--> statement-breakpoint
CREATE INDEX `tool_result_thread_idx` ON `tool_result` (`threadId`);
