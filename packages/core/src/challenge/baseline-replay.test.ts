import { describe, expect, test } from "bun:test"
import completedFixtureJson from "./fixtures/baseline-replay/completed.json"
import interruptedFixtureJson from "./fixtures/baseline-replay/interrupted.json"
import { assertBaselineReplayFixtureSanitized, computeBaselineReplayMetrics, parseBaselineReplayFixture } from "./baseline-replay"

function createEmptyFixture(): Record<string, unknown> {
    return {
        version: 1,
        fixtureId: "validation",
        challengeId: "validation",
        capturedAt: "2026-01-03T00:00:00.000Z",
        solvers: [],
        memory: [],
        ideas: [],
        submissions: [],
    }
}

describe("baseline replay metrics", () => {
    test("computes deterministic metrics for a completed fixture", () => {
        const fixture = parseBaselineReplayFixture(completedFixtureJson)
        expect(() => assertBaselineReplayFixtureSanitized(fixture)).not.toThrow()
        const first = computeBaselineReplayMetrics(fixture)
        const second = computeBaselineReplayMetrics(fixture)

        expect(second).toEqual(first)
        expect(first).toEqual({
            fixtureId: "baseline-completed-v1",
            solverCount: 2,
            interruptedSolverCount: 0,
            toolCallCount: 5,
            duplicateToolCallCount: 1,
            duplicateToolCallRate: 0.2,
            solverRoutePairCount: 1,
            solverRouteOverlapRate: 1 / 3,
            timeToFirstFlagMs: 360000,
            uniqueCorrectFlagCount: 1,
            confirmedFindingCount: 2,
            totalTokens: 1000000,
            tokenCoverage: "complete",
            flagsPerMillionTokens: 1,
            confirmedFindingsPerMillionTokens: 2,
        })
    })

    test("handles an interrupted solver with missing tokens and no flag", () => {
        const fixture = parseBaselineReplayFixture(interruptedFixtureJson)
        expect(() => assertBaselineReplayFixtureSanitized(fixture)).not.toThrow()
        const metrics = computeBaselineReplayMetrics(fixture)

        expect(metrics.interruptedSolverCount).toBe(1)
        expect(metrics.timeToFirstFlagMs).toBeNull()
        expect(metrics.totalTokens).toBeNull()
        expect(metrics.tokenCoverage).toBe("missing")
        expect(metrics.flagsPerMillionTokens).toBeNull()
        expect(metrics.confirmedFindingsPerMillionTokens).toBeNull()
    })

    test("returns defined zero-denominator behavior for an empty sample", () => {
        const fixture = parseBaselineReplayFixture({
            version: 1,
            fixtureId: "empty",
            challengeId: "empty",
            capturedAt: "2026-01-03T00:00:00.000Z",
            solvers: [],
            memory: [],
            ideas: [],
            submissions: [],
        })

        expect(computeBaselineReplayMetrics(fixture)).toEqual({
            fixtureId: "empty",
            solverCount: 0,
            interruptedSolverCount: 0,
            toolCallCount: 0,
            duplicateToolCallCount: 0,
            duplicateToolCallRate: 0,
            solverRoutePairCount: 0,
            solverRouteOverlapRate: 0,
            timeToFirstFlagMs: null,
            uniqueCorrectFlagCount: 0,
            confirmedFindingCount: 0,
            totalTokens: null,
            tokenCoverage: "missing",
            flagsPerMillionTokens: null,
            confirmedFindingsPerMillionTokens: null,
        })
    })

    test("rejects correct submissions without a redacted flag fingerprint", () => {
        expect(() =>
            parseBaselineReplayFixture({
                ...createEmptyFixture(),
                submissions: [
                    {
                        id: "submission",
                        submittedAt: "2026-01-03T00:00:01.000Z",
                        correct: true,
                    },
                ],
            }),
        ).toThrow("requires sha256 flagFingerprint")
    })

    test("rejects arbitrary and plaintext flag fingerprints", () => {
        for (const flagFingerprint of ["sha256:not-a-hash", "flag{plaintext}"]) {
            expect(() =>
                parseBaselineReplayFixture({
                    ...createEmptyFixture(),
                    submissions: [
                        {
                            id: "submission",
                            submittedAt: "2026-01-03T00:00:01.000Z",
                            correct: true,
                            flagFingerprint,
                        },
                    ],
                }),
            ).toThrow("must match sha256:<64 hex>")
        }
    })

    test("keeps business id arguments in tool call signatures", () => {
        const fixture = parseBaselineReplayFixture({
            ...createEmptyFixture(),
            solvers: [
                {
                    solverId: "solver",
                    startedAt: "2026-01-03T00:00:00.000Z",
                    outcome: "completed",
                    usage: {
                        input: 1,
                        output: 1,
                        cache_read: 0,
                        cache_write: 0,
                        reasoning: 0,
                        total: 2,
                    },
                    jsonl: [
                        {
                            type: "message",
                            message: {
                                role: "assistant",
                                content: [
                                    { type: "toolCall", id: "transport-1", name: "read_record", arguments: { id: "business-a" } },
                                    { type: "toolCall", id: "transport-2", name: "read_record", arguments: { id: "business-b" } },
                                ],
                            },
                        },
                    ],
                },
            ],
        })

        const metrics = computeBaselineReplayMetrics(fixture)
        expect(metrics.toolCallCount).toBe(2)
        expect(metrics.duplicateToolCallCount).toBe(0)
        expect(metrics.duplicateToolCallRate).toBe(0)
    })

    test("deduplicates confirmed findings by kind and normalized content", () => {
        const baseMemory = {
            challengeId: "validation",
            kind: "fact",
            refs: [],
            source: "solver:test",
            created_at: "2026-01-03T00:00:00.000Z",
            updated_at: "2026-01-03T00:00:00.000Z",
        }
        const fixture = parseBaselineReplayFixture({
            ...createEmptyFixture(),
            memory: [
                { ...baseMemory, id: "memory-a", content: "  Upload endpoint accepts PNG files. " },
                { ...baseMemory, id: "memory-b", content: "upload   ENDPOINT accepts png files." },
                { ...baseMemory, id: "memory-c", kind: "evidence", content: "upload endpoint accepts png files." },
            ],
        })

        expect(computeBaselineReplayMetrics(fixture).confirmedFindingCount).toBe(2)
    })

    test("rejects invalid usage, duplicate solvers, and unknown submission solvers", () => {
        const solver = {
            solverId: "solver-a",
            startedAt: "2026-01-03T00:00:00.000Z",
            outcome: "completed",
            jsonl: [],
        }
        expect(() =>
            parseBaselineReplayFixture({
                ...createEmptyFixture(),
                solvers: [{ ...solver, usage: { input: -1, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, total: 0 } }],
            }),
        ).toThrow("finite non-negative")
        expect(() =>
            parseBaselineReplayFixture({
                ...createEmptyFixture(),
                solvers: [
                    {
                        ...solver,
                        usage: { input: Number.NaN, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, total: 0 },
                    },
                ],
            }),
        ).toThrow("finite non-negative")
        expect(() =>
            parseBaselineReplayFixture({
                ...createEmptyFixture(),
                solvers: [solver, solver],
            }),
        ).toThrow("duplicate solverId")
        expect(() =>
            parseBaselineReplayFixture({
                ...createEmptyFixture(),
                solvers: [solver],
                submissions: [
                    {
                        id: "submission",
                        solverId: "solver-missing",
                        submittedAt: "2026-01-03T00:00:01.000Z",
                        correct: false,
                    },
                ],
            }),
        ).toThrow("references unknown solver")
    })

    test("rejects invalid submission, memory, and idea fields during parsing", () => {
        expect(() =>
            parseBaselineReplayFixture({
                ...createEmptyFixture(),
                submissions: [{ id: "submission", submittedAt: "2026-01-03T00:00:01.000Z", correct: "false" }],
            }),
        ).toThrow("correct must be a boolean")
        expect(() =>
            parseBaselineReplayFixture({
                ...createEmptyFixture(),
                memory: [
                    {
                        id: "memory",
                        challengeId: "validation",
                        kind: "fact",
                        content: "",
                        refs: [],
                        source: "solver:test",
                        created_at: "not-a-time",
                        updated_at: "2026-01-03T00:00:00.000Z",
                    },
                ],
            }),
        ).toThrow("content is required")
        expect(() =>
            parseBaselineReplayFixture({
                ...createEmptyFixture(),
                ideas: [
                    {
                        id: "idea",
                        content: "Check endpoint",
                        normalized: "check endpoint",
                        status: "unknown",
                        result: "",
                        created_at: "2026-01-03T00:00:00.000Z",
                        updated_at: "2026-01-03T00:00:00.000Z",
                    },
                ],
            }),
        ).toThrow("status is invalid")
        expect(() =>
            parseBaselineReplayFixture({
                ...createEmptyFixture(),
                ideas: [
                    {
                        id: "idea",
                        content: "Check endpoint",
                        normalized: "check endpoint",
                        status: "pending",
                        result: "",
                        created_at: "not-a-time",
                        updated_at: "2026-01-03T00:00:00.000Z",
                    },
                ],
            }),
        ).toThrow("invalid timestamp")
    })

    test("detects plaintext flags and sensitive host paths", () => {
        const fixture = parseBaselineReplayFixture({
            version: 1,
            fixtureId: "unsafe",
            challengeId: "unsafe",
            capturedAt: "2026-01-03T00:00:00.000Z",
            solvers: [],
            memory: [
                {
                    id: "memory",
                    challengeId: "unsafe",
                    kind: "note",
                    content: "flag{plaintext} at C:\\Users\\operator\\secret.txt",
                    refs: [],
                    source: "test",
                    created_at: "2026-01-03T00:00:00.000Z",
                    updated_at: "2026-01-03T00:00:00.000Z",
                },
            ],
            ideas: [],
            submissions: [],
        })

        expect(() => assertBaselineReplayFixtureSanitized(fixture)).toThrow("sensitive plaintext flag")
    })
})
