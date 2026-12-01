export interface TaskAddProjectChoice {
  id: string;
  name: string;
}

export function tasksAddProjectPickerVisible(
  projects: readonly TaskAddProjectChoice[] | undefined,
  defaultProjectId: string | null | undefined,
): boolean {
  return defaultProjectId == null && (projects?.length ?? 0) > 1;
}

export function resolveTargetProjectId(
  selectedProjectId: string | null | undefined,
  defaultProjectId: string | null,
): string | null {
  return selectedProjectId ?? defaultProjectId;
}
