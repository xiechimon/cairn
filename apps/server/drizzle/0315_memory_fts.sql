-- Markdown memory is the source of truth; this FTS5 index is derived and rebuilt from disk.
-- `terms` is application-generated recallTerms output (ASCII lowercase tokens plus CJK bigrams)
-- so Chinese recall works without a compiled FTS tokenizer extension.
CREATE TABLE `memory_fts_meta` (
	`docKey` text PRIMARY KEY NOT NULL,
	`teamId` text NOT NULL,
	`projectId` text,
	`scope` text NOT NULL,
	`relPath` text NOT NULL,
	`sha256` text NOT NULL,
	`mtimeMs` integer NOT NULL,
	`size` integer NOT NULL,
	`updatedAt` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `memory_fts_meta_scope_idx` ON `memory_fts_meta` (`teamId`,`projectId`,`scope`);--> statement-breakpoint
CREATE UNIQUE INDEX `memory_fts_meta_path_idx` ON `memory_fts_meta` (`teamId`,`projectId`,`scope`,`relPath`);--> statement-breakpoint
CREATE VIRTUAL TABLE `memory_fts` USING fts5(
	`docKey` UNINDEXED,
	`teamId` UNINDEXED,
	`projectId` UNINDEXED,
	`scope` UNINDEXED,
	`relPath` UNINDEXED,
	`title`,
	`content`,
	`terms`,
	tokenize='unicode61'
);
