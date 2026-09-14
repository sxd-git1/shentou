import { describe, expect, test } from "bun:test"
import type { IntentLease } from "../graph/types"
import { IntentSessionController } from "./intent-session-controller"

function lease(intentId: string, generation: number, version = 1): IntentLease {
    return {
        challengeId: "challenge-a",
        intentId,
        solverId: "solver-a",
        token: `secret-${intentId}`,
        generation,
        leaseUntil: "2026-08-12T00:01:00.000Z",
        version,
    }
}

describe("IntentSessionController", () => {
    test("requires a concluded checkpoint and rejects old epochs after a switch", () => {
        const controller = new IntentSessionController()
        const oldTag = controller.bind(lease("intent-a", 1))
        expect(controller.isCurrent("solver-a", oldTag)).toBeTrue()
        expect(JSON.stringify(controller.get("solver-a"))).not.toContain("secret-intent-a")

        controller.finish("solver-a", true)
        expect(controller.isCurrent("solver-a", oldTag)).toBeFalse()
        const nextLease = lease("intent-b", 1, 3)
        const nextTag = controller.prepare(nextLease)
        expect(nextTag.sessionEpoch).toBe(oldTag.sessionEpoch + 1)
        controller.bind(nextLease, nextTag)
        expect(controller.isCurrent("solver-a", oldTag)).toBeFalse()
        expect(controller.isCurrent("solver-a", nextTag)).toBeTrue()
    })

    test("does not allow reuse after a plain release", () => {
        const controller = new IntentSessionController()
        controller.bind(lease("intent-a", 1))
        controller.finish("solver-a", false)
        expect(() => controller.prepare(lease("intent-b", 1))).toThrow("not safely reusable")
    })
})
