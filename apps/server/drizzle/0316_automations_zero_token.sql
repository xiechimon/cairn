ALTER TABLE `schedule` ADD `precheckCommand` text;--> statement-breakpoint
ALTER TABLE `schedule` ADD `precheckTimeoutMs` integer DEFAULT 30000 NOT NULL;--> statement-breakpoint
ALTER TABLE `schedule` ADD `consecutiveFailures` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `schedule` ADD `retryCount` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `schedule` ADD `lastTriggerKey` text;--> statement-breakpoint
ALTER TABLE `schedule` ADD `lastPrecheckAt` integer;--> statement-breakpoint
ALTER TABLE `schedule` ADD `lastPrecheckExitCode` integer;--> statement-breakpoint
ALTER TABLE `schedule` ADD `lastPrecheckError` text;--> statement-breakpoint
CREATE TABLE `automation_run` (
  `id` text PRIMARY KEY NOT NULL,
  `scheduleId` text NOT NULL,
  `teamId` text NOT NULL,
  `threadId` text,
  `triggerKind` text NOT NULL,
  `triggerKey` text,
  `status` text NOT NULL,
  `precheckExitCode` integer,
  `precheckOutput` text,
  `tokensUsed` integer DEFAULT 0 NOT NULL,
  `causedByAutomationId` text,
  `error` text,
  `sessionId` text,
  `createdAt` integer NOT NULL,
  `startedAt` integer,
  `finishedAt` integer,
  FOREIGN KEY (`scheduleId`) REFERENCES `schedule`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade,
  CONSTRAINT `automation_run_trigger_kind` CHECK(`automation_run`.`triggerKind` in ('schedule', 'webhook', 'event', 'timeout', 'manual')),
  CONSTRAINT `automation_run_status` CHECK(`automation_run`.`status` in ('accepted', 'skipped_precheck', 'skipped_filter', 'duplicate', 'started', 'no_update', 'completed', 'failed', 'paused_retry_cap', 'paused_human_takeover', 'timed_out'))
);--> statement-breakpoint
CREATE INDEX `automation_run_schedule_created_idx` ON `automation_run` (`scheduleId`, `createdAt` DESC);--> statement-breakpoint
CREATE UNIQUE INDEX `automation_run_schedule_trigger_unique` ON `automation_run` (`scheduleId`, `triggerKey`) WHERE `automation_run`.`triggerKey` is not null;
