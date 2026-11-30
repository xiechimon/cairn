CREATE TABLE `step_turn_state` (
	`stepId` text PRIMARY KEY NOT NULL,
	`body` text NOT NULL,
	FOREIGN KEY (`stepId`) REFERENCES `step`(`id`) ON UPDATE no action ON DELETE cascade
);
