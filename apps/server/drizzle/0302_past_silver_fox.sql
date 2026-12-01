CREATE TABLE `conversation_workspace_snapshot` (
	`conversationId` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`version` integer DEFAULT 0 NOT NULL,
	`manifestJson` text NOT NULL,
	`totalBytes` integer DEFAULT 0 NOT NULL,
	`fileCount` integer DEFAULT 0 NOT NULL,
	`updatedByMachineId` text,
	`updatedAt` integer NOT NULL,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "conversation_workspace_snapshot_version" CHECK("conversation_workspace_snapshot"."version" >= 0),
	CONSTRAINT "conversation_workspace_snapshot_bytes" CHECK("conversation_workspace_snapshot"."totalBytes" >= 0),
	CONSTRAINT "conversation_workspace_snapshot_count" CHECK("conversation_workspace_snapshot"."fileCount" >= 0)
);
--> statement-breakpoint
CREATE INDEX `conversation_workspace_snapshot_team_idx` ON `conversation_workspace_snapshot` (`teamId`);