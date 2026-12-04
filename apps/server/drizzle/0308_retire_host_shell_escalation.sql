UPDATE `action_proposal` SET `expiresAt` = 0 WHERE `actionId` = 'host.shell.escalate' AND `status` = 'pending';
--> statement-breakpoint
UPDATE `action_wake_outbox` SET `outcome` = 'expired' WHERE `state` = 'pending' AND `outcome` = 'executed' AND `proposalId` IN (SELECT `id` FROM `action_proposal` WHERE `actionId` = 'host.shell.escalate');
