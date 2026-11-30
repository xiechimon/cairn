ALTER TABLE `build` DROP COLUMN `retryWindowStartedAt`;--> statement-breakpoint
DELETE FROM `message`
WHERE json_valid(`content`)
  AND json_extract(`content`, '$.kind') = 'stall_notice'
  AND json_extract(`content`, '$.reason') IN ('dead_turn_terminal', 'dead_turn_terminal_missing', 'silent_turn_requeued_chief', 'silent_turn_requeued_worker', 'silent_turn_requeued_worker_missing', 'silent_turn_terminal', 'silent_turn_terminal_missing');--> statement-breakpoint
DELETE FROM `message`
WHERE json_valid(`content`)
  AND json_extract(`content`, '$.kind') = 'server_notice'
  AND EXISTS (
    SELECT 1 FROM json_each(`message`.`content`, '$.parts')
    WHERE json_extract(`value`, '$.reason') IN ('watchdog_stuck', 'watchdog_gate_block', 'watchdog_gate_mismatch', 'watchdog_repeated_failure', 'stall_dead_turn_terminal', 'stall_dead_turn_terminal_missing', 'stall_silent_turn_requeued_chief', 'stall_silent_turn_requeued_worker', 'stall_silent_turn_requeued_worker_missing', 'stall_silent_turn_terminal', 'stall_silent_turn_terminal_missing')
  );--> statement-breakpoint
DELETE FROM `chief_message`
WHERE json_valid(`content`)
  AND json_extract(`content`, '$.kind') = 'stall_notice'
  AND json_extract(`content`, '$.reason') IN ('dead_turn_terminal', 'dead_turn_terminal_missing', 'silent_turn_requeued_chief', 'silent_turn_requeued_worker', 'silent_turn_requeued_worker_missing', 'silent_turn_terminal', 'silent_turn_terminal_missing');--> statement-breakpoint
DELETE FROM `chief_message`
WHERE json_valid(`content`)
  AND json_extract(`content`, '$.kind') = 'server_notice'
  AND EXISTS (
    SELECT 1 FROM json_each(`chief_message`.`content`, '$.parts')
    WHERE json_extract(`value`, '$.reason') IN ('watchdog_stuck', 'watchdog_gate_block', 'watchdog_gate_mismatch', 'watchdog_repeated_failure', 'stall_dead_turn_terminal', 'stall_dead_turn_terminal_missing', 'stall_silent_turn_requeued_chief', 'stall_silent_turn_requeued_worker', 'stall_silent_turn_requeued_worker_missing', 'stall_silent_turn_terminal', 'stall_silent_turn_terminal_missing')
  );--> statement-breakpoint
DELETE FROM `notification`
WHERE json_valid(`notice`)
  AND EXISTS (
    SELECT 1 FROM json_each(`notification`.`notice`, '$.parts')
    WHERE json_extract(`value`, '$.reason') IN ('watchdog_stuck', 'watchdog_gate_block', 'watchdog_gate_mismatch', 'watchdog_repeated_failure', 'stall_dead_turn_terminal', 'stall_dead_turn_terminal_missing', 'stall_silent_turn_requeued_chief', 'stall_silent_turn_requeued_worker', 'stall_silent_turn_requeued_worker_missing', 'stall_silent_turn_terminal', 'stall_silent_turn_terminal_missing')
  );
