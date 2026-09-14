import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { copyFile, mkdir, mkdtemp, open, readdir, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { MemoryEntry } from "../challenge/memory"
import { IntentLeaseReaper } from "../runtime/intent-lease-reaper"
import type { LeaseTimer } from "../runtime/intent-lease-controller"
import { buildShadowMigration } from "./migration"
import { GraphService, GraphServiceError, openGraphService } from "./service"
import { GraphStore } from "./store"
import type { GraphActor } from "./types"

const createdDirectories: string[] = []
const createdAt = "2026-06-14T00:00:00.000Z"

async function harness(
    options: {
        copyArtifactFile?: (sourcePath: string, temporaryPath: string) => Promise<void>
        createArtifactDirectory?: (path: string) => Promise<void>
        clock?: { now(): Date }
        tokenFactory?: () => string
        leaseTokenSecret?: string
    } = {},
) {
    const directory = await mkdtemp(join(tmpdir(), "cairnpilot-graph-service-"))
    createdDirectories.push(directory)
    const store = new GraphStore(join(directory, "graph.db"))
    store.initialize()
    return {
        directory,
        store,
        service: new GraphService(store, {
            artifactRoot: join(directory, "challenges"),
            copyArtifactFile: options.copyArtifactFile,
            createArtifactDirectory: options.createArtifactDirectory,
            clock: options.clock,
            tokenFactory: options.tokenFactory,
            leaseTokenSecret: options.leaseTokenSecret,
        }),
    }
}

function actor(challengeId = "challenge-a", role: GraphActor["role"] = "solver"): GraphActor {
    return { id: role === "host" ? "host-1" : "solver-1", role, challengeId }
}

function factInput(key: string, challengeId = "challenge-a") {
    return {
        actor: actor(challengeId),
        idempotencyKey: key,
        createdAt,
        kind: "fact" as const,
        statement: "service is reachable",
        confidence: 0.9,
        evidenceRefs: ["artifact/http.txt"],
    }
}

async function confirmedFact(service: GraphService, suffix: string, challengeId = "challenge-a") {
    const candidate = service.proposeFact({
        ...factInput(`propose-${suffix}`, challengeId),
        statement: `fact ${suffix}`,
    })
    return service.confirmFact({
        actor: actor(challengeId, "host"),
        candidateId: candidate.id,
        idempotencyKey: `confirm-${suffix}`,
        createdAt,
    })
}

function confirmedIntent(service: GraphService, suffix: string, challengeId = "challenge-a") {
    const candidate = service.proposeIntent({
        actor: actor(challengeId),
        idempotencyKey: `intent-candidate-${suffix}`,
        createdAt,
        objective: `objective ${suffix}`,
        scope: "web",
        confidence: 0.8,
    })
    return service.confirmIntent({
        actor: actor(challengeId, "host"),
        candidateId: candidate.id,
        idempotencyKey: `intent-confirm-${suffix}`,
        createdAt,
    })
}

afterEach(async () => {
    await Promise.all(
        createdDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })),
    )
})

describe("GraphService", () => {
    test("enforces idempotency for identical and conflicting payloads", async () => {
        const { store, service } = await harness()
        const first = service.proposeFact(factInput("same-key"))
        const repeated = service.proposeFact(factInput("same-key"))

        expect(repeated).toEqual(first)
        expect(store.readEventsAfter("challenge-a", 0)).toHaveLength(1)
        expect(() =>
            service.proposeFact({ ...factInput("same-key"), statement: "different statement" }),
        ).toThrow(new GraphServiceError("conflict", "idempotency key conflict for proposeFact"))
        store.close()
    })

    test("keeps Candidate identity separate and restricts confirmation to Host", async () => {
        const { store, service } = await harness()
        const candidate = service.proposeFact(factInput("candidate"))
        expect(() =>
            service.confirmFact({
                actor: actor(),
                candidateId: candidate.id,
                idempotencyKey: "solver-confirm",
                createdAt,
            }),
        ).toThrow("requires a host actor")

        const fact = service.confirmFact({
            actor: actor("challenge-a", "host"),
            candidateId: candidate.id,
            idempotencyKey: "host-confirm",
            createdAt,
        })
        expect(fact.id).not.toBe(candidate.id)
        expect(store.readFactCandidate("challenge-a", candidate.id)).toMatchObject({
            status: "confirmed",
            resultFactId: fact.id,
        })
        store.close()
    })

    test("confirms Intent, rejects Hint as fromFactId, and isolates Challenge references", async () => {
        const { store, service } = await harness()
        const fact = await confirmedFact(service, "local")
        const foreign = await confirmedFact(service, "foreign", "challenge-b")
        const hintMemory: MemoryEntry = {
            id: "memory-hint",
            challengeId: "challenge-a",
            kind: "hint",
            content: "inspect upload parser",
            refs: [],
            source: "observer",
            created_at: createdAt,
            updated_at: createdAt,
        }
        const shadow = buildShadowMigration({
            challengeId: "challenge-a",
            capturedAt: createdAt,
            memory: [hintMemory],
            ideas: [],
        })
        store.applyShadowMigration(shadow.batch)
        const hintId = shadow.batch.hints[0].id

        expect(() =>
            service.proposeIntent({
                actor: actor(),
                idempotencyKey: "hint-as-fact",
                createdAt,
                objective: "test route",
                scope: "web",
                confidence: 0.7,
                fromFactIds: [hintId],
            }),
        ).toThrow()
        expect(() =>
            service.proposeIntent({
                actor: actor(),
                idempotencyKey: "foreign-fact",
                createdAt,
                objective: "test route",
                scope: "web",
                confidence: 0.7,
                fromFactIds: [foreign.id],
            }),
        ).toThrow()

        const candidate = service.proposeIntent({
            actor: actor(),
            idempotencyKey: "intent",
            createdAt,
            objective: "test route",
            scope: "web",
            confidence: 0.7,
            fromFactIds: [fact.id],
            sourceHintIds: [hintId],
        })
        expect(() =>
            service.confirmIntent({
                actor: actor(),
                candidateId: candidate.id,
                idempotencyKey: "solver-intent-confirm",
                createdAt,
            }),
        ).toThrow("requires a host actor")
        const intent = service.confirmIntent({
            actor: actor("challenge-a", "host"),
            candidateId: candidate.id,
            idempotencyKey: "host-intent-confirm",
            createdAt,
        })
        expect(intent.id).not.toBe(candidate.id)
        expect(intent.fromFactIds).toEqual([fact.id])
        store.close()
    })

    test("appends Evidence idempotently and enforces valid Fact invalidation", async () => {
        const { store, service } = await harness()
        const oldFact = await confirmedFact(service, "old")
        const replacement = await confirmedFact(service, "replacement")
        const foreign = await confirmedFact(service, "foreign", "challenge-b")
        const evidenceInput = {
            actor: actor(),
            idempotencyKey: "append-evidence",
            createdAt,
            factId: oldFact.id,
            evidenceRef: "artifact/response.txt",
        }

        expect(service.appendFactEvidence(evidenceInput).appended).toBeTrue()
        expect(service.appendFactEvidence(evidenceInput).appended).toBeTrue()
        expect(store.readServiceGraph("challenge-a").facts.find((fact) => fact.id === oldFact.id)?.evidenceRefs).toContain(
            "artifact/response.txt",
        )
        expect(() =>
            service.invalidateFact({
                actor: actor(),
                idempotencyKey: "solver-invalidate",
                createdAt,
                factId: oldFact.id,
                replacementFactId: replacement.id,
            }),
        ).toThrow("requires a host actor")
        expect(() =>
            service.invalidateFact({
                actor: actor("challenge-a", "host"),
                idempotencyKey: "foreign-invalidate",
                createdAt,
                factId: oldFact.id,
                replacementFactId: foreign.id,
            }),
        ).toThrow()
        service.invalidateFact({
            actor: actor("challenge-a", "host"),
            idempotencyKey: "valid-invalidate",
            createdAt,
            factId: oldFact.id,
            replacementFactId: replacement.id,
        })
        expect(store.readServiceGraph("challenge-a").facts.find((fact) => fact.id === oldFact.id)).toMatchObject({
            status: "invalidated",
            invalidatedByFactId: replacement.id,
        })
        store.close()
    })

    test("validates artifact containment, existence, hash, size, and optional Intent ownership", async () => {
        const { directory, store, service } = await harness()
        const workspaceDirectory = join(directory, "workspace")
        await mkdir(workspaceDirectory, { recursive: true })
        const content = "sanitized artifact"
        await Bun.write(join(workspaceDirectory, "result.txt"), content)
        const sha256 = createHash("sha256").update(content).digest("hex")
        const base = {
            actor: actor(),
            createdAt,
            solverWorkspacePath: workspaceDirectory,
            sha256,
            size: Buffer.byteLength(content),
            mimeType: "text/plain",
        }

        await expect(
            service.registerArtifact({ ...base, idempotencyKey: "absolute", relativePath: join(workspaceDirectory, "result.txt") }),
        ).rejects.toThrow("must be relative")
        await expect(
            service.registerArtifact({ ...base, idempotencyKey: "traversal", relativePath: "../other/result.txt" }),
        ).rejects.toThrow("escapes")
        await expect(
            service.registerArtifact({ ...base, idempotencyKey: "hash", relativePath: "result.txt", sha256: "0".repeat(64) }),
        ).rejects.toThrow("sha256")
        await expect(
            service.registerArtifact({ ...base, idempotencyKey: "missing", relativePath: "missing.txt" }),
        ).rejects.toThrow("not found")

        const artifact = await service.registerArtifact({ ...base, idempotencyKey: "valid", relativePath: "result.txt" })
        expect(artifact.path).toBe("result.txt")
        expect(artifact.sha256).toBe(sha256)
        expect(await Bun.file(join(directory, "challenges", "challenge-a", "artifacts", "result.txt")).text()).toBe(content)

        await rm(join(workspaceDirectory, "result.txt"))
        await rm(join(directory, "challenges", "challenge-a", "artifacts", "result.txt"))
        expect(await service.registerArtifact({ ...base, idempotencyKey: "valid", relativePath: "result.txt" })).toEqual(artifact)
        await expect(
            service.registerArtifact({ ...base, idempotencyKey: "valid", relativePath: "changed.txt" }),
        ).rejects.toThrow("idempotency key conflict")

        const foreignIntentCandidate = service.proposeIntent({
            actor: actor("challenge-b"),
            idempotencyKey: "foreign-intent-candidate",
            createdAt,
            objective: "foreign route",
            scope: "web",
            confidence: 0.5,
        })
        const foreignIntent = service.confirmIntent({
            actor: actor("challenge-b", "host"),
            candidateId: foreignIntentCandidate.id,
            idempotencyKey: "foreign-intent-confirm",
            createdAt,
        })
        await Bun.write(join(workspaceDirectory, "result.txt"), content)
        await expect(
            service.registerArtifact({
                ...base,
                idempotencyKey: "foreign-intent",
                relativePath: "result.txt",
                intentId: foreignIntent.id,
            }),
        ).rejects.toThrow()
        store.close()
    })

    test("serializes concurrent Artifact requests by idempotency key", async () => {
        let releaseCopy = () => {}
        const copyReleased = new Promise<void>((resolveCopy) => {
            releaseCopy = resolveCopy
        })
        let copyStarted = () => {}
        const copyWasStarted = new Promise<void>((resolveStarted) => {
            copyStarted = resolveStarted
        })
        let copyCount = 0
        const { directory, store, service } = await harness({
            copyArtifactFile: async (sourcePath, temporaryPath) => {
                copyCount += 1
                copyStarted()
                await copyReleased
                await copyFile(sourcePath, temporaryPath)
            },
        })
        const workspaceDirectory = join(directory, "workspace")
        await mkdir(workspaceDirectory, { recursive: true })
        const content = "concurrent artifact"
        await Bun.write(join(workspaceDirectory, "same.txt"), content)
        await Bun.write(join(workspaceDirectory, "different.txt"), content)
        await Bun.write(join(workspaceDirectory, "conflict-a.txt"), content)
        await Bun.write(join(workspaceDirectory, "conflict-b.txt"), content)
        const base = {
            actor: actor(),
            idempotencyKey: "concurrent-key",
            createdAt,
            solverWorkspacePath: workspaceDirectory,
            relativePath: "same.txt",
            sha256: createHash("sha256").update(content).digest("hex"),
            size: Buffer.byteLength(content),
            mimeType: "text/plain",
        }

        const first = service.registerArtifact(base)
        await copyWasStarted
        const repeated = service.registerArtifact(base)
        releaseCopy()
        const [firstResult, repeatedResult] = await Promise.all([first, repeated])
        expect(repeatedResult).toEqual(firstResult)
        expect(copyCount).toBe(1)
        expect(store.readEventsAfter("challenge-a", 0).filter((event) => event.type === "artifact_registered")).toHaveLength(1)

        const conflictKey = "concurrent-conflict"
        let releaseConflictCopy = () => {}
        const conflictCopyReleased = new Promise<void>((resolveCopy) => {
            releaseConflictCopy = resolveCopy
        })
        let conflictCopyStarted = () => {}
        const conflictCopyWasStarted = new Promise<void>((resolveStarted) => {
            conflictCopyStarted = resolveStarted
        })
        const conflictService = new GraphService(store, {
            artifactRoot: join(directory, "challenges"),
            copyArtifactFile: async (sourcePath, temporaryPath) => {
                conflictCopyStarted()
                await conflictCopyReleased
                await copyFile(sourcePath, temporaryPath)
            },
        })
        const successful = conflictService.registerArtifact({
            ...base,
            idempotencyKey: conflictKey,
            relativePath: "conflict-a.txt",
        })
        await conflictCopyWasStarted
        const conflicting = conflictService.registerArtifact({
            ...base,
            idempotencyKey: conflictKey,
            relativePath: "conflict-b.txt",
        })
        const conflictingOutcome = conflicting.then(
            (value) => ({ status: "fulfilled" as const, value }),
            (error: unknown) => ({ status: "rejected" as const, error }),
        )
        releaseConflictCopy()
        await expect(successful).resolves.toMatchObject({ path: "conflict-a.txt" })
        const outcome = await conflictingOutcome
        expect(outcome.status).toBe("rejected")
        if (outcome.status === "rejected") {
            expect(outcome.error).toBeInstanceOf(GraphServiceError)
            expect((outcome.error as GraphServiceError).message).toContain("idempotency key conflict")
        }
        store.close()
    })

    test("concurrently creates a shared new Artifact parent directory for different keys and files", async () => {
        let directoryArrivals = 0
        let releaseDirectoryCreation = () => {}
        const directoryCreationReleased = new Promise<void>((resolveRelease) => {
            releaseDirectoryCreation = resolveRelease
        })
        const { directory, store, service } = await harness({
            createArtifactDirectory: async (path) => {
                if (basename(path) === "shared") {
                    directoryArrivals += 1
                    if (directoryArrivals === 2) releaseDirectoryCreation()
                    await directoryCreationReleased
                }
                await mkdir(path)
            },
        })
        const workspaceDirectory = join(directory, "workspace")
        await mkdir(join(workspaceDirectory, "shared"), { recursive: true })
        await Bun.write(join(workspaceDirectory, "shared", "first.txt"), "first")
        await Bun.write(join(workspaceDirectory, "shared", "second.txt"), "second")

        const register = (idempotencyKey: string, relativePath: string, content: string) =>
            service.registerArtifact({
                actor: actor(),
                idempotencyKey,
                createdAt,
                solverWorkspacePath: workspaceDirectory,
                relativePath,
                sha256: createHash("sha256").update(content).digest("hex"),
                size: Buffer.byteLength(content),
                mimeType: "text/plain",
            })
        const [first, second] = await Promise.all([
            register("shared-first", "shared/first.txt", "first"),
            register("shared-second", "shared/second.txt", "second"),
        ])

        expect(first.id).not.toBe(second.id)
        expect(await Bun.file(join(directory, "challenges", "challenge-a", "artifacts", first.path)).text()).toBe("first")
        expect(await Bun.file(join(directory, "challenges", "challenge-a", "artifacts", second.path)).text()).toBe("second")
        const events = store.readEventsAfter("challenge-a", 0).filter((event) => event.type === "artifact_registered")
        expect(events).toHaveLength(2)
        expect(new Set(events.map((event) => event.entityId))).toEqual(new Set([first.id, second.id]))
        store.close()
    })

    test("returns a stable conflict when different keys concurrently publish the same Artifact path", async () => {
        let copyArrivals = 0
        let releaseCopies = () => {}
        const copiesReleased = new Promise<void>((resolveRelease) => {
            releaseCopies = resolveRelease
        })
        const { directory, store, service } = await harness({
            copyArtifactFile: async (sourcePath, temporaryPath) => {
                await copyFile(sourcePath, temporaryPath)
                copyArrivals += 1
                if (copyArrivals === 2) releaseCopies()
                await copiesReleased
            },
        })
        const workspaceDirectory = join(directory, "workspace")
        await mkdir(workspaceDirectory, { recursive: true })
        const content = "same final path"
        await Bun.write(join(workspaceDirectory, "same.txt"), content)
        const request = (idempotencyKey: string) =>
            service.registerArtifact({
                actor: actor(),
                idempotencyKey,
                createdAt,
                solverWorkspacePath: workspaceDirectory,
                relativePath: "same.txt",
                sha256: createHash("sha256").update(content).digest("hex"),
                size: Buffer.byteLength(content),
                mimeType: "text/plain",
            })

        const outcomes = await Promise.allSettled([request("same-path-a"), request("same-path-b")])
        const successful = outcomes.filter((outcome) => outcome.status === "fulfilled")
        const rejected = outcomes.filter((outcome) => outcome.status === "rejected")
        expect(successful).toHaveLength(1)
        expect(rejected).toHaveLength(1)
        if (rejected[0]?.status === "rejected") {
            expect(rejected[0].reason).toBeInstanceOf(GraphServiceError)
            expect((rejected[0].reason as GraphServiceError).type).toBe("conflict")
            expect((rejected[0].reason as GraphServiceError).message).toBe("managed artifact path already exists")
        }
        expect(store.readEventsAfter("challenge-a", 0).filter((event) => event.type === "artifact_registered")).toHaveLength(1)
        expect(await readdir(join(directory, "challenges", "challenge-a", "artifacts"))).toEqual(["same.txt"])
        store.close()
    })

    test("verifies the copied temporary Artifact when the source changes during registration", async () => {
        const original = "stable copied bytes"
        const changed = "source changed after copy"
        const { directory, store, service } = await harness({
            copyArtifactFile: async (sourcePath, temporaryPath) => {
                const bytes = new Uint8Array(await Bun.file(sourcePath).arrayBuffer())
                const splitAt = Math.floor(bytes.byteLength / 2)
                const temporary = await open(temporaryPath, "wx")
                try {
                    await temporary.write(bytes, 0, splitAt, 0)
                    await Bun.write(sourcePath, changed)
                    await temporary.write(bytes, splitAt, bytes.byteLength - splitAt, splitAt)
                } finally {
                    await temporary.close()
                }
            },
        })
        const workspaceDirectory = join(directory, "workspace")
        await mkdir(workspaceDirectory, { recursive: true })
        const sourcePath = join(workspaceDirectory, "changing.txt")
        await Bun.write(sourcePath, original)

        const artifact = await service.registerArtifact({
            actor: actor(),
            idempotencyKey: "source-change",
            createdAt,
            solverWorkspacePath: workspaceDirectory,
            relativePath: "changing.txt",
            sha256: createHash("sha256").update(original).digest("hex"),
            size: Buffer.byteLength(original),
            mimeType: "text/plain",
        })

        expect(artifact.sha256).toBe(createHash("sha256").update(original).digest("hex"))
        expect(await Bun.file(join(directory, "challenges", "challenge-a", "artifacts", "changing.txt")).text()).toBe(original)
        expect(await Bun.file(sourcePath).text()).toBe(changed)
        store.close()
    })

    test("cleans only its temporary Artifact file after validation failure", async () => {
        const { directory, store, service } = await harness()
        const workspaceDirectory = join(directory, "workspace")
        await mkdir(workspaceDirectory, { recursive: true })
        await Bun.write(join(workspaceDirectory, "invalid.txt"), "invalid bytes")

        await expect(
            service.registerArtifact({
                actor: actor(),
                idempotencyKey: "temporary-cleanup",
                createdAt,
                solverWorkspacePath: workspaceDirectory,
                relativePath: "invalid.txt",
                sha256: "0".repeat(64),
                size: 13,
                mimeType: "text/plain",
            }),
        ).rejects.toThrow("sha256")

        const artifactDirectory = join(directory, "challenges", "challenge-a", "artifacts")
        expect(await readdir(artifactDirectory)).toEqual([])
        store.close()
    })

    test("rejects directory junctions and file symlinks that escape the Solver workspace", async () => {
        const { directory, store, service } = await harness()
        const workspaceDirectory = join(directory, "workspace")
        const outsideDirectory = join(directory, "outside")
        await mkdir(workspaceDirectory, { recursive: true })
        await mkdir(outsideDirectory, { recursive: true })
        const outsideFile = join(outsideDirectory, "secret.txt")
        await Bun.write(outsideFile, "outside")
        const sha256 = createHash("sha256").update("outside").digest("hex")
        const junctionPath = join(workspaceDirectory, "junction")
        await symlink(outsideDirectory, junctionPath, process.platform === "win32" ? "junction" : "dir")
        const base = {
            actor: actor(),
            createdAt,
            solverWorkspacePath: workspaceDirectory,
            sha256,
            size: 7,
            mimeType: "text/plain",
        }

        await expect(
            service.registerArtifact({ ...base, idempotencyKey: "junction", relativePath: "junction/secret.txt" }),
        ).rejects.toThrow("symlink or junction")
        if (process.platform !== "win32") {
            await symlink(outsideFile, join(workspaceDirectory, "linked.txt"), "file")
            await expect(
                service.registerArtifact({ ...base, idempotencyKey: "file-link", relativePath: "linked.txt" }),
            ).rejects.toThrow("symlink or junction")
        }
        store.close()
    })

    test("returns sequence-based Delta and context containing only active Facts", async () => {
        const { store, service } = await harness()
        const oldFact = await confirmedFact(service, "old")
        const replacement = await confirmedFact(service, "replacement")
        service.invalidateFact({
            actor: actor("challenge-a", "host"),
            idempotencyKey: "invalidate",
            createdAt,
            factId: oldFact.id,
            replacementFactId: replacement.id,
        })

        const firstDelta = service.getGraphDelta("challenge-a", 0)
        expect(firstDelta.events.length).toBeGreaterThan(0)
        expect(firstDelta.hasMore).toBeFalse()
        expect(firstDelta.nextSequence).toBe(firstDelta.events.at(-1)?.sequence ?? 0)
        expect(service.getGraphDelta("challenge-a", firstDelta.latestSequence).events).toEqual([])
        const context = service.getFocusedContext("challenge-a")
        expect(context.facts.map((fact) => fact.id)).toEqual([replacement.id])
        expect(service.getFocusedContext("challenge-a", 0, { maxTokens: 0 }).facts).toEqual([])
        store.close()
    })

    test("caps Context limits, validates safe integers, and paginates Delta at 32 events", async () => {
        const { store, service } = await harness()
        for (let index = 0; index < 30; index += 1) {
            await confirmedFact(service, `limit-${index}`)
        }

        const factContext = service.getFocusedContext("challenge-a", 0, {
            maxFacts: 10_000,
            maxHints: 10_000,
            maxIntents: 10_000,
            maxEvents: 0,
            maxTokens: 100_000,
            maxCharacters: 100_000,
        })
        expect(factContext.facts).toHaveLength(24)
        const eventContext = service.getFocusedContext("challenge-a", 0, {
            maxFacts: 0,
            maxHints: 0,
            maxIntents: 0,
            maxEvents: 10_000,
            maxTokens: 100_000,
            maxCharacters: 100_000,
        })
        expect(eventContext.delta.length).toBeGreaterThan(0)
        expect(eventContext.delta.length).toBeLessThanOrEqual(32)
        expect(() => service.getFocusedContext("challenge-a", 0, { maxFacts: 1.5 })).toThrow("safe integer")

        const first = service.getGraphDelta("challenge-a", 0)
        expect(first.events).toHaveLength(32)
        expect(first.hasMore).toBeTrue()
        expect(first.nextSequence).toBe(first.events[31].sequence)
        const second = service.getGraphDelta("challenge-a", first.nextSequence)
        expect(second.events.length).toBeGreaterThan(0)
        expect(second.events[0].sequence).toBeGreaterThan(first.nextSequence)
        store.close()
    })

    test("does not create or open a database unless both graph flags are enabled", async () => {
        const directory = await mkdtemp(join(tmpdir(), "cairnpilot-graph-disabled-"))
        createdDirectories.push(directory)
        const databasePath = join(directory, "nested", "graph.db")
        const leaseTokenKeyPath = join(directory, "secrets", "lease.key")

        expect(openGraphService({ shadowEnabled: false, writeEnabled: true, databasePath })).toBeUndefined()
        expect(openGraphService({ shadowEnabled: true, writeEnabled: false, databasePath })).toBeUndefined()
        expect(existsSync(databasePath)).toBeFalse()

        const graph = openGraphService({
            shadowEnabled: true,
            writeEnabled: true,
            leaseEnabled: false,
            databasePath,
            leaseTokenKeyPath,
        })
        expect(graph).toBeDefined()
        expect(existsSync(leaseTokenKeyPath)).toBeFalse()
        graph?.store.close()
    })

    test("enforces unique Intent and Solver Claims with idempotent replay", async () => {
        let token = 0
        const { directory, store, service } = await harness({ tokenFactory: () => `token-${++token}` })
        const firstIntent = confirmedIntent(service, "claim-a")
        const secondIntent = confirmedIntent(service, "claim-b")
        const claimInput = {
            actor: actor("challenge-a", "host"),
            idempotencyKey: "claim-a",
            intentId: firstIntent.id,
            solverId: "solver-a",
            expectedVersion: firstIntent.version,
            leaseDurationMs: 30_000,
        }
        const claim = service.claimIntent(claimInput)
        expect(service.claimIntent(claimInput)).toEqual(claim)
        expect(() => service.claimIntent({ ...claimInput, idempotencyKey: "other-solver", solverId: "solver-b" })).toThrow("not open")
        expect(() =>
            service.claimIntent({
                ...claimInput,
                idempotencyKey: "second-intent",
                intentId: secondIntent.id,
                expectedVersion: secondIntent.version,
            }),
        ).toThrow("already owns")
        expect(() => service.claimIntent({ ...claimInput, leaseDurationMs: 40_000 })).toThrow("idempotency key conflict")

        const other = service.claimIntent({
            ...claimInput,
            idempotencyKey: "independent",
            intentId: secondIntent.id,
            solverId: "solver-b",
            expectedVersion: secondIntent.version,
        })
        expect(other.intentId).toBe(secondIntent.id)
        expect(store.readClaims("challenge-a").filter((item) => item.status === "active")).toHaveLength(2)
        store.close()
        const reopened = new GraphStore(join(directory, "graph.db"))
        reopened.initialize()
        expect(reopened.readClaims("challenge-a").filter((item) => item.status === "active")).toHaveLength(2)
        reopened.close()
    })

    test("keeps bearer tokens out of graph.db and replays a Claim across restart with an external secret", async () => {
        const secret = "external-test-secret-not-stored-in-graph-db"
        const { directory, store, service } = await harness({ leaseTokenSecret: secret })
        const intent = confirmedIntent(service, "secure-replay")
        const input = {
            actor: actor("challenge-a", "host"),
            idempotencyKey: "secure-claim",
            intentId: intent.id,
            solverId: "solver-secure",
            expectedVersion: intent.version,
            leaseDurationMs: 30_000,
        }
        const claimed = service.claimIntent(input)
        const running = service.acknowledgeIntent({
            actor: { id: claimed.solverId, role: "solver", challengeId: claimed.challengeId },
            idempotencyKey: "secure-ack",
            intentId: claimed.intentId,
            token: claimed.token,
            generation: claimed.generation,
            expectedVersion: claimed.version,
        })
        service.heartbeatIntent({
            actor: { id: claimed.solverId, role: "solver", challengeId: claimed.challengeId },
            idempotencyKey: "secure-heartbeat",
            intentId: claimed.intentId,
            token: claimed.token,
            generation: claimed.generation,
            expectedVersion: running.version,
            leaseDurationMs: 30_000,
        })
        expect(JSON.stringify(store.readEventsAfter("challenge-a", 0))).not.toContain(claimed.token)
        store.close()

        const databasePath = join(directory, "graph.db")
        const databaseBytes = Buffer.from(await Bun.file(databasePath).arrayBuffer())
        expect(databaseBytes.includes(Buffer.from(claimed.token))).toBeFalse()
        expect(databaseBytes.includes(Buffer.from(secret))).toBeFalse()

        const reopenedStore = new GraphStore(databasePath)
        reopenedStore.initialize()
        const reopenedService = new GraphService(reopenedStore, {
            artifactRoot: join(directory, "challenges"),
            leaseTokenSecret: secret,
        })
        expect(reopenedService.claimIntent(input)).toEqual(claimed)
        reopenedStore.close()
    })

    test("provides deterministic Scheduler state and Host-only launch compensation", async () => {
        const { store, service } = await harness({ leaseTokenSecret: "scheduler-secret" })
        const intent = confirmedIntent(service, "scheduler")
        expect(service.listSchedulerWorkChallenges()).toEqual(["challenge-a"])
        const lease = service.claimIntent({
            actor: actor("challenge-a", "host"),
            idempotencyKey: "scheduler-claim",
            intentId: intent.id,
            solverId: "solver-scheduler",
            expectedVersion: intent.version,
            leaseDurationMs: 30_000,
        })
        expect(service.readSchedulerState("challenge-a").activeClaims).toHaveLength(1)
        expect(service.listSchedulerWorkChallenges()).toEqual(["challenge-a"])

        const compensation = {
            actor: actor("challenge-a", "host"),
            idempotencyKey: "scheduler-compensate",
            intentId: intent.id,
            solverId: lease.solverId,
            generation: lease.generation,
            expectedVersion: lease.version,
        }
        expect(() => service.releaseClaimForRuntimeFailure({ ...compensation, actor: actor() })).toThrow(
            "requires a host actor",
        )
        const released = service.releaseClaimForRuntimeFailure(compensation)
        expect(service.releaseClaimForRuntimeFailure(compensation)).toEqual(released)
        expect(service.readSchedulerState("challenge-a").activeClaims).toEqual([])
        expect(store.readClaims("challenge-a").at(-1)?.status).toBe("released")
        expect(service.readSchedulerState("challenge-a").graph.intents.find((item) => item.id === intent.id)?.status).toBe("open")
        expect(() => service.listSchedulerWorkChallenges(0)).toThrow("between 1 and 256")
        service.cancelActiveIntents("challenge-a")
        expect(service.listSchedulerWorkChallenges()).toEqual([])
        store.close()
    })

    test("does not let launch compensation release a running Intent", async () => {
        const { store, service } = await harness({ leaseTokenSecret: "scheduler-running-secret" })
        const intent = confirmedIntent(service, "scheduler-running")
        const lease = service.claimIntent({
            actor: actor("challenge-a", "host"),
            idempotencyKey: "scheduler-running-claim",
            intentId: intent.id,
            solverId: "solver-running",
            expectedVersion: intent.version,
            leaseDurationMs: 30_000,
        })
        const running = service.acknowledgeIntent({
            actor: { id: lease.solverId, role: "solver", challengeId: lease.challengeId },
            idempotencyKey: "scheduler-running-ack",
            intentId: lease.intentId,
            token: lease.token,
            generation: lease.generation,
            expectedVersion: lease.version,
        })
        expect(() =>
            service.releaseClaimForRuntimeFailure({
                actor: actor("challenge-a", "host"),
                idempotencyKey: "scheduler-running-compensate",
                intentId: intent.id,
                solverId: lease.solverId,
                generation: lease.generation,
                expectedVersion: running.version,
            }),
        ).toThrow("intent is not claimed")
        expect(service.readSchedulerState("challenge-a").activeClaims).toHaveLength(1)
        store.close()
    })

    test("reaper restores a persisted Solver-exit Claim after one Lease period without affecting other Challenges", async () => {
        let now = Date.parse(createdAt)
        const secret = "reaper-external-secret"
        const { directory, store, service } = await harness({
            clock: { now: () => new Date(now) },
            leaseTokenSecret: secret,
        })
        const expiredIntent = confirmedIntent(service, "expired", "challenge-a")
        const liveIntent = confirmedIntent(service, "live", "challenge-b")
        service.claimIntent({
            actor: actor("challenge-a", "host"),
            idempotencyKey: "claim-expired",
            intentId: expiredIntent.id,
            solverId: "solver-expired",
            expectedVersion: expiredIntent.version,
            leaseDurationMs: 5_000,
        })
        service.claimIntent({
            actor: actor("challenge-b", "host"),
            idempotencyKey: "claim-live",
            intentId: liveIntent.id,
            solverId: "solver-live",
            expectedVersion: liveIntent.version,
            leaseDurationMs: 30_000,
        })
        store.close()
        now += 6_000

        const reopenedStore = new GraphStore(join(directory, "graph.db"))
        reopenedStore.initialize()
        const reopenedService = new GraphService(reopenedStore, {
            clock: { now: () => new Date(now) },
            leaseTokenSecret: secret,
        })
        const callbacks = new Map<number, () => void>()
        let nextId = 1
        const timer: LeaseTimer = {
            set(callback) {
                const id = nextId++
                callbacks.set(id, callback)
                return id
            },
            clear(handle) {
                callbacks.delete(handle as number)
            },
        }
        const reaper = new IntentLeaseReaper({ intervalMs: 1_000, service: reopenedService, timer })
        reaper.start()
        await Promise.resolve()
        expect(reopenedStore.readIntentForLease("challenge-a", expiredIntent.id)?.status).toBe("open")
        expect(reopenedStore.readIntentForLease("challenge-b", liveIntent.id)?.status).toBe("claimed")
        expect(reopenedService.expireLeases()).toEqual({ expired: 0 })
        expect(reopenedStore.readEventsAfter("challenge-a", 0).filter((event) => event.type === "intent_lease_expired")).toHaveLength(1)
        reaper.stop()
        expect(callbacks.size).toBe(0)
        reopenedStore.close()
    })

    test("allows only one concurrent Claim per Intent while independent Claims both succeed", async () => {
        let token = 0
        const { store, service } = await harness({ tokenFactory: () => `concurrent-token-${++token}` })
        const contested = confirmedIntent(service, "contested")
        const [left, right] = await Promise.allSettled([
            Promise.resolve().then(() =>
                service.claimIntent({
                    actor: actor("challenge-a", "host"),
                    idempotencyKey: "contested-a",
                    intentId: contested.id,
                    solverId: "solver-a",
                    expectedVersion: contested.version,
                    leaseDurationMs: 30_000,
                }),
            ),
            Promise.resolve().then(() =>
                service.claimIntent({
                    actor: actor("challenge-a", "host"),
                    idempotencyKey: "contested-b",
                    intentId: contested.id,
                    solverId: "solver-b",
                    expectedVersion: contested.version,
                    leaseDurationMs: 30_000,
                }),
            ),
        ])
        expect([left, right].filter((result) => result.status === "fulfilled")).toHaveLength(1)
        expect([left, right].filter((result) => result.status === "rejected")).toHaveLength(1)

        const independentA = confirmedIntent(service, "independent-a")
        const independentB = confirmedIntent(service, "independent-b")
        const claims = await Promise.all([
            Promise.resolve().then(() =>
                service.claimIntent({
                    actor: actor("challenge-a", "host"),
                    idempotencyKey: "independent-a",
                    intentId: independentA.id,
                    solverId: "solver-c",
                    expectedVersion: independentA.version,
                    leaseDurationMs: 30_000,
                }),
            ),
            Promise.resolve().then(() =>
                service.claimIntent({
                    actor: actor("challenge-a", "host"),
                    idempotencyKey: "independent-b",
                    intentId: independentB.id,
                    solverId: "solver-d",
                    expectedVersion: independentB.version,
                    leaseDurationMs: 30_000,
                }),
            ),
        ])
        expect(claims.map((claim) => claim.intentId).sort()).toEqual([independentA.id, independentB.id].sort())
        store.close()
    })

    test("acknowledges, heartbeats, expires, and rejects stale Lease generations", async () => {
        let now = Date.parse(createdAt)
        let token = 0
        const { store, service } = await harness({
            clock: { now: () => new Date(now) },
            tokenFactory: () => `lease-token-${++token}`,
        })
        const intent = confirmedIntent(service, "lease")
        const lease = service.claimIntent({
            actor: actor("challenge-a", "host"),
            idempotencyKey: "claim",
            intentId: intent.id,
            solverId: "solver-a",
            expectedVersion: intent.version,
            leaseDurationMs: 10_000,
        })
        const command = {
            actor: { id: "solver-a", role: "solver" as const, challengeId: "challenge-a" },
            intentId: intent.id,
            token: lease.token,
            generation: lease.generation,
        }
        expect(() =>
            service.checkpointIntent({ ...command, idempotencyKey: "before-ack", expectedVersion: lease.version }),
        ).toThrow("must be running")
        const running = service.acknowledgeIntent({ ...command, idempotencyKey: "ack", expectedVersion: lease.version })
        now += 1_000
        const heartbeat = service.heartbeatIntent({
            ...command,
            idempotencyKey: "heartbeat",
            expectedVersion: running.version,
            leaseDurationMs: 30_000,
        })
        expect(Date.parse(heartbeat.leaseUntil)).toBeGreaterThan(Date.parse(lease.leaseUntil))
        expect(
            service.heartbeatIntent({
                ...command,
                idempotencyKey: "heartbeat",
                expectedVersion: running.version,
                leaseDurationMs: 30_000,
            }),
        ).toEqual(heartbeat)

        now = Date.parse(heartbeat.leaseUntil) + 1
        expect(() =>
            service.heartbeatIntent({
                ...command,
                idempotencyKey: "late",
                expectedVersion: heartbeat.version,
                leaseDurationMs: 30_000,
            }),
        ).toThrow("expired")
        expect(service.expireLeases()).toEqual({ expired: 1 })
        expect(service.expireLeases()).toEqual({ expired: 0 })
        const reopened = store.readIntentForLease("challenge-a", intent.id)!
        expect(reopened.status).toBe("open")
        const next = service.claimIntent({
            actor: actor("challenge-a", "host"),
            idempotencyKey: "reclaim",
            intentId: intent.id,
            solverId: "solver-b",
            expectedVersion: reopened.version,
            leaseDurationMs: 30_000,
        })
        expect(next.generation).toBe(lease.generation + 1)
        expect(() =>
            service.acknowledgeIntent({ ...command, idempotencyKey: "stale", expectedVersion: next.version }),
        ).toThrow()
        store.close()
    })

    test("releases a Lease and rejects non-owner, wrong-version, and old credentials", async () => {
        const { store, service } = await harness({ tokenFactory: () => "release-token" })
        const intent = confirmedIntent(service, "release")
        const lease = service.claimIntent({
            actor: actor("challenge-a", "host"),
            idempotencyKey: "claim-release",
            intentId: intent.id,
            solverId: "solver-a",
            expectedVersion: intent.version,
            leaseDurationMs: 30_000,
        })
        const base = {
            intentId: intent.id,
            token: lease.token,
            generation: lease.generation,
            expectedVersion: lease.version,
        }
        expect(() =>
            service.releaseIntent({
                ...base,
                actor: { id: "solver-b", role: "solver", challengeId: "challenge-a" },
                idempotencyKey: "wrong-owner",
            }),
        ).toThrow("owner")
        expect(() =>
            service.releaseIntent({
                ...base,
                actor: { id: "solver-a", role: "solver", challengeId: "challenge-a" },
                idempotencyKey: "wrong-version",
                expectedVersion: lease.version + 1,
            }),
        ).toThrow("version")
        const released = service.releaseIntent({
            ...base,
            actor: { id: "solver-a", role: "solver", challengeId: "challenge-a" },
            idempotencyKey: "release",
        })
        expect(released.released).toBeTrue()
        expect(store.readIntentForLease("challenge-a", intent.id)?.status).toBe("open")
        expect(() =>
            service.acknowledgeIntent({
                ...base,
                actor: { id: "solver-a", role: "solver", challengeId: "challenge-a" },
                idempotencyKey: "old-after-release",
                expectedVersion: released.version,
            }),
        ).toThrow("not found")
        store.close()
    })

    test("checkpoints and concludes result Facts atomically for every outcome", async () => {
        const outcomes = ["success", "partial", "failure", "inconclusive"] as const
        for (const outcome of outcomes) {
            const { store, service } = await harness({ tokenFactory: () => `token-${outcome}` })
            const intent = confirmedIntent(service, outcome)
            const lease = service.claimIntent({
                actor: actor("challenge-a", "host"),
                idempotencyKey: `claim-${outcome}`,
                intentId: intent.id,
                solverId: `solver-${outcome}`,
                expectedVersion: intent.version,
                leaseDurationMs: 30_000,
            })
            const actorForLease = { id: lease.solverId, role: "solver" as const, challengeId: lease.challengeId }
            const running = service.acknowledgeIntent({
                actor: actorForLease,
                idempotencyKey: `ack-${outcome}`,
                intentId: intent.id,
                token: lease.token,
                generation: lease.generation,
                expectedVersion: lease.version,
            })
            const checkpoint = service.checkpointIntent({
                actor: actorForLease,
                idempotencyKey: `checkpoint-${outcome}`,
                intentId: intent.id,
                token: lease.token,
                generation: lease.generation,
                expectedVersion: running.version,
                facts: [{ kind: "fact", statement: `finding ${outcome}`, evidenceRefs: ["evidence/a"] }],
            })
            expect(store.readIntentForLease("challenge-a", intent.id)?.status).toBe("running")
            const concluded = service.concludeIntent({
                actor: actorForLease,
                idempotencyKey: `conclude-${outcome}`,
                intentId: intent.id,
                token: lease.token,
                generation: lease.generation,
                expectedVersion: checkpoint.version,
                outcome,
                facts: [{ kind: "fact", statement: `finding ${outcome}`, evidenceRefs: ["evidence/b"] }],
            })
            expect(concluded.resultFactIds).toEqual(checkpoint.resultFactIds)
            expect(store.readIntentForLease("challenge-a", intent.id)).toMatchObject({ status: "concluded", outcome })
            expect(store.readServiceGraph("challenge-a").intents.find((item) => item.id === intent.id)?.resultFactIds).toEqual(
                checkpoint.resultFactIds,
            )
            expect(service.concludeIntent({
                actor: actorForLease,
                idempotencyKey: `conclude-${outcome}`,
                intentId: intent.id,
                token: lease.token,
                generation: lease.generation,
                expectedVersion: checkpoint.version,
                outcome,
                facts: [{ kind: "fact", statement: `finding ${outcome}`, evidenceRefs: ["evidence/b"] }],
            })).toEqual(concluded)
            expect(store.readServiceGraph("challenge-a").intents).toHaveLength(1)
            expect(JSON.stringify(store.readEventsAfter("challenge-a", 0))).not.toContain(`token-${outcome}`)
            store.close()
        }
    })

    test("rolls back Conclude failures and cancels only active Intents on Challenge completion", async () => {
        const { store, service } = await harness({ tokenFactory: () => "cancel-token" })
        const active = confirmedIntent(service, "active")
        const untouched = confirmedIntent(service, "untouched")
        const otherChallenge = confirmedIntent(service, "other", "challenge-b")
        const lease = service.claimIntent({
            actor: actor("challenge-a", "host"),
            idempotencyKey: "claim-cancel",
            intentId: active.id,
            solverId: "solver-a",
            expectedVersion: active.version,
            leaseDurationMs: 30_000,
        })
        const running = service.acknowledgeIntent({
            actor: { id: "solver-a", role: "solver", challengeId: "challenge-a" },
            idempotencyKey: "ack-cancel",
            intentId: active.id,
            token: lease.token,
            generation: lease.generation,
            expectedVersion: lease.version,
        })
        expect(() =>
            service.concludeIntent({
                actor: { id: "solver-a", role: "solver", challengeId: "challenge-a" },
                idempotencyKey: "bad-conclude",
                intentId: active.id,
                token: lease.token,
                generation: lease.generation,
                expectedVersion: running.version,
                outcome: "success",
                facts: [{ kind: "fact", statement: "must roll back" }],
                artifactIds: ["missing-artifact"],
            }),
        ).toThrow("not found")
        expect(store.readServiceGraph("challenge-a").facts.some((fact) => fact.statement === "must roll back")).toBeFalse()
        expect(store.readActiveClaimByIntent("challenge-a", active.id)).toBeDefined()

        expect(service.cancelActiveIntents("challenge-a")).toEqual({ cancelled: 1 })
        expect(service.cancelActiveIntents("challenge-a")).toEqual({ cancelled: 0 })
        expect(store.readIntentForLease("challenge-a", active.id)?.status).toBe("cancelled")
        expect(store.readIntentForLease("challenge-a", untouched.id)?.status).toBe("open")
        expect(store.readIntentForLease("challenge-b", otherChallenge.id)?.status).toBe("open")
        expect(store.readActiveClaimByIntent("challenge-a", active.id)).toBeUndefined()
        expect(() =>
            service.checkpointIntent({
                actor: { id: "solver-a", role: "solver", challengeId: "challenge-a" },
                idempotencyKey: "after-cancel",
                intentId: active.id,
                token: lease.token,
                generation: lease.generation,
                expectedVersion: running.version + 1,
            }),
        ).toThrow()
        store.close()
    })
})
