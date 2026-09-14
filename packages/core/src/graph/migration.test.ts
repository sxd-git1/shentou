import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { IdeaRecord, IdeaStatus, MemoryEntry, MemoryKind } from "../challenge/memory"
import { buildShadowMigration, runShadowMigration } from "./migration"
import { GraphStore } from "./store"

const createdDirectories: string[] = []
const timestamp = "2026-06-14T00:00:00.000Z"

function memory(id: string, kind: MemoryKind, content: string, refs: string[] = []): MemoryEntry {
    return {
        id,
        challengeId: "challenge-a",
        kind,
        content,
        refs,
        source: "solver-a",
        created_at: timestamp,
        updated_at: timestamp,
    }
}

function idea(id: string, status: IdeaStatus, content = `idea ${id}`): IdeaRecord {
    return {
        id,
        content,
        normalized: content.toLowerCase(),
        status,
        result: "",
        created_at: timestamp,
        updated_at: timestamp,
    }
}

async function temporaryDatabasePath(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "cairnpilot-graph-"))
    createdDirectories.push(directory)
    return join(directory, "graph.db")
}

afterEach(async () => {
    await Promise.all(
        createdDirectories
            .splice(0)
            .map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })),
    )
})

describe("shadow graph migration", () => {
    test("maps Memory and all Idea statuses without inventing an owner", () => {
        const input = {
            challengeId: "challenge-a",
            capturedAt: timestamp,
            memory: [
                memory("mem-fact", "fact", "Service is reachable"),
                memory("mem-evidence", "evidence", "Response header confirms server"),
                memory("mem-failure", "failure", "Anonymous login is rejected"),
                memory("mem-note", "note", "Continue from the login page"),
                memory("mem-hint", "hint", "Inspect the alternate endpoint"),
            ],
            ideas: [
                idea("idea-pending", "pending"),
                idea("idea-testing", "testing"),
                idea("idea-verified", "verified"),
                idea("idea-failed", "failed"),
                idea("idea-skipped", "skipped"),
            ],
        }

        const { batch, report } = buildShadowMigration(input)
        const intentsBySourceId = new Map(batch.intents.map((intent) => [intent.sourceIdeaIds[0], intent]))

        expect(batch.facts.map((fact) => fact.kind).sort()).toEqual(["evidence", "fact", "failure_boundary"])
        expect(batch.hints).toHaveLength(1)
        expect(batch.facts.some((fact) => fact.statement.includes("alternate endpoint"))).toBeFalse()
        expect(report.ignoredNoteCount).toBe(1)
        expect(intentsBySourceId.get("idea-pending")?.status).toBe("open")
        expect(intentsBySourceId.get("idea-testing")?.status).toBe("open")
        expect(intentsBySourceId.get("idea-testing")?.ownerSolverId).toBeUndefined()
        expect(intentsBySourceId.get("idea-verified")).toMatchObject({ status: "concluded", outcome: "success" })
        expect(intentsBySourceId.get("idea-failed")).toMatchObject({ status: "concluded", outcome: "failure" })
        expect(intentsBySourceId.get("idea-skipped")?.status).toBe("superseded")
        expect(report.statusMappingDifferenceCount).toBe(1)
    })

    test("uses deterministic IDs, merges semantic duplicates, and only verifies typed Memory references", () => {
        const firstInput = {
            challengeId: "challenge-a",
            capturedAt: timestamp,
            memory: [
                memory("mem-2", "fact", "  SAME   finding ", ["memory:mem-1", "memory:missing-memory", "evidence/http-1.txt"]),
                memory("mem-1", "fact", "same finding"),
                memory("mem-hint", "hint", "Try another route"),
            ],
            ideas: [idea("idea-2", "pending", "Enumerate route"), idea("idea-1", "pending", "  enumerate   ROUTE ")],
        }
        const secondInput = {
            ...firstInput,
            memory: [...firstInput.memory].reverse(),
            ideas: [...firstInput.ideas].reverse(),
        }

        const first = buildShadowMigration(firstInput)
        const second = buildShadowMigration(secondInput)

        expect(second).toEqual(first)
        expect(first.batch.facts).toHaveLength(1)
        expect(first.batch.intents).toHaveLength(1)
        expect(first.report.duplicateMergedCount).toBe(2)
        expect(first.report.missingMemoryReferenceCount).toBe(1)
        expect(first.report.unverifiableReferenceCount).toBe(1)
    })

    test("rejects Memory from another Challenge before creating a batch", () => {
        const foreignMemory = memory("mem-foreign", "fact", "Foreign fact")
        foreignMemory.challengeId = "challenge-b"

        expect(() =>
            buildShadowMigration({
                challengeId: "challenge-a",
                capturedAt: timestamp,
                memory: [foreignMemory],
                ideas: [],
            }),
        ).toThrow("belongs to a different challenge")
    })

    test("rejects an invalid capturedAt before creating a batch", () => {
        expect(() =>
            buildShadowMigration({
                challengeId: "challenge-a",
                capturedAt: "not-a-timestamp",
                memory: [],
                ideas: [],
            }),
        ).toThrow("capturedAt must be a valid timestamp")
    })

    test("repeating the same migration creates neither entities nor events twice", async () => {
        const databasePath = await temporaryDatabasePath()
        const migration = buildShadowMigration({
            challengeId: "challenge-a",
            capturedAt: timestamp,
            memory: [memory("mem-fact", "fact", "Stable fact"), memory("mem-hint", "hint", "Stable hint")],
            ideas: [idea("idea-pending", "pending")],
        })
        const store = new GraphStore(databasePath)
        store.initialize()

        expect(store.applyShadowMigration(migration.batch)).toEqual({
            insertedFacts: 1,
            insertedHints: 1,
            insertedIntents: 1,
            insertedEvents: 4,
            retiredFacts: 0,
            retiredHints: 0,
            retiredIntents: 0,
            snapshotApplied: true,
        })
        expect(store.applyShadowMigration(migration.batch)).toEqual({
            insertedFacts: 0,
            insertedHints: 0,
            insertedIntents: 0,
            insertedEvents: 0,
            retiredFacts: 0,
            retiredHints: 0,
            retiredIntents: 0,
            snapshotApplied: false,
        })
        expect(store.readEventsAfter("challenge-a", 0)).toHaveLength(4)
        store.close()
    })

    test("does not create a database when shadow mode is disabled", async () => {
        const directory = await mkdtemp(join(tmpdir(), "cairnpilot-graph-disabled-"))
        createdDirectories.push(directory)
        const databasePath = join(directory, "nested", "graph.db")

        const result = runShadowMigration({
            challengeId: "challenge-a",
            capturedAt: timestamp,
            memory: [],
            ideas: [],
            shadowEnabled: false,
            databasePath,
        })

        expect(result).toEqual({ enabled: false })
        expect(existsSync(databasePath)).toBeFalse()
        expect(existsSync(join(directory, "nested"))).toBeFalse()
    })
})
