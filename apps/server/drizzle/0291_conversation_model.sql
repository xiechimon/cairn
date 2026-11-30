ALTER TABLE `chief_thread` ADD `modelChoice` text;--> statement-breakpoint
UPDATE `todo` SET `routeOverride` = json_set(coalesce(`routeOverride`, '{}'), '$.model', json(json_extract(`request`, '$.model'))), `request` = json_remove(`request`, '$.model') WHERE `request` IS NOT NULL AND json_extract(`request`, '$.model') IS NOT NULL;
