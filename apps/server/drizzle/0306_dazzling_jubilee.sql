CREATE TABLE `skill_learning_event` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`projectId` text,
	`threadId` text,
	`messageId` text,
	`status` text NOT NULL,
	`action` text,
	`skillId` text,
	`summary` text DEFAULT '' NOT NULL,
	`previousDescription` text,
	`previousContent` text,
	`createdContent` text,
	`reviewedMessageAt` integer NOT NULL,
	`createdAt` integer NOT NULL,
	`undoneAt` integer,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `skill_learning_event_scope_idx` ON `skill_learning_event` (`teamId`,`projectId`,`createdAt`);--> statement-breakpoint
CREATE INDEX `skill_learning_event_message_idx` ON `skill_learning_event` (`messageId`);--> statement-breakpoint
CREATE TABLE `skill_learning_suppression` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`projectId` text,
	`skillId` text NOT NULL,
	`action` text NOT NULL,
	`topicSummary` text NOT NULL,
	`eventId` text NOT NULL,
	`createdAt` integer NOT NULL,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `skill_learning_suppression_skill_idx` ON `skill_learning_suppression` (`teamId`,`skillId`,`createdAt`);--> statement-breakpoint
CREATE INDEX `skill_learning_suppression_scope_idx` ON `skill_learning_suppression` (`teamId`,`projectId`,`createdAt`);