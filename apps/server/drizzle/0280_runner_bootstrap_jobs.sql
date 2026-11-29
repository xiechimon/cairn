CREATE TABLE `runner_bootstrap_job` (
	`id` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`peerId` text NOT NULL,
	`peerName` text NOT NULL,
	`os` text NOT NULL,
	`address` text NOT NULL,
	`loginUser` text NOT NULL,
	`status` text NOT NULL,
	`step` text NOT NULL,
	`errorKind` text,
	`message` text,
	`consentUrl` text,
	`installPath` text,
	`version` text,
	`service` text,
	`machineId` text,
	`enrollmentId` text,
	`enrollmentSecretCipher` text,
	`enrollmentExpiresAt` integer,
	`enrollmentClaimed` integer DEFAULT false NOT NULL,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `runner_bootstrap_job_team_updated_idx` ON `runner_bootstrap_job` (`teamId`,`updatedAt`);--> statement-breakpoint
CREATE UNIQUE INDEX `runner_bootstrap_job_active_peer_idx` ON `runner_bootstrap_job` (`peerId`) WHERE "runner_bootstrap_job"."status" in ('installing', 'enrolling', 'starting');