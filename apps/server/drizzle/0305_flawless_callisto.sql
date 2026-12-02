CREATE TABLE `step_schedule_outcome` (
	`stepId` text PRIMARY KEY NOT NULL,
	`noUpdate` integer NOT NULL,
	FOREIGN KEY (`stepId`) REFERENCES `step`(`id`) ON UPDATE no action ON DELETE cascade
);
