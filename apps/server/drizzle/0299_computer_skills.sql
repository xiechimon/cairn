CREATE TABLE `computer_skill` (
	`machineId` text NOT NULL,
	`name` text NOT NULL,
	`description` text NOT NULL,
	`contentHash` text NOT NULL,
	`modifiedAtMs` integer NOT NULL,
	`reportedAt` integer NOT NULL,
	PRIMARY KEY(`machineId`, `name`),
	FOREIGN KEY (`machineId`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `computer_skill_name_idx` ON `computer_skill` (`name`);