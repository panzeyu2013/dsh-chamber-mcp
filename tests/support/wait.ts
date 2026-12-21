/**
 * Poll a condition with a real timer; the shared bounded wait for real
 * asynchronous outcomes across host and client/jsdom suites.
 */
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
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Test synchronization contract.
 *
 * Real asynchronous work (WebCrypto, fetch/route, real file/clipboard I/O,
 * timers, host subprocess/socket I/O) is awaited through `waitFor`/`waitForValue`
 * over an observable outcome, or through a test-owned gate whose consumer
 * completion is observable, or through a controlled/fake clock.
 *
 * `nextTask()` yields one event-loop turn. It is the deterministic barrier for
 * continuations of promises owned by the current test (already-settled mocks
 * and test-resolved deferred gates), which have no external completion event
 * beyond their microtask chain. When such a continuation updates React state,
 * its commit lands on the following turn: use `flush()` (or, preferably,
 * wait for an observable DOM/state fact). Never use either helper to wait for
 * real I/O, network, WebCrypto or timers.
 */
export function nextTask(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

/**
 * Two event-loop turns: drain a test-owned promise continuation and React's
 * following commit, and settle React clicks/effects. UI/mock-only; prefer
 * waiting for an observable fact.
 */
export async function flush(): Promise<void> {
  await nextTask()
  await nextTask()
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
