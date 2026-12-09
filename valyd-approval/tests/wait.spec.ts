import { describe, expect, it } from 'vitest'
import { waitForDecision } from '../src/wait.ts'
import type { ValydStatus } from '../src/valyd-client.ts'

/** A fake clock: sleeping just moves time forward, so tests run instantly. */
function fakeClock() {
  let time = 0
  return {
    now: () => time,
    sleep: async (ms: number) => { time += ms },
  }
}

/** A fake Valyd that answers each status check from a script. */
function scripted(...answers: ValydStatus[]) {
  let calls = 0
  return {
    check: async () => answers[Math.min(calls++, answers.length - 1)]!,
    calls: () => calls,
  }
}

describe('waitForDecision', () => {
  it('keeps polling while PENDING and returns the final status', async () => {
    const clock = fakeClock()
    const valyd = scripted('PENDING', 'PENDING', 'APPROVED')

    const decision = await waitForDecision({ check: valyd.check, intervalMs: 2000, timeoutMs: 60_000, ...clock })

    expect(decision).toEqual({ kind: 'decided', status: 'APPROVED' })
    expect(valyd.calls()).toBe(3)
  })

  it('gives up with a timeout when nobody answers in time', async () => {
    const clock = fakeClock()
    const valyd = scripted('PENDING')

    const decision = await waitForDecision({ check: valyd.check, intervalMs: 2000, timeoutMs: 10_000, ...clock })

    expect(decision).toEqual({ kind: 'timeout' })
    // Checks at t = 0, 2, 4, 6, 8, 10 s — never sleeps past the deadline.
    expect(valyd.calls()).toBe(6)
    expect(clock.now()).toBe(10_000)
  })

  it('stops with cancelled when the user presses stop while waiting', async () => {
    const clock = fakeClock()
    const valyd = scripted('PENDING')
    const stop = new AbortController()
    // The user presses stop during the second wait.
    const sleep = async (ms: number) => {
      await clock.sleep(ms)
      if (valyd.calls() === 2) stop.abort()
    }

    const decision = await waitForDecision({
      check: valyd.check, intervalMs: 2000, timeoutMs: 60_000, now: clock.now, sleep, signal: stop.signal,
    })

    expect(decision).toEqual({ kind: 'cancelled' })
    expect(valyd.calls()).toBe(2)
  })

  it('returns cancelled without asking Valyd when already stopped', async () => {
    const valyd = scripted('APPROVED')

    const decision = await waitForDecision({
      check: valyd.check, intervalMs: 2000, timeoutMs: 60_000, ...fakeClock(), signal: AbortSignal.abort(),
    })

    expect(decision).toEqual({ kind: 'cancelled' })
    expect(valyd.calls()).toBe(0)
  })
})
