DELETE FROM `routing_rule` WHERE `provider` = 'doubao';--> statement-breakpoint
UPDATE `routing_rule` SET `fallbackModels` = (
  SELECT CASE WHEN count(*) = 0 THEN NULL ELSE json_group_array(json(`kept`.`value`)) END
  FROM (
    SELECT `value` FROM json_each(`routing_rule`.`fallbackModels`)
    WHERE json_extract(`value`, '$.provider') IS NOT 'doubao'
    ORDER BY `key`
  ) AS `kept`
)
WHERE json_valid(`fallbackModels`)
  AND EXISTS (
    SELECT 1 FROM json_each(`routing_rule`.`fallbackModels`)
    WHERE json_extract(`value`, '$.provider') = 'doubao'
  );--> statement-breakpoint
UPDATE `project` SET `modelOverrides` = CASE
    WHEN json_remove(`modelOverrides`, '$.coordinator') = '{}' THEN NULL
    ELSE json_remove(`modelOverrides`, '$.coordinator')
  END
WHERE json_valid(`modelOverrides`)
  AND json_extract(`modelOverrides`, '$.coordinator.provider') = 'doubao';--> statement-breakpoint
UPDATE `team_top_models` SET `models` = (
  SELECT json_group_array(json(`kept`.`value`))
  FROM (
    SELECT `value` FROM json_each(`team_top_models`.`models`)
    WHERE json_extract(`value`, '$.provider') IS NOT 'doubao'
    ORDER BY `key`
  ) AS `kept`
)
WHERE json_valid(`models`)
  AND EXISTS (
    SELECT 1 FROM json_each(`team_top_models`.`models`)
    WHERE json_extract(`value`, '$.provider') = 'doubao'
  );--> statement-breakpoint
UPDATE `step_subscription` SET
  `claudeSubscriptionId` = NULL,
  `devinSubscriptionId` = NULL,
  `antigravitySubscriptionId` = NULL
WHERE `stepId` IN (
  SELECT `step`.`id` FROM `step`
  INNER JOIN `step_quota` ON `step_quota`.`stepId` = `step`.`id`
  WHERE json_extract(`step_quota`.`quotaBlock`, '$.providerId') = 'doubao'
    AND (`step`.`status` = 'waiting_quota' OR (`step`.`status` = 'pending' AND `step`.`holdReason` = 'quota'))
);--> statement-breakpoint
DROP TRIGGER `step_require_writer_generation_update`;--> statement-breakpoint
UPDATE `step` SET
  `status` = 'pending',
  `holdReason` = NULL,
  `holdUntil` = NULL,
  `holdCount` = 0,
  `machineId` = NULL,
  `targetMachineId` = NULL,
  `routedFromMachineId` = NULL,
  `routedReason` = NULL,
  `mcpGrant` = NULL
WHERE `id` IN (
  SELECT `stepId` FROM `step_quota`
  WHERE json_extract(`quotaBlock`, '$.providerId') = 'doubao'
)
  AND (`status` = 'waiting_quota' OR (`status` = 'pending' AND `holdReason` = 'quota'));--> statement-breakpoint
CREATE TRIGGER `step_require_writer_generation_update` BEFORE UPDATE ON `step`
BEGIN
  SELECT CASE WHEN cairn_step_write_generation() IS NOT 1 THEN RAISE(ABORT, 'incompatible step writer generation') END;
END;
--> statement-breakpoint
UPDATE `step_quota` SET `quotaBlock` = NULL, `fallback` = NULL, `ranModel` = NULL
WHERE json_extract(`quotaBlock`, '$.providerId') = 'doubao'
  AND `stepId` IN (SELECT `id` FROM `step` WHERE `status` IN ('pending', 'claimed', 'waiting_quota'));--> statement-breakpoint
UPDATE `step_quota` SET `fallback` = NULL
WHERE json_extract(`fallback`, '$.model.provider') = 'doubao'
  AND `stepId` IN (SELECT `id` FROM `step` WHERE `status` IN ('pending', 'claimed', 'waiting_quota'));--> statement-breakpoint
DROP TABLE `doubao_subscription`;--> statement-breakpoint
ALTER TABLE `step` DROP COLUMN `doubaoSubscriptionId`;
