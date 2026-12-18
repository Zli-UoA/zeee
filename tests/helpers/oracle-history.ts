export async function observeHistory<Step>(
  steps: ReadonlyArray<Step>,
  observe: (checkpoint: string, value: unknown) => void,
  run: (step: Step, index: number) => Promise<unknown>,
): Promise<void> {
  for (const [index, step] of steps.entries()) {
    const checkpoint = String(index);
    let value: unknown;
    try {
      value = await run(step, index);
    } catch (error) {
      // An unexpected production error is an observable outcome of this step.
      observe(checkpoint, { error: error instanceof Error ? error.message : String(error) });
      return;
    }
    observe(checkpoint, value);
  }
}
