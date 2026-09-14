import { describe, expect, test } from "bun:test"
import { buildIntentFocusedContext } from "./context-builder"
import type { ChallengeGraphSnapshot, GraphFact, GraphIntent } from "./types"

const createdAt = "2026-08-12T00:00:00.000Z"

function intent(id: string, overrides: Partial<GraphIntent> = {}): GraphIntent {
    return {
        id, challengeId: "challenge-a", fromFactIds: [], sourceHintIds: [], objective: id, scope: "scope",
        capabilityTags: [], priority: 1, status: "open", resultFactIds: [], attemptCount: 0, version: 0,
        createdBy: "host", sourceIdeaIds: [], fingerprint: id, createdAt, updatedAt: createdAt, ...overrides,
    }
}

function fact(id: string, overrides: Partial<GraphFact> = {}): GraphFact {
    return {
        id, challengeId: "challenge-a", kind: "fact", statement: id, evidenceRefs: [], sourceMemoryIds: [],
        fingerprint: id, status: "active", observedAt: createdAt, createdAt, ...overrides,
    }
}

describe("buildIntentFocusedContext", () => {
    test("keeps the current Intent, its active dependency closure, source Hints, and active siblings only", () => {
        const parent = intent("parent", { fromFactIds: ["root"] })
        const current = intent("current", { fromFactIds: ["derived"], sourceHintIds: ["hint-a"] })
        const snapshot: ChallengeGraphSnapshot = {
            challengeId: "challenge-a",
            facts: [
                fact("root", { kind: "origin" }),
                fact("derived", { producedByIntentId: "parent" }),
                fact("invalid", { status: "invalidated", invalidatedByFactId: "derived" }),
                fact("unrelated"),
            ],
            hints: [
                { id: "hint-a", challengeId: "challenge-a", content: "source", creator: "host", sourceMemoryIds: [], fingerprint: "a", createdAt },
                { id: "hint-b", challengeId: "challenge-a", content: "other", creator: "host", sourceMemoryIds: [], fingerprint: "b", createdAt },
            ],
            intents: [parent, current, intent("sibling", { status: "running" }), intent("done", { status: "concluded" })],
        }
        const context = buildIntentFocusedContext(snapshot, "current", [], {})
        expect(context.intents[0]?.id).toBe("current")
        expect(context.facts.map((item) => item.id)).toEqual(["derived", "root"])
        expect(context.hints.map((item) => item.id)).toEqual(["hint-a"])
        expect(context.intents.map((item) => item.id)).toEqual(["current", "parent", "sibling"])
    })
})
