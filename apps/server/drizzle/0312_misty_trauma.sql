ALTER TABLE `session` ADD `dispatchClientMessageId` text;--> statement-breakpoint
CREATE UNIQUE INDEX `session_team_kind_dispatch_client_idx` ON `session` (`teamId`,`kind`,`dispatchClientMessageId`);