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
    await sleep(intervalMs)
  }
}

/** Sleep with a real timer. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Options of {@link waitForValue}. */
export interface WaitForValueOptions {
  /** Total poll budget (default 5s). */
  timeoutMs?: number
  /** Poll interval (default 10ms). */
  intervalMs?: number
  /** Render the last read value into the timeout message. */
  describeLast?: (value: unknown) => string
}

/** Poll one value until the predicate accepts it (or the budget elapses). */
export async function waitForValue<T>(
  read: () => T | undefined,
  accept: (value: T) => boolean,
  what: string,
  options: WaitForValueOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 5_000
  const intervalMs = options.intervalMs ?? 10
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = read()
    if (last !== undefined && accept(last)) return last
    await sleep(intervalMs)
  }
  const detail = options.describeLast === undefined ? '' : '; last=' + options.describeLast(last)
  throw new Error('timed out waiting for ' + what + detail)
}

/** A promise plus its resolver (deferred lifecycle work). */
export function deferred<T = void>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}
