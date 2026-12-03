import type { ComputerRecord } from '@cairn/shared';

export function machineScreenComputer(
  computers: readonly ComputerRecord[],
  machineId: string | undefined,
): ComputerRecord | null {
  const onMachine = computers.filter((computer) => computer.machine.id === machineId);
  return (
    onMachine.find((computer) => computer.kind === 'orb') ??
    onMachine.find((computer) => computer.kind === 'machine') ??
    onMachine[0] ??
    null
  );
}

export function takeoverComputer(computers: readonly ComputerRecord[]): ComputerRecord | null {
  const own = computers.filter((computer) => computer.kind !== 'machine');
  return (
    own.find((computer) => computer.handoffReason !== null) ??
    own.find((computer) => computer.kind !== 'browser') ??
    own[0] ??
    null
  );
}
