import { describe, expect, mock, test } from "bun:test"
import { IntentLeaseController, type LeaseTimer } from "./intent-lease-controller"
import type { IntentLease } from "../graph/types"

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
        const entries = [...this.callbacks.entries()]
        this.callbacks.clear()
        for (const [, callback] of entries) callback()
    }
}

function lease(version = 1): IntentLease {
    return {
        challengeId: "challenge-a",
        intentId: "intent-a",
        solverId: "solver-a",
        token: "secret-token",
        generation: 1,
        leaseUntil: "2026-06-15T00:01:00.000Z",
        version,
    }
}

function deferred<T>() {
    let resolve = (_value: T) => {}
    const promise = new Promise<T>((resolvePromise) => {
        resolve = resolvePromise
    })
    return { promise, resolve }
}

describe("IntentLeaseController", () => {
    test("heartbeats independently without overlap and releases its Timer on stop", async () => {
        const timer = new FakeTimer()
        let resolveHeartbeat = (_value: IntentLease) => {}
        const heartbeat = mock(
            () =>
                new Promise<IntentLease>((resolve) => {
                    resolveHeartbeat = resolve
                }),
        )
        const controller = new IntentLeaseController({
            heartbeatIntervalMs: 1_000,
            leaseDurationMs: 30_000,
            heartbeat,
            timer,
        })
        controller.bind(lease())
        timer.fire()
        timer.fire()
        expect(heartbeat).toHaveBeenCalledTimes(1)
        resolveHeartbeat(lease(2))
        await Promise.resolve()
        await Promise.resolve()
        expect(controller.getBinding()?.version).toBe(2)
        expect(timer.callbacks.size).toBe(1)

        controller.stop()
        expect(timer.callbacks.size).toBe(0)
        expect(() => controller.assertActive()).toThrow("not active")
    })

    test("marks the binding revoked when Host rejects a heartbeat", async () => {
        const timer = new FakeTimer()
        const onRevoked = mock(() => {})
        const controller = new IntentLeaseController({
            heartbeatIntervalMs: 1_000,
            leaseDurationMs: 30_000,
            heartbeat: async () => {
                throw new Error("Lease expired")
            },
            timer,
            onRevoked,
        })
        controller.bind(lease())
        timer.fire()
        await Promise.resolve()
        await Promise.resolve()
        expect(onRevoked).toHaveBeenCalledTimes(1)
        expect(timer.callbacks.size).toBe(0)
        expect(controller.getBinding()).toBeUndefined()
        expect(() => controller.assertActive()).toThrow("not active")
    })

    test("does not restore a binding when stop occurs during a pending heartbeat", async () => {
        const timer = new FakeTimer()
        const pending = deferred<IntentLease>()
        const controller = new IntentLeaseController({
            heartbeatIntervalMs: 1_000,
            leaseDurationMs: 30_000,
            heartbeat: () => pending.promise,
            timer,
        })
        controller.bind(lease())
        timer.fire()
        controller.stop()
        pending.resolve(lease(2))
        await Promise.resolve()
        await Promise.resolve()
        expect(controller.getBinding()).toBeUndefined()
        expect(timer.callbacks.size).toBe(0)
    })

    test("does not let an old heartbeat overwrite a newly bound Lease", async () => {
        const timer = new FakeTimer()
        const pending = deferred<IntentLease>()
        const replacementPending = deferred<IntentLease>()
        let call = 0
        const controller = new IntentLeaseController({
            heartbeatIntervalMs: 1_000,
            leaseDurationMs: 30_000,
            heartbeat: () => (++call === 1 ? pending.promise : replacementPending.promise),
            timer,
        })
        controller.bind(lease())
        timer.fire()
        const replacement = {
            ...lease(7),
            intentId: "intent-b",
            token: "replacement-token",
            generation: 2,
        }
        controller.bind(replacement)
        timer.fire()
        expect(call).toBe(2)
        replacementPending.resolve({ ...replacement, version: 8 })
        pending.resolve(lease(2))
        await Promise.resolve()
        await Promise.resolve()
        expect(controller.getBinding()).toEqual({ ...replacement, version: 8 })
    })

    test("challenge completion stop invalidates a pending heartbeat", async () => {
        const timer = new FakeTimer()
        const pending = deferred<IntentLease>()
        const controller = new IntentLeaseController({
            heartbeatIntervalMs: 1_000,
            leaseDurationMs: 30_000,
            heartbeat: () => pending.promise,
            timer,
        })
        controller.bind(lease())
        timer.fire()
        controller.stop()
        pending.resolve(lease(9))
        await Promise.resolve()
        await Promise.resolve()
        expect(controller.getActiveBinding()).toBeUndefined()
    })
})
