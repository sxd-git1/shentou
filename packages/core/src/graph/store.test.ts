import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import type { IdeaRecord, MemoryEntry } from "../challenge/memory"
import { buildShadowMigration } from "./migration"
import { GraphStore } from "./store"
import { GRAPH_SCHEMA_V1_SQL, GRAPH_SCHEMA_V2_SQL, GRAPH_SCHEMA_V3_SQL, GRAPH_SCHEMA_V4_SQL, GRAPH_SCHEMA_V5_SQL } from "./schema"

const createdDirectories: string[] = []
const timestamp = "2026-06-14T00:00:00.000Z"

function snapshot(challengeId: string, suffix: string, capturedAt = timestamp) {
    const memory: MemoryEntry[] = [
        {
            id: `mem-${suffix}`,
            challengeId,
            kind: "fact",
            content: `fact ${suffix}`,
            refs: [],
            source: `solver-${suffix}`,
            created_at: timestamp,
            updated_at: timestamp,
        },
    ]
    const ideas: IdeaRecord[] = [
        {
            id: `idea-${suffix}`,
            content: `idea ${suffix}`,
            normalized: `idea ${suffix}`,
            status: "pending",
            result: "",
            created_at: timestamp,
            updated_at: timestamp,
        },
    ]
    return buildShadowMigration({ challengeId, capturedAt, memory, ideas })
}

async function temporaryDatabasePath(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "cairnpilot-graph-store-"))
    createdDirectories.push(directory)
    return join(directory, "graph.db")
}

async function expectEntityIdConflict(entityType: "fact" | "hint" | "intent"): Promise<void> {
    const store = new GraphStore(await temporaryDatabasePath())
    store.initialize()
    const challengeA = snapshot("challenge-a", "a", "2026-06-14T00:00:00.000Z")
    const challengeB = snapshot("challenge-b", "b", "2026-06-14T00:01:00.000Z")
    if (entityType === "hint") {
        challengeA.batch.hints.push({
            id: "hint-a",
            challengeId: "challenge-a",
            content: "hint a",
            creator: "solver-a",
            sourceMemoryIds: ["mem-hint-a"],
            fingerprint: "hint-fingerprint-a",
            createdAt: timestamp,
        })
        challengeB.batch.hints.push({
            ...challengeA.batch.hints[0],
            challengeId: "challenge-b",
            content: "hint b",
            fingerprint: "hint-fingerprint-b",
        })
    } else if (entityType === "fact") {
        challengeB.batch.facts[0].id = challengeA.batch.facts[0].id
    } else {
        challengeB.batch.intents[0].id = challengeA.batch.intents[0].id
    }

    store.applyShadowMigration(challengeA.batch)
    const sequenceBefore = store.getLatestEventSequence()
    expect(() => store.applyShadowMigration(challengeB.batch)).toThrow(`belongs to challenge challenge-a`)
    expect(store.readChallengeGraph("challenge-b")).toEqual({
        challengeId: "challenge-b",
        facts: [],
        hints: [],
        intents: [],
        goalState: undefined,
    })
    expect(store.readCurrentSnapshot("challenge-b")).toBeUndefined()
    expect(store.getLatestEventSequence()).toBe(sequenceBefore)
    store.close()
}

afterEach(async () => {
    await Promise.all(
        createdDirectories
            .splice(0)
            .map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })),
    )
})

describe("GraphStore", () => {
    test("initialize is repeatable and enables WAL, foreign keys, and schema versioning", async () => {
        const store = new GraphStore(await temporaryDatabasePath())
        store.initialize()
        store.initialize()

        expect(store.readPragmas()).toEqual({
            journalMode: "wal",
            foreignKeys: true,
            schemaVersion: 6,
        })
        store.close()
    })

    test("creates new databases directly at v6 and rejects direct applied Proposal inserts", async () => {
        const databasePath = await temporaryDatabasePath()
        const store = new GraphStore(databasePath)
        store.initialize()
        store.close()

        const database = new Database(databasePath)
        expect(database.query("PRAGMA user_version").get()).toEqual({ user_version: 6 })
        expect(database.query("SELECT version FROM schema_versions ORDER BY version").all()).toEqual(
            [1, 2, 3, 4, 5, 6].map((version) => ({ version })),
        )
        expect(
            database
                .query(
                    `SELECT name FROM sqlite_master
                     WHERE type = 'table' AND name IN (
                         'reason_proposal_applications',
                         'reason_proposal_intent_results',
                         'reason_proposal_supersede_results',
                         'reason_proposal_stale_reasons'
                     ) ORDER BY name`,
                )
                .all(),
        ).toEqual([
            { name: "reason_proposal_applications" },
            { name: "reason_proposal_intent_results" },
            { name: "reason_proposal_stale_reasons" },
            { name: "reason_proposal_supersede_results" },
        ])
        database.query("INSERT INTO challenges (id) VALUES (?)").run("challenge-a")
        expect(() =>
            database
                .query(
                    `INSERT INTO reason_proposals
                     (id, challenge_id, status, reason_lease_generation, base_event_sequence, context_fingerprint,
                      rationale_summary, model, provider, prompt_version, created_at)
                     VALUES (?, ?, 'applied', 1, 0, ?, ?, ?, ?, ?, ?)`,
                )
                .run("proposal-direct-applied", "challenge-a", "context", "rationale", "model", "provider", "reason-v1", timestamp),
        ).toThrow("must be inserted as proposed or rejected")
        database
            .query(
                `INSERT INTO reason_proposals
                 (id, challenge_id, status, reason_lease_generation, base_event_sequence, context_fingerprint,
                  rationale_summary, model, provider, prompt_version, created_at)
                 VALUES (?, ?, 'rejected', 1, 0, ?, ?, ?, ?, ?, ?)`,
            )
            .run("proposal-rejected", "challenge-a", "context", "rationale", "model", "provider", "reason-v1", timestamp)
        expect(() =>
            database
                .query(
                    `INSERT INTO reason_proposal_applications
                     (challenge_id, proposal_id, idempotency_key, status, applied_at, actor_id,
                      base_event_sequence, applied_event_sequence)
                     VALUES (?, ?, ?, 'applied', ?, ?, 0, 0)`,
                )
                .run("challenge-a", "proposal-rejected", "apply-rejected", timestamp, "host"),
        ).toThrow("requires a proposed proposal")
        database.close()
    })

    test("rejects a database schema newer than the supported version", async () => {
        const databasePath = await temporaryDatabasePath()
        const database = new Database(databasePath)
        database.exec("PRAGMA user_version = 7")
        database.close()

        const store = new GraphStore(databasePath)
        expect(() => store.initialize()).toThrow("newer than supported")
        store.close()
    })

    test("upgrades a v1 database transactionally and preserves existing data", async () => {
        const databasePath = await temporaryDatabasePath()
        const database = new Database(databasePath)
        database.exec("PRAGMA foreign_keys = ON")
        database.exec(GRAPH_SCHEMA_V1_SQL)
        database.query("INSERT INTO challenges (id) VALUES (?)").run("challenge-a")
        database.exec("PRAGMA user_version = 1")
        database.close()

        const store = new GraphStore(databasePath)
        store.initialize()

        expect(store.readPragmas().schemaVersion).toBe(6)
        expect(store.readServiceGraph("challenge-a").challengeId).toBe("challenge-a")
        store.close()
    })

    test("rolls back a failed v1 to v2 migration without advancing user_version", async () => {
        const databasePath = await temporaryDatabasePath()
        const database = new Database(databasePath)
        database.exec(GRAPH_SCHEMA_V1_SQL)
        database.exec("CREATE TABLE fact_candidates (id TEXT PRIMARY KEY)")
        database.exec("PRAGMA user_version = 1")
        database.close()

        const store = new GraphStore(databasePath)
        expect(() => store.initialize()).toThrow()
        store.close()

        const reopened = new Database(databasePath)
        expect(reopened.query("PRAGMA user_version").get()).toEqual({ user_version: 1 })
        expect(reopened.query("SELECT version FROM schema_versions ORDER BY version").all()).not.toContainEqual({ version: 2 })
        reopened.close()
    })

    test("upgrades a v2 database to v3 and restores Claim state after reopen", async () => {
        const databasePath = await temporaryDatabasePath()
        const database = new Database(databasePath)
        database.exec(GRAPH_SCHEMA_V1_SQL)
        database.exec(GRAPH_SCHEMA_V2_SQL)
        database.query("INSERT INTO challenges (id) VALUES (?)").run("challenge-a")
        database.exec("PRAGMA user_version = 2")
        database.close()

        const store = new GraphStore(databasePath)
        store.initialize()
        expect(store.readPragmas().schemaVersion).toBe(6)
        expect(store.readClaims("challenge-a")).toEqual([])
        store.close()

        const reopened = new GraphStore(databasePath)
        reopened.initialize()
        expect(reopened.readPragmas().schemaVersion).toBe(6)
        reopened.close()
    })

    test("upgrades v3 to v4 transactionally and preserves existing events and Claims", async () => {
        const databasePath = await temporaryDatabasePath()
        const database = new Database(databasePath)
        database.exec(GRAPH_SCHEMA_V1_SQL)
        database.exec(GRAPH_SCHEMA_V2_SQL)
        database.exec(GRAPH_SCHEMA_V3_SQL)
        database.query("INSERT INTO challenges (id) VALUES (?)").run("challenge-a")
        database.query(
            "INSERT INTO graph_events (challenge_id, type, entity_id, actor_id, idempotency_key, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run("challenge-a", "existing", "entity-a", "host", "existing-event", "{}", timestamp)
        database.exec("PRAGMA user_version = 3")
        database.close()

        const store = new GraphStore(databasePath)
        store.initialize()
        expect(store.readPragmas().schemaVersion).toBe(6)
        expect(store.readEventsAfter("challenge-a", 0).map((event) => event.type)).toContain("existing")
        expect(store.readReasonTriggers("challenge-a", 10)).toEqual([])
        store.close()

        const reopened = new GraphStore(databasePath)
        reopened.initialize()
        expect(reopened.readPragmas().schemaVersion).toBe(6)
        reopened.close()
    })

    test("rolls back a failed v3 to v4 migration without advancing user_version", async () => {
        const databasePath = await temporaryDatabasePath()
        const database = new Database(databasePath)
        database.exec(GRAPH_SCHEMA_V1_SQL)
        database.exec(GRAPH_SCHEMA_V2_SQL)
        database.exec(GRAPH_SCHEMA_V3_SQL)
        database.exec("CREATE TABLE reason_triggers (id TEXT PRIMARY KEY)")
        database.exec("PRAGMA user_version = 3")
        database.close()

        const store = new GraphStore(databasePath)
        expect(() => store.initialize()).toThrow()
        store.close()
        const reopened = new Database(databasePath)
        expect(reopened.query("PRAGMA user_version").get()).toEqual({ user_version: 3 })
        reopened.close()
    })

    test("upgrades v4 to v5 transactionally and preserves Reason control state", async () => {
        const databasePath = await temporaryDatabasePath()
        const database = new Database(databasePath)
        database.exec(GRAPH_SCHEMA_V1_SQL)
        database.exec(GRAPH_SCHEMA_V2_SQL)
        database.exec(GRAPH_SCHEMA_V3_SQL)
        database.exec(GRAPH_SCHEMA_V4_SQL)
        database.query("INSERT INTO challenges (id) VALUES (?)").run("challenge-a")
        database.query(
            "INSERT INTO graph_events (challenge_id, type, entity_id, actor_id, idempotency_key, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run("challenge-a", "existing", "entity-a", "host", "existing-v4-event", "{}", timestamp)
        database.exec("PRAGMA user_version = 4")
        database.close()

        const store = new GraphStore(databasePath)
        store.initialize()
        expect(store.readPragmas().schemaVersion).toBe(6)
        expect(store.readEventsAfter("challenge-a", 0).map((event) => event.type)).toContain("existing")
        expect(store.listReasonProposals("challenge-a", 10)).toEqual([])
        store.close()
    })

    test("rolls back a failed v4 to v5 migration without advancing user_version", async () => {
        const databasePath = await temporaryDatabasePath()
        const database = new Database(databasePath)
        database.exec(GRAPH_SCHEMA_V1_SQL)
        database.exec(GRAPH_SCHEMA_V2_SQL)
        database.exec(GRAPH_SCHEMA_V3_SQL)
        database.exec(GRAPH_SCHEMA_V4_SQL)
        database.exec("CREATE TABLE reason_proposals (id TEXT PRIMARY KEY)")
        database.exec("PRAGMA user_version = 4")
        database.close()

        const store = new GraphStore(databasePath)
        expect(() => store.initialize()).toThrow()
        store.close()
        const reopened = new Database(databasePath)
        expect(reopened.query("PRAGMA user_version").get()).toEqual({ user_version: 4 })
        reopened.close()
    })

    test("upgrades v5 to v6 transactionally and preserves real Proposal, Trigger, and Event rows", async () => {
        const databasePath = await temporaryDatabasePath()
        const database = new Database(databasePath)
        database.exec(GRAPH_SCHEMA_V1_SQL)
        database.exec(GRAPH_SCHEMA_V2_SQL)
        database.exec(GRAPH_SCHEMA_V3_SQL)
        database.exec(GRAPH_SCHEMA_V4_SQL)
        database.exec(GRAPH_SCHEMA_V5_SQL)
        for (const version of [1, 2, 3, 4, 5]) {
            database.query("INSERT INTO schema_versions (version, applied_at) VALUES (?, ?)").run(version, timestamp)
        }
        database.query("INSERT INTO challenges (id) VALUES (?)").run("challenge-a")
        const event = database.query(
            `INSERT INTO graph_events
             (challenge_id, type, entity_id, actor_id, idempotency_key, payload_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run("challenge-a", "reason_seed", "challenge-a", "host", "v5-event", "{}", timestamp)
        const eventSequence = Number(event.lastInsertRowid)
        database.query(
            `INSERT INTO reason_triggers
             (id, challenge_id, reason, source_event_sequence, source_entity_id, payload_fingerprint,
              status, attempt_count, not_before, created_at, updated_at, completed_at)
             VALUES (?, ?, 'initial_reason', ?, ?, ?, 'completed', 0, ?, ?, ?, ?)`,
        ).run("trigger-v5", "challenge-a", eventSequence, "challenge-a", "trigger-fingerprint", timestamp, timestamp, timestamp, timestamp)
        database.query(
            `INSERT INTO reason_proposals
             (id, challenge_id, status, reason_lease_generation, base_event_sequence, context_fingerprint,
              rationale_summary, model, provider, prompt_version, created_at)
             VALUES (?, ?, 'proposed', 1, ?, ?, ?, ?, ?, ?, ?)`,
        ).run("proposal-v5", "challenge-a", eventSequence, "context-v5", "rationale-v5", "model-v5", "provider-v5", "reason-v1", timestamp)
        database.query(
            "INSERT INTO reason_proposal_triggers (challenge_id, proposal_id, trigger_id) VALUES (?, ?, ?)",
        ).run("challenge-a", "proposal-v5", "trigger-v5")
        database.exec("PRAGMA user_version = 5")
        database.close()

        const store = new GraphStore(databasePath)
        store.initialize()
        expect(store.readPragmas().schemaVersion).toBe(6)
        expect(store.readEventsAfter("challenge-a", 0)).toContainEqual(expect.objectContaining({ sequence: eventSequence, type: "reason_seed" }))
        expect(store.readReasonTriggers("challenge-a", 10)).toContainEqual(expect.objectContaining({ id: "trigger-v5", status: "completed" }))
        expect(store.readReasonProposal("challenge-a", "proposal-v5")).toMatchObject({
            id: "proposal-v5",
            status: "proposed",
            sourceTriggerIds: ["trigger-v5"],
            contextFingerprint: "context-v5",
        })
        store.close()

        const reopened = new Database(databasePath)
        expect(reopened.query("SELECT version FROM schema_versions ORDER BY version").all()).toEqual(
            [1, 2, 3, 4, 5, 6].map((version) => ({ version })),
        )
        expect(() =>
            reopened.query("UPDATE reason_proposals SET status = 'applied' WHERE id = ?").run("proposal-v5"),
        ).toThrow("requires an apply record")
        reopened.close()
    })

    test("rolls back a failed v5 to v6 migration without advancing user_version", async () => {
        const databasePath = await temporaryDatabasePath()
        const database = new Database(databasePath)
        database.exec(GRAPH_SCHEMA_V1_SQL)
        database.exec(GRAPH_SCHEMA_V2_SQL)
        database.exec(GRAPH_SCHEMA_V3_SQL)
        database.exec(GRAPH_SCHEMA_V4_SQL)
        database.exec(GRAPH_SCHEMA_V5_SQL)
        for (const version of [1, 2, 3, 4, 5]) {
            database.query("INSERT INTO schema_versions (version, applied_at) VALUES (?, ?)").run(version, timestamp)
        }
        database.query("INSERT INTO challenges (id) VALUES (?)").run("challenge-a")
        const event = database.query(
            `INSERT INTO graph_events
             (challenge_id, type, entity_id, actor_id, idempotency_key, payload_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run("challenge-a", "reason_seed", "challenge-a", "host", "v5-rollback-event", "{}", timestamp)
        const eventSequence = Number(event.lastInsertRowid)
        database.query(
            `INSERT INTO reason_triggers
             (id, challenge_id, reason, source_event_sequence, source_entity_id, payload_fingerprint,
              status, attempt_count, not_before, created_at, updated_at)
             VALUES (?, ?, 'initial_reason', ?, ?, ?, 'pending', 0, ?, ?, ?)`,
        ).run("trigger-v5", "challenge-a", eventSequence, "challenge-a", "rollback-trigger-fingerprint", timestamp, timestamp, timestamp)
        database.query(
            `INSERT INTO reason_proposals
             (id, challenge_id, status, reason_lease_generation, base_event_sequence, context_fingerprint,
              rationale_summary, model, provider, prompt_version, created_at)
             VALUES ('proposal-v5', 'challenge-a', 'proposed', 1, 0, 'rollback-context', 'rollback-rationale', 'model', 'provider', 'reason-v1', ?)`,
        ).run(timestamp)
        database.exec(
            `CREATE TRIGGER fail_v6_schema_version
             BEFORE INSERT ON schema_versions
             WHEN NEW.version = 6
             BEGIN
                 SELECT RAISE(ABORT, 'fail v6');
             END;`,
        )
        database.exec("PRAGMA user_version = 5")
        database.close()

        const store = new GraphStore(databasePath)
        expect(() => store.initialize()).toThrow()
        store.close()
        const reopened = new Database(databasePath)
        expect(reopened.query("PRAGMA user_version").get()).toEqual({ user_version: 5 })
        expect(reopened.query("SELECT version FROM schema_versions ORDER BY version").all()).toEqual(
            [1, 2, 3, 4, 5].map((version) => ({ version })),
        )
        expect(reopened.query("SELECT id FROM reason_proposals").all()).toEqual([{ id: "proposal-v5" }])
        expect(reopened.query("SELECT id FROM reason_triggers").all()).toEqual([{ id: "trigger-v5" }])
        expect(reopened.query("SELECT type FROM graph_events").all()).toEqual([{ type: "reason_seed" }])
        expect(
            reopened
                .query(
                    `SELECT name FROM sqlite_master
                     WHERE type = 'table' AND name IN (
                         'reason_proposal_applications',
                         'reason_proposal_intent_results',
                         'reason_proposal_supersede_results',
                         'reason_proposal_stale_reasons'
                     ) ORDER BY name`,
                )
                .all(),
        ).toEqual([])
        expect(
            reopened
                .query(
                    `SELECT name FROM sqlite_master
                     WHERE type = 'trigger' AND name IN ('reason_proposals_applied_reserved', 'reason_proposals_applied_update_reserved')
                     ORDER BY name`,
                )
                .all(),
        ).toEqual([{ name: "reason_proposals_applied_reserved" }, { name: "reason_proposals_applied_update_reserved" }])
        expect(
            reopened
                .query(
                    `SELECT name FROM sqlite_master
                     WHERE type = 'trigger' AND name IN (
                         'reason_proposals_applied_insert_forbidden',
                         'reason_proposal_applications_proposed_only',
                         'reason_proposals_status_apply_only'
                     ) ORDER BY name`,
                )
                .all(),
        ).toEqual([])
        reopened.close()
    })

    test("rolls back a failed v2 to v3 migration without advancing user_version", async () => {
        const databasePath = await temporaryDatabasePath()
        const database = new Database(databasePath)
        database.exec(GRAPH_SCHEMA_V1_SQL)
        database.exec(GRAPH_SCHEMA_V2_SQL)
        database.exec("CREATE TABLE intent_claims (id TEXT PRIMARY KEY)")
        database.exec("PRAGMA user_version = 2")
        database.close()

        const store = new GraphStore(databasePath)
        expect(() => store.initialize()).toThrow()
        store.close()

        const reopened = new Database(databasePath)
        expect(reopened.query("PRAGMA user_version").get()).toEqual({ user_version: 2 })
        expect(reopened.query("SELECT version FROM schema_versions ORDER BY version").all()).not.toContainEqual({ version: 3 })
        reopened.close()
    })

    test("rejects an invalid batch capturedAt before starting a snapshot transaction", async () => {
        const store = new GraphStore(await temporaryDatabasePath())
        store.initialize()
        const migration = snapshot("challenge-a", "a")
        migration.batch.capturedAt = "invalid"

        expect(() => store.applyShadowMigration(migration.batch)).toThrow("capturedAt must be a valid timestamp")
        expect(store.readCurrentSnapshot("challenge-a")).toBeUndefined()
        store.close()
    })

    test("restores graph state and monotonic event sequence after reopen", async () => {
        const databasePath = await temporaryDatabasePath()
        const firstMigration = snapshot("challenge-a", "a")
        const firstStore = new GraphStore(databasePath)
        firstStore.initialize()
        firstStore.applyShadowMigration(firstMigration.batch)
        const firstSequence = firstStore.getLatestEventSequence()
        const firstSnapshot = firstStore.readChallengeGraph("challenge-a")
        firstStore.close()

        const reopened = new GraphStore(databasePath)
        reopened.initialize()
        expect(reopened.readChallengeGraph("challenge-a")).toEqual(firstSnapshot)
        expect(reopened.getLatestEventSequence()).toBe(firstSequence)
        reopened.applyShadowMigration(snapshot("challenge-b", "b").batch)
        expect(reopened.getLatestEventSequence()).toBeGreaterThan(firstSequence)
        reopened.close()
    })

    test("enforces append-only events at the database boundary", async () => {
        const databasePath = await temporaryDatabasePath()
        const store = new GraphStore(databasePath)
        store.initialize()
        store.applyShadowMigration(snapshot("challenge-a", "a").batch)
        store.close()

        const database = new Database(databasePath)
        expect(() => database.query("UPDATE graph_events SET type = ? WHERE sequence = 1").run("modified")).toThrow(
            "graph events are append-only",
        )
        expect(() => database.query("DELETE FROM graph_events WHERE sequence = 1").run()).toThrow("graph events are append-only")
        database.close()
    })

    test("rolls back the complete transaction when a cross-challenge reference fails", async () => {
        const store = new GraphStore(await temporaryDatabasePath())
        store.initialize()
        const challengeB = snapshot("challenge-b", "b")
        store.applyShadowMigration(challengeB.batch)
        const eventSequenceBefore = store.getLatestEventSequence()

        const challengeA = snapshot("challenge-a", "a")
        challengeA.batch.intents[0].fromFactIds = [challengeB.batch.facts[0].id]

        expect(() => store.applyShadowMigration(challengeA.batch)).toThrow()
        expect(store.readChallengeGraph("challenge-a")).toEqual({
            challengeId: "challenge-a",
            facts: [],
            hints: [],
            intents: [],
            goalState: undefined,
        })
        expect(store.getLatestEventSequence()).toBe(eventSequenceBefore)
        store.close()
    })

    test("rejects a Fact ID already owned by another Challenge", async () => {
        await expectEntityIdConflict("fact")
    })

    test("rejects a Hint ID already owned by another Challenge", async () => {
        await expectEntityIdConflict("hint")
    })

    test("rejects an Intent ID already owned by another Challenge", async () => {
        await expectEntityIdConflict("intent")
    })

    test("restores intent result facts from the relation table and rejects cross-challenge results", async () => {
        const store = new GraphStore(await temporaryDatabasePath())
        store.initialize()
        const challengeA = snapshot("challenge-a", "a")
        challengeA.batch.intents[0].resultFactIds = [challengeA.batch.facts[0].id]
        store.applyShadowMigration(challengeA.batch)
        expect(store.readChallengeGraph("challenge-a").intents[0].resultFactIds).toEqual([challengeA.batch.facts[0].id])

        const challengeB = snapshot("challenge-b", "b")
        store.applyShadowMigration(challengeB.batch)
        const invalidUpdate = snapshot("challenge-a", "a", "2026-06-14T00:02:00.000Z")
        invalidUpdate.batch.intents[0].resultFactIds = [challengeB.batch.facts[0].id]
        invalidUpdate.batch.snapshotFingerprint = `${invalidUpdate.batch.snapshotFingerprint}-invalid-result`
        expect(() => store.applyShadowMigration(invalidUpdate.batch)).toThrow()
        expect(store.readChallengeGraph("challenge-a").intents[0].resultFactIds).toEqual([challengeA.batch.facts[0].id])
        store.close()
    })

    test("enforces Fact invalidation transitions and append-only evidence", async () => {
        const databasePath = await temporaryDatabasePath()
        const migration = snapshot("challenge-a", "a")
        const replacement = snapshot("challenge-a", "replacement").batch.facts[0]
        const finalReplacement = snapshot("challenge-a", "final").batch.facts[0]
        migration.batch.facts.push(replacement, finalReplacement)
        migration.batch.facts[0].evidenceRefs = ["evidence/first.txt"]

        const store = new GraphStore(databasePath)
        store.initialize()
        store.applyShadowMigration(migration.batch)
        const foreignChallenge = snapshot("challenge-b", "b")
        store.applyShadowMigration(foreignChallenge.batch)
        store.close()

        const database = new Database(databasePath)
        database.exec("PRAGMA foreign_keys = ON")
        expect(() =>
            database.query("UPDATE facts SET status = 'invalidated' WHERE id = ?").run(finalReplacement.id),
        ).toThrow()
        expect(() =>
            database
                .query("UPDATE facts SET status = 'invalidated', invalidated_by_fact_id = ? WHERE id = ?")
                .run(foreignChallenge.batch.facts[0].id, finalReplacement.id),
        ).toThrow("replacement fact must be active in the same challenge")
        database
            .query("UPDATE facts SET status = 'invalidated', invalidated_by_fact_id = ? WHERE id = ?")
            .run(finalReplacement.id, replacement.id)
        expect(() =>
            database
                .query("UPDATE facts SET status = 'invalidated', invalidated_by_fact_id = ? WHERE id = ?")
                .run(replacement.id, migration.batch.facts[0].id),
        ).toThrow("replacement fact must be active")
        database
            .query("UPDATE facts SET status = 'invalidated', invalidated_by_fact_id = ? WHERE id = ?")
            .run(finalReplacement.id, migration.batch.facts[0].id)
        expect(() =>
            database.query("UPDATE facts SET status = 'active', invalidated_by_fact_id = NULL WHERE id = ?").run(migration.batch.facts[0].id),
        ).toThrow()
        expect(() =>
            database.query("DELETE FROM fact_evidence WHERE fact_id = ?").run(migration.batch.facts[0].id),
        ).toThrow("fact evidence is append-only")
        expect(() =>
            database.query("UPDATE fact_evidence SET evidence_ref = ? WHERE fact_id = ?").run("replacement", migration.batch.facts[0].id),
        ).toThrow("fact evidence is append-only")
        database.close()
    })

    test("converges later snapshots to the latest Idea status and merged Fact provenance", async () => {
        const store = new GraphStore(await temporaryDatabasePath())
        store.initialize()
        const first = snapshot("challenge-a", "a")
        first.batch.facts[0].evidenceRefs = ["evidence/first.txt"]
        store.applyShadowMigration(first.batch)

        const laterMemory: MemoryEntry[] = [
            {
                id: "mem-a",
                challengeId: "challenge-a",
                kind: "fact",
                content: "fact a",
                refs: ["evidence/first.txt"],
                source: "solver-a",
                created_at: timestamp,
                updated_at: timestamp,
            },
            {
                id: "mem-a-duplicate",
                challengeId: "challenge-a",
                kind: "fact",
                content: "  FACT   A ",
                refs: ["evidence/second.txt"],
                source: "solver-b",
                created_at: timestamp,
                updated_at: "2026-06-14T00:01:00.000Z",
            },
        ]
        const laterIdeas: IdeaRecord[] = [
            {
                id: "idea-a",
                content: "idea a",
                normalized: "idea a",
                status: "verified",
                result: "confirmed",
                created_at: timestamp,
                updated_at: "2026-06-14T00:01:00.000Z",
            },
        ]
        const later = buildShadowMigration({
            challengeId: "challenge-a",
            capturedAt: "2026-06-14T00:01:00.000Z",
            memory: laterMemory,
            ideas: laterIdeas,
        })
        store.applyShadowMigration(later.batch)

        const current = store.readChallengeGraph("challenge-a")
        expect(current.intents).toHaveLength(1)
        expect(current.intents[0]).toMatchObject({ status: "concluded", outcome: "success" })
        expect(current.facts).toHaveLength(1)
        expect(current.facts[0].sourceMemoryIds).toEqual(["mem-a", "mem-a-duplicate"])
        expect(current.facts[0].evidenceRefs).toEqual(["evidence/first.txt", "evidence/second.txt"])
        const intentAudit = store
            .readEventsAfter("challenge-a", 0)
            .filter((event) => event.type === "shadow_intent_imported")
            .at(-1)
        expect(intentAudit?.payload).toEqual({
            sourceIds: ["idea-a"],
            status: "concluded",
            outcome: "success",
            version: 1,
            sourceIdeaIds: ["idea-a"],
        })
        store.close()
    })

    test("retires objects removed from a later snapshot without presenting them as current", async () => {
        const store = new GraphStore(await temporaryDatabasePath())
        store.initialize()
        const initial = snapshot("challenge-a", "a")
        initial.batch.hints.push({
            id: "hint-a",
            challengeId: "challenge-a",
            content: "hint a",
            creator: "solver-a",
            sourceMemoryIds: ["mem-hint-a"],
            fingerprint: "hint-fingerprint-a",
            createdAt: timestamp,
        })
        store.applyShadowMigration(initial.batch)

        const empty = buildShadowMigration({
            challengeId: "challenge-a",
            capturedAt: "2026-06-14T00:01:00.000Z",
            memory: [],
            ideas: [],
        })
        const result = store.applyShadowMigration(empty.batch)

        expect(result).toMatchObject({ retiredFacts: 1, retiredHints: 1, retiredIntents: 1 })
        expect(store.readChallengeGraph("challenge-a")).toEqual({
            challengeId: "challenge-a",
            facts: [],
            hints: [],
            intents: [],
            goalState: undefined,
        })
        expect(store.readEventsAfter("challenge-a", 0).filter((event) => event.type.endsWith("_retired"))).toHaveLength(3)
        expect(store.applyShadowMigration(empty.batch)).toMatchObject({
            insertedFacts: 0,
            insertedHints: 0,
            insertedIntents: 0,
            insertedEvents: 0,
            retiredFacts: 0,
            retiredHints: 0,
            retiredIntents: 0,
        })
        store.close()
    })

    test("records A to empty to A as three explicit snapshot applications", async () => {
        const store = new GraphStore(await temporaryDatabasePath())
        store.initialize()
        const firstA = snapshot("challenge-a", "a", "2026-06-14T00:00:00.000Z")
        const empty = buildShadowMigration({
            challengeId: "challenge-a",
            capturedAt: "2026-06-14T00:01:00.000Z",
            memory: [],
            ideas: [],
        })
        const restoredA = snapshot("challenge-a", "a", "2026-06-14T00:02:00.000Z")

        expect(restoredA.batch.snapshotFingerprint).toBe(firstA.batch.snapshotFingerprint)
        store.applyShadowMigration(firstA.batch)
        store.applyShadowMigration(empty.batch)
        store.applyShadowMigration(restoredA.batch)

        const applications = store
            .readEventsAfter("challenge-a", 0)
            .filter((event) => event.type === "shadow_snapshot_applied")
        expect(applications).toHaveLength(3)
        expect(applications.map((event) => (event.payload as { snapshotFingerprint: string }).snapshotFingerprint)).toEqual([
            firstA.batch.snapshotFingerprint,
            empty.batch.snapshotFingerprint,
            restoredA.batch.snapshotFingerprint,
        ])
        expect(applications.map((event) => event.createdAt)).toEqual([
            firstA.batch.capturedAt,
            empty.batch.capturedAt,
            restoredA.batch.capturedAt,
        ])
        expect(store.readCurrentSnapshot("challenge-a")).toEqual({
            snapshotFingerprint: restoredA.batch.snapshotFingerprint,
            capturedAt: restoredA.batch.capturedAt,
        })
        expect(store.applyShadowMigration(restoredA.batch).snapshotApplied).toBeFalse()
        expect(store.readEventsAfter("challenge-a", 0).filter((event) => event.type === "shadow_snapshot_applied")).toHaveLength(3)
        store.close()
    })

    test("isolates entities and events for multiple challenges", async () => {
        const store = new GraphStore(await temporaryDatabasePath())
        store.initialize()
        store.applyShadowMigration(snapshot("challenge-a", "a").batch)
        store.applyShadowMigration(snapshot("challenge-b", "b").batch)

        const challengeA = store.readChallengeGraph("challenge-a")
        const challengeB = store.readChallengeGraph("challenge-b")
        expect(challengeA.facts).toHaveLength(1)
        expect(challengeA.intents).toHaveLength(1)
        expect(challengeB.facts).toHaveLength(1)
        expect(challengeB.intents).toHaveLength(1)
        expect(challengeA.facts[0].challengeId).toBe("challenge-a")
        expect(challengeB.facts[0].challengeId).toBe("challenge-b")
        expect(store.readEventsAfter("challenge-a", 0).every((event) => event.challengeId === "challenge-a")).toBeTrue()
        expect(store.readEventsAfter("challenge-b", 0).every((event) => event.challengeId === "challenge-b")).toBeTrue()
        store.close()
    })
})
