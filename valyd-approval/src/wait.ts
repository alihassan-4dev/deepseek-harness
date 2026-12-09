import { setTimeout as delay } from 'node:timers/promises'
import type { ValydStatus } from './valyd-client.ts'

/** A status that ends the wait: the user (or Valyd) has decided. */
export type FinalStatus = Exclude<ValydStatus, 'PENDING'>

/** How waiting for the face scan ended. */
export type Decision =
  | { kind: 'decided'; status: FinalStatus }
  | { kind: 'timeout' }
  | { kind: 'cancelled' }

export interface WaitOptions {
  /** Ask Valyd for the current status once. */
  check: () => Promise<ValydStatus>
  /** Pause between two status checks. */
  intervalMs: number
  /** Give up after this long, even if Valyd still says PENDING. */
  timeoutMs: number
  /** Aborted when the user stops the turn. */
  signal?: AbortSignal
  /** Injected in tests; defaults to a real timer that wakes up on abort. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Injected in tests; defaults to `Date.now`. */
  now?: () => number
}

async function realSleep(ms: number, signal?: AbortSignal): Promise<void> {
  // An abort rejects the timer; the loop below turns that into `cancelled`.
  await delay(ms, undefined, signal ? { signal } : {}).catch(() => {})
}

/**
 * Poll Valyd until the user decides, the deadline passes, or the user stops.
 * Errors from `check` are NOT caught: the caller fails closed on them.
 */
export async function waitForDecision(options: WaitOptions): Promise<Decision> {
  const { check, intervalMs, timeoutMs, signal, sleep = realSleep, now = Date.now } = options
  const deadline = now() + timeoutMs
  for (;;) {
    if (signal?.aborted) return { kind: 'cancelled' }
    const status = await check()
    if (status !== 'PENDING') return { kind: 'decided', status }
    const left = deadline - now()
    if (left <= 0) return { kind: 'timeout' }
    await sleep(Math.min(intervalMs, left), signal)
  }
}
