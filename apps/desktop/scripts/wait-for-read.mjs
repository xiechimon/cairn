export async function waitForRead(read, ready, { timeoutMs, pollMs = 50, now = Date.now } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const state = await read();
    if (ready(state)) return state;
    if (now() >= deadline) return null;
    await new Promise((wake) => setTimeout(wake, pollMs));
  }
}
