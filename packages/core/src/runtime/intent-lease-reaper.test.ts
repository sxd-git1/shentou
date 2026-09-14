import { describe, expect, mock, test } from "bun:test"
import { IntentLeaseReaper } from "./intent-lease-reaper"
import type { LeaseTimer } from "./intent-lease-controller"

class FakeTimer implements LeaseTimer {
    callbacks = new Map<number, () => void>()
    nextId = 1

    set(callback: () => void): number {
        const id = this.nextId++
        this.callbacks.set(id, callback)
        return id
    }

    clear(handle: unknown): void {
        this.callbacks.delete(handle as number)
    }

    fire(): void {
        const callbacks = [...this.callbacks.values()]
        this.callbacks.clear()
        for (const callback of callbacks) callback()
    }
}

function deferred() {
    let resolve = (_value: { expired: number }) => {}
    const promise = new Promise<{ expired: number }>((resolvePromise) => {
        resolve = resolvePromise
    })
    return { promise, resolve }
}

describe("IntentLeaseReaper", () => {
    test("scans immediately, periodically, and stops without a residual Timer", async () => {
        const timer = new FakeTimer()
        const expireLeases = mock(() => ({ expired: 0 }))
        const reaper = new IntentLeaseReaper({ intervalMs: 1_000, service: { expireLeases }, timer })
        reaper.start()
        await Promise.resolve()
        expect(expireLeases).toHaveBeenCalledTimes(1)
        expect(timer.callbacks.size).toBe(1)
        timer.fire()
        await Promise.resolve()
        expect(expireLeases).toHaveBeenCalledTimes(2)
        reaper.stop()
        expect(timer.callbacks.size).toBe(0)
    })

    test("does not overlap scans and repeated start is a no-op", async () => {
        const timer = new FakeTimer()
        const pending = deferred()
        const expireLeases = mock(() => pending.promise)
        const reaper = new IntentLeaseReaper({ intervalMs: 1_000, service: { expireLeases }, timer })
        reaper.start()
        reaper.start()
        await Promise.resolve()
        expect(expireLeases).toHaveBeenCalledTimes(1)
        expect(timer.callbacks.size).toBe(0)
        pending.resolve({ expired: 0 })
        await Promise.resolve()
        await Promise.resolve()
        expect(timer.callbacks.size).toBe(1)
        reaper.stop()
    })
})
