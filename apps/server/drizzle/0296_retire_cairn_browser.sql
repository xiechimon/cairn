DROP TABLE `computer_browser_lease`;
--> statement-breakpoint
DELETE FROM `secret` WHERE `name` = 'CLOAKBROWSER_LICENSE_KEY' AND `projectId` IS NULL;
