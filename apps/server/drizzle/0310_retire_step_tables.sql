-- Retire the legacy worker step surface (stage 1B-2, phase 4).
--
-- The OAR vNext replacement tables (session / task_dag / task_dag_node /
-- stream_checkpoint) do not exist yet, so this drop deliberately leaves the
-- schema definitions and the code that reads these tables in place: the
-- execution and Coordinator paths now fail at runtime with "no such table"
-- until OAR vNext lands. The owner accepted that.
--
-- Children are dropped before `step` so the statements stay correct even if a
-- future runner applies them with foreign keys enabled.
DROP TABLE IF EXISTS `step_route`;
--> statement-breakpoint
DROP TABLE IF EXISTS `step_quota`;
--> statement-breakpoint
DROP TABLE IF EXISTS `step_subscription`;
--> statement-breakpoint
DROP TABLE IF EXISTS `step_schedule`;
--> statement-breakpoint
DROP TABLE IF EXISTS `step_schedule_outcome`;
--> statement-breakpoint
DROP TABLE IF EXISTS `step_memory_trace`;
--> statement-breakpoint
DROP TABLE IF EXISTS `step_turn_state`;
--> statement-breakpoint
DROP TABLE IF EXISTS `step_skill_injection`;
--> statement-breakpoint
DROP TABLE IF EXISTS `step_blocker_handoff`;
--> statement-breakpoint
DROP TABLE IF EXISTS `step_usage`;
--> statement-breakpoint
DROP TABLE IF EXISTS `steer_pending`;
--> statement-breakpoint
DROP TABLE IF EXISTS `stop_pending`;
--> statement-breakpoint
DROP TABLE IF EXISTS `queued_message`;
--> statement-breakpoint
DROP TABLE IF EXISTS `step`;
