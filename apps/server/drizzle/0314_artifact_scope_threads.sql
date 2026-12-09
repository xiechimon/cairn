-- Artifacts single-tool loop: scope design versions/comments/shares by a stable scopeKey
-- (`todoId` for task-scoped artifacts, `thread:' + threadId` for Coordinator-thread artifacts)
-- while making `todoId` nullable so thread-scoped artifacts can exist without a task.
-- Every pre-existing row is backfilled with its `todoId`, so all todo-scoped APIs keep working.
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_design_version` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`todoId` text,
	`threadId` text,
	`scopeKey` text NOT NULL DEFAULT '',
	`fileName` text NOT NULL,
	`seq` integer NOT NULL,
	`attachmentId` text NOT NULL,
	`sha256` text,
	`source` text NOT NULL,
	`restoredFromVersionId` text,
	`createdBy` text NOT NULL,
	`createdAt` integer NOT NULL,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`todoId`) REFERENCES `todo`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`threadId`) REFERENCES `chief_thread`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_design_version`("id", "teamId", "todoId", "threadId", "scopeKey", "fileName", "seq", "attachmentId", "sha256", "source", "restoredFromVersionId", "createdBy", "createdAt") SELECT "id", "teamId", "todoId", NULL, "todoId", "fileName", "seq", "attachmentId", "sha256", "source", "restoredFromVersionId", "createdBy", "createdAt" FROM `design_version`;--> statement-breakpoint
DROP TABLE `design_version`;--> statement-breakpoint
ALTER TABLE `__new_design_version` RENAME TO `design_version`;--> statement-breakpoint
CREATE UNIQUE INDEX `design_version_scope_seq_idx` ON `design_version` (`scopeKey`,`fileName`,`seq`);--> statement-breakpoint
CREATE TABLE `__new_design_comment` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`todoId` text,
	`threadId` text,
	`scopeKey` text NOT NULL DEFAULT '',
	`fileName` text NOT NULL,
	`versionId` text NOT NULL,
	`pin` integer NOT NULL,
	`elementId` text NOT NULL,
	`selector` text NOT NULL,
	`label` text NOT NULL,
	`text` text NOT NULL,
	`htmlHint` text NOT NULL,
	`position` text NOT NULL,
	`viewport` text NOT NULL,
	`style` text,
	`note` text NOT NULL,
	`markAttachmentId` text,
	`status` text NOT NULL,
	`messageId` text,
	`anchor` text,
	`sentAt` integer,
	`createdBy` text NOT NULL,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`todoId`) REFERENCES `todo`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`threadId`) REFERENCES `chief_thread`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`versionId`) REFERENCES `design_version`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_design_comment`("id", "teamId", "todoId", "threadId", "scopeKey", "fileName", "versionId", "pin", "elementId", "selector", "label", "text", "htmlHint", "position", "viewport", "style", "note", "markAttachmentId", "status", "messageId", "anchor", "sentAt", "createdBy", "createdAt", "updatedAt") SELECT "id", "teamId", "todoId", NULL, "todoId", "fileName", "versionId", "pin", "elementId", "selector", "label", "text", "htmlHint", "position", "viewport", "style", "note", "markAttachmentId", "status", "messageId", "anchor", "sentAt", "createdBy", "createdAt", "updatedAt" FROM `design_comment`;--> statement-breakpoint
DROP TABLE `design_comment`;--> statement-breakpoint
ALTER TABLE `__new_design_comment` RENAME TO `design_comment`;--> statement-breakpoint
CREATE UNIQUE INDEX `design_comment_scope_pin_idx` ON `design_comment` (`scopeKey`,`fileName`,`pin`);--> statement-breakpoint
CREATE INDEX `design_comment_status_idx` ON `design_comment` (`scopeKey`,`status`);--> statement-breakpoint
CREATE TABLE `__new_design_share` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`todoId` text,
	`threadId` text,
	`scopeKey` text NOT NULL DEFAULT '',
	`fileName` text NOT NULL,
	`token` text NOT NULL,
	`createdBy` text NOT NULL,
	`createdAt` integer NOT NULL,
	`revokedAt` integer,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`todoId`) REFERENCES `todo`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`threadId`) REFERENCES `chief_thread`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_design_share`("id", "teamId", "todoId", "threadId", "scopeKey", "fileName", "token", "createdBy", "createdAt", "revokedAt") SELECT "id", "teamId", "todoId", NULL, "todoId", "fileName", "token", "createdBy", "createdAt", "revokedAt" FROM `design_share`;--> statement-breakpoint
DROP TABLE `design_share`;--> statement-breakpoint
ALTER TABLE `__new_design_share` RENAME TO `design_share`;--> statement-breakpoint
CREATE UNIQUE INDEX `design_share_token_idx` ON `design_share` (`token`);--> statement-breakpoint
CREATE UNIQUE INDEX `design_share_scope_live_idx` ON `design_share` (`scopeKey`,`fileName`) WHERE "revokedAt" IS NULL;--> statement-breakpoint
PRAGMA foreign_keys=ON;