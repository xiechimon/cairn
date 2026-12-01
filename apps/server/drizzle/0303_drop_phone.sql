DROP TABLE `phone`;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_computer_call` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`stepId` text NOT NULL,
	`toolCallId` text NOT NULL,
	`machineId` text NOT NULL,
	`computerId` text,
	`tool` text NOT NULL,
	`replaySafe` integer NOT NULL,
	`params` text NOT NULL,
	`state` text DEFAULT 'dispatched' NOT NULL,
	`lastSeq` integer DEFAULT 0 NOT NULL,
	`outputHead` text DEFAULT '' NOT NULL,
	`outputTail` text DEFAULT '' NOT NULL,
	`outputChars` integer DEFAULT 0 NOT NULL,
	`resultText` text,
	`resultImages` text,
	`exitCode` integer,
	`errorMessage` text,
	`errorDelivery` text,
	`workspace` text,
	`deadlineAt` integer NOT NULL,
	`createdAt` integer NOT NULL,
	`startedAt` integer,
	`finishedAt` integer,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`machineId`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`computerId`) REFERENCES `computer`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_computer_call`("id", "teamId", "stepId", "toolCallId", "machineId", "computerId", "tool", "replaySafe", "params", "state", "lastSeq", "outputHead", "outputTail", "outputChars", "resultText", "resultImages", "exitCode", "errorMessage", "errorDelivery", "workspace", "deadlineAt", "createdAt", "startedAt", "finishedAt") SELECT "id", "teamId", "stepId", "toolCallId", "machineId", "computerId", "tool", "replaySafe", "params", "state", "lastSeq", "outputHead", "outputTail", "outputChars", "resultText", "resultImages", "exitCode", "errorMessage", "errorDelivery", "workspace", "deadlineAt", "createdAt", "startedAt", "finishedAt" FROM `computer_call`;--> statement-breakpoint
DROP TABLE `computer_call`;--> statement-breakpoint
ALTER TABLE `__new_computer_call` RENAME TO `computer_call`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `computer_call_step_idx` ON `computer_call` (`stepId`);--> statement-breakpoint
CREATE INDEX `computer_call_machine_state_idx` ON `computer_call` (`machineId`,`state`);