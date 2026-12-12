/** Poll a condition with a real timer; the shared bounded wait for host tests. */
export async function waitFor(
  condition: () => boolean,
  what: string,
  timeoutMs = 8_000,
  intervalMs = 20,
): Promise<void> {
  const started = Date.now()
  // Most fake seats settle in microtasks. Yield once before paying a polling
  // interval, keeping the real deadline for sockets and child processes.
  if (condition()) return
  await new Promise<void>((resolve) => setImmediate(resolve))
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for ' + what)
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}
