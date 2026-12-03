CREATE TABLE `skill_state` (
	`skillId` text PRIMARY KEY NOT NULL,
	`useCount` integer DEFAULT 0 NOT NULL,
	`lastUsedAt` integer,
	`locked` integer DEFAULT false NOT NULL,
	`trackedSince` integer NOT NULL,
	`archivedAt` integer,
	`archivedDir` text
);
