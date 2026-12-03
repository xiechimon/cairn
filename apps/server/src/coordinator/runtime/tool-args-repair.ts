import {
  argumentsErrorText,
  INVALID_ARGUMENT_STREAK_CAP,
  repairToolCallArguments,
} from '@cairn/shared';
import type { ToolCall } from '@earendil-works/pi-ai';
import { GenerationTask, hook } from '@earendil-works/pi-durable';

export {
  argumentsErrorText,
  INVALID_ARGUMENT_STREAK_CAP,
  repairScatteredToolArguments,
  repairToolCallArguments,
} from '@cairn/shared';

interface RepairedToolCall extends ToolCall {
  repairedArgumentsError?: string;
}

export function createToolArgsRepair(): ReturnType<typeof hook> {
  let streak = 0;
  return hook(GenerationTask, {
    afterResponse: (message) => {
      const calls = message.content.filter(
        (block): block is RepairedToolCall => block.type === 'toolCall',
      );
      for (const call of calls) {
        if (call.argumentsError === undefined) continue;
        const raw = argumentsErrorText(call.argumentsError);
        const repaired = raw === undefined ? undefined : repairToolCallArguments(raw);
        if (repaired === undefined) continue;
        call.repairedArgumentsError = call.argumentsError;
        call.arguments = repaired as ToolCall['arguments'];
        delete call.argumentsError;
      }
      if (calls.every((call) => call.argumentsError === undefined)) {
        streak = 0;
        return;
      }
      streak += 1;
      if (streak < INVALID_ARGUMENT_STREAK_CAP) return;
      streak = 0;
      const names = calls
        .filter((call) => call.argumentsError !== undefined)
        .map((call) => call.name)
        .join(', ');
      message.content = message.content.filter((block) => block.type !== 'toolCall');
      if (message.content.length === 0)
        message.content = [
          { type: 'text', text: '(tool call dropped: arguments could not be parsed)' },
        ];
      message.stopReason = 'error';
      message.errorMessage = `Tool call arguments could not be parsed after ${INVALID_ARGUMENT_STREAK_CAP} consecutive responses (${names})`;
    },
  });
}
