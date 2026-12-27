/** The holder calls waitForRelease after acquiring the lock inside its transaction. */
export async function withHeldLock(
  start: (waitForRelease: () => Promise<void>) => Promise<unknown>,
  exercise: (release: () => Promise<void>) => Promise<void>,
): Promise<void> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked!: () => void;
  const holding = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const holder = start(() => {
    locked();
    return gate;
  });
  await Promise.race([holding, holder]);
  const unlock = async () => {
    release();
    await holder;
  };
  try {
    await exercise(unlock);
  } finally {
    await unlock();
  }
}
