CREATE TABLE `session` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`kind` text NOT NULL,
	`runtime` text NOT NULL,
	`runtimeSessionId` text,
	`machineId` text,
	`status` text DEFAULT 'opening' NOT NULL,
	`runEpoch` integer DEFAULT 1 NOT NULL,
	`nextGlobalSeq` integer DEFAULT 1 NOT NULL,
	`epochCursors` text NOT NULL,
	`checkpointEveryRecords` integer DEFAULT 1000 NOT NULL,
	`disposeAfterIdleMs` integer,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	`closedAt` integer,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`machineId`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `session_team_kind_status_idx` ON `session` (`teamId`,`kind`,`status`);--> statement-breakpoint
CREATE INDEX `session_runtime_session_idx` ON `session` (`runtime`,`runtimeSessionId`);--> statement-breakpoint
CREATE INDEX `session_machine_status_idx` ON `session` (`machineId`,`status`);--> statement-breakpoint
CREATE TABLE `stream_checkpoint` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`sessionId` text NOT NULL,
	`globalSeq` integer NOT NULL,
	`viewKind` text NOT NULL,
	`state` text NOT NULL,
	`createdAt` integer NOT NULL,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`sessionId`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stream_checkpoint_session_view_globalSeq_idx` ON `stream_checkpoint` (`sessionId`,`viewKind`,`globalSeq`);--> statement-breakpoint
CREATE INDEX `stream_checkpoint_team_session_idx` ON `stream_checkpoint` (`teamId`,`sessionId`);