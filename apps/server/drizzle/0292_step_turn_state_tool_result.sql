CREATE TABLE `step_turn_state` (
	`stepId` text PRIMARY KEY NOT NULL,
	`body` text NOT NULL,
	FOREIGN KEY (`stepId`) REFERENCES `step`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `tool_result` (
	`id` text PRIMARY KEY NOT NULL,
	`threadId` text NOT NULL,
	`stepId` text NOT NULL,
	`toolName` text NOT NULL,
	`body` text NOT NULL,
	`createdAt` integer NOT NULL,
	FOREIGN KEY (`stepId`) REFERENCES `step`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `tool_result_thread_idx` ON `tool_result` (`threadId`);
