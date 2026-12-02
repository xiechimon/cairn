export interface QuitSteps {
  stopHelpers(): Promise<unknown>;
  stopOwnServer: (() => Promise<void>) | null;
  rollingBack(): boolean;
  applyUpdate(): Promise<void>;
}

export async function finishQuit(steps: QuitSteps): Promise<void> {
  await Promise.all([
    steps.stopHelpers(),
    steps.stopOwnServer !== null ? steps.stopOwnServer() : Promise.resolve(),
  ]);
  if (!steps.rollingBack()) await steps.applyUpdate();
}
