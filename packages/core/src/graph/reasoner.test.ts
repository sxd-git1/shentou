import { afterEach, describe, expect, mock, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GraphReasoner } from "./reasoner"
import { GraphService } from "./service"
import { GraphStore } from "./store"
import type { ReasonModel, ReasonModelOutput } from "./types"

const directories: string[] = []
const timestamp = "2026-06-15T00:00:00.000Z"

function output(overrides: Record<string, unknown> = {}): ReasonModelOutput {
    return {
        model: "fake-model",
        provider: "fake-provider",
        text: JSON.stringify({
            rationaleSummary: "test the highest value route",
            proposedIntents: [{
                clientId: "route-a",
                objective: "verify the exposed route",
                successCriteria: ["obtain reproducible evidence"],
                rationale: "directly follows current evidence",
                fromFactIds: [],
                sourceHintIds: [],
                capabilityTags: ["web"],
                priority: 10,
                supersedesIntentIds: [],
            }],
            supersedeRecommendations: [],
            ...overrides,
        }),
    }
}

async function setup(nowRef = { value: Date.parse(timestamp) }) {
    const directory = await mkdtemp(join(tmpdir(), "cairnpilot-reasoner-"))
    directories.push(directory)
    const path = join(directory, "graph.db")
    const store = new GraphStore(path)
    store.initialize()
    const service = new GraphService(store, {
        reasonerEnabled: true,
        leaseTokenSecret: "external-test-secret",
        clock: { now: () => new Date(nowRef.value) },
    })
    return { directory, path, store, service, nowRef }
}

function reasoner(service: GraphService, model: ReasonModel, runId = "run-a", timeoutMs = 1_000) {
    return new GraphReasoner({
        service,
        model,
        runIdFactory: () => runId,
        timeoutMs,
        clock: { now: () => new Date(timestamp) },
    })
}

afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })))
})

describe("GraphReasoner", () => {
    test("persists a valid Proposal, completes Trigger atomically, and restores it after reopen", async () => {
        const { path, store, service } = await setup()
        service.ensureReasonTriggerForChallenge("challenge-a")
        const model = { generate: mock(async () => output()) }
        const result = await reasoner(service, model).runOnce("challenge-a")
        expect(result.status).toBe("proposed")
        const proposal = service.listReasonProposals("challenge-a")[0]
        expect(proposal).toMatchObject({ status: "proposed", promptVersion: "reason-v1", model: "fake-model" })
        expect(service.readReasonTriggers("challenge-a")[0].status).toBe("completed")
        expect(service.getFocusedContext("challenge-a", 0).intents).toEqual([])
        store.close()

        const reopened = new GraphStore(path)
        reopened.initialize()
        expect(reopened.readReasonProposal("challenge-a", proposal.id)).toEqual(proposal)
        reopened.close()
    })

    test("replays Proposal persistence idempotently and rejects a conflicting payload", async () => {
        const { path, store, service } = await setup()
        service.ensureReasonTriggerForChallenge("challenge-a")
        const actor = { id: "host", role: "host" as const, challengeId: "challenge-a" }
        const acquired = service.acquireReasonLease({
            actor,
            idempotencyKey: "proposal-lease",
            createdAt: timestamp,
            ownerId: "host",
            leaseDurationMs: 120_000,
        })
        const claimed = service.claimReasonTriggers({
            actor,
            idempotencyKey: "proposal-claim",
            createdAt: timestamp,
            ownerId: acquired.ownerId,
            generation: acquired.generation,
            token: acquired.token,
        })
        const context = service.getReasonContext({
            actor,
            ownerId: acquired.ownerId,
            generation: acquired.generation,
            token: acquired.token,
            triggerIds: claimed.map((trigger) => trigger.id),
        })
        const parsed = JSON.parse(output().text)
        const input = {
            actor,
            idempotencyKey: "proposal-create",
            createdAt: timestamp,
            ownerId: acquired.ownerId,
            generation: acquired.generation,
            token: acquired.token,
            sourceTriggerIds: claimed.map((trigger) => trigger.id),
            baseEventSequence: context.context.baseEventSequence,
            contextFingerprint: context.fingerprint,
            model: "fake-model",
            provider: "fake-provider",
            promptVersion: "reason-v1",
            ...parsed,
        }
        const first = service.createReasonProposal(input)
        expect(service.createReasonProposal(input)).toEqual(first)
        expect(() => service.createReasonProposal({ ...input, rationaleSummary: "different" })).toThrow("idempotency key conflict")
        expect(service.listReasonProposals("challenge-a")).toHaveLength(1)
        const events = store.readEventsAfter("challenge-a", 0)
        expect(events.filter((event) => event.type === "reason_proposal_created")).toHaveLength(1)
        expect(JSON.stringify(events)).not.toContain(acquired.token)
        store.close()
        expect(Buffer.from(await Bun.file(path).arrayBuffer()).includes(Buffer.from(acquired.token))).toBeFalse()
    })

    test("retries non-JSON, oversized, exceptional, and timed-out model output without Proposal", async () => {
        for (const [suffix, model, timeoutMs] of [
            ["json", { generate: async () => ({ ...output(), text: "not-json" }) }, 1_000],
            ["large", { generate: async () => ({ ...output(), text: "x".repeat(65_537) }) }, 1_000],
            ["error", { generate: async () => { throw new Error("provider failed") } }, 1_000],
            ["timeout", { generate: async (_input: unknown, signal: AbortSignal) => new Promise<ReasonModelOutput>((_, reject) => {
                signal.addEventListener("abort", () => reject(new DOMException("timeout", "AbortError")), { once: true })
            }) }, 5],
        ] as const) {
            const { store, service } = await setup()
            service.ensureReasonTriggerForChallenge(`challenge-${suffix}`)
            const result = await reasoner(service, model as ReasonModel, `run-${suffix}`, timeoutMs).runOnce(`challenge-${suffix}`)
            expect(result.status).toBe("failed")
            expect(service.listReasonProposals(`challenge-${suffix}`)).toEqual([])
            expect(service.readReasonTriggers(`challenge-${suffix}`)[0]).toMatchObject({ status: "pending", attemptCount: 1 })
            store.close()
        }
    })

    test("persists parsed domain-invalid output as rejected and does not create an Intent", async () => {
        const { store, service } = await setup()
        service.ensureReasonTriggerForChallenge("challenge-a")
        const invalid = output({
            proposedIntents: [
                {
                    clientId: "duplicate",
                    objective: "",
                    successCriteria: [],
                    rationale: "",
                    fromFactIds: ["foreign-fact"],
                    sourceHintIds: [],
                    capabilityTags: [],
                    priority: 1,
                    supersedesIntentIds: [],
                },
                {
                    clientId: "duplicate",
                    objective: "second",
                    successCriteria: [],
                    rationale: "",
                    fromFactIds: [],
                    sourceHintIds: [],
                    capabilityTags: [],
                    priority: 1,
                    supersedesIntentIds: [],
                },
            ],
        })
        const result = await reasoner(service, { generate: async () => invalid }).runOnce("challenge-a")
        expect(result.status).toBe("rejected")
        const proposal = service.listReasonProposals("challenge-a")[0]
        expect(proposal.status).toBe("rejected")
        expect(proposal.validationErrors).toContain("clientId must be unique")
        expect(proposal.proposedIntents).toHaveLength(2)
        expect(service.readReasonTriggers("challenge-a")[0].status).toBe("completed")
        expect(service.getFocusedContext("challenge-a", 0).intents).toEqual([])
        store.close()
    })

    test("rolls back Proposal when Trigger completion fails", async () => {
        const { store, service } = await setup()
        service.ensureReasonTriggerForChallenge("challenge-a")
        const original = store.completeReasonTriggerRows.bind(store)
        store.completeReasonTriggerRows = () => {
            throw new Error("completion failed")
        }
        const result = await reasoner(service, { generate: async () => output() }).runOnce("challenge-a")
        store.completeReasonTriggerRows = original
        expect(result.status).toBe("failed")
        expect(service.listReasonProposals("challenge-a")).toEqual([])
        expect(service.readReasonTriggers("challenge-a")[0].status).toBe("pending")
        store.close()
    })

    test("rejects late responses after Lease expiry or Challenge completion", async () => {
        for (const mode of ["expired", "completed"] as const) {
            const nowRef = { value: Date.parse(timestamp) }
            const { store, service } = await setup(nowRef)
            const challengeId = `challenge-${mode}`
            service.ensureReasonTriggerForChallenge(challengeId)
            let resolve!: (value: ReasonModelOutput) => void
            const pending = new Promise<ReasonModelOutput>((done) => {
                resolve = done
            })
            const run = reasoner(service, { generate: async () => pending }, `run-${mode}`).runOnce(challengeId)
            await Bun.sleep(10)
            if (mode === "expired") {
                nowRef.value += 121_000
                service.expireReasonLeases()
            } else {
                store.executeServiceTransaction(() => store.markChallengeCompleted(challengeId, new Date(nowRef.value).toISOString()))
            }
            resolve(output())
            expect((await run).status).toBe("failed")
            expect(service.listReasonProposals(challengeId)).toEqual([])
            store.close()
        }
    })

    test("does not overlap one Challenge while allowing independent Challenges", async () => {
        const { store, service } = await setup()
        service.ensureReasonTriggerForChallenge("challenge-a")
        service.ensureReasonTriggerForChallenge("challenge-b")
        let resolves: Array<(value: ReasonModelOutput) => void> = []
        const model = {
            generate: mock(async () => new Promise<ReasonModelOutput>((resolve) => resolves.push(resolve))),
        }
        let next = 0
        const instance = new GraphReasoner({
            service,
            model,
            runIdFactory: () => `run-${++next}`,
            clock: { now: () => new Date(timestamp) },
        })
        const first = instance.runOnce("challenge-a")
        await Bun.sleep(5)
        expect(await instance.runOnce("challenge-a")).toEqual({ status: "busy" })
        const second = instance.runOnce("challenge-b")
        await Bun.sleep(5)
        expect(model.generate).toHaveBeenCalledTimes(2)
        for (const resolve of resolves) resolve(output())
        expect((await first).status).toBe("proposed")
        expect((await second).status).toBe("proposed")
        store.close()
    })

    test("abortAll prevents a pending model response from being persisted", async () => {
        const { store, service } = await setup()
        service.ensureReasonTriggerForChallenge("challenge-a")
        let resolve!: (value: ReasonModelOutput) => void
        const pending = new Promise<ReasonModelOutput>((done) => {
            resolve = done
        })
        const instance = reasoner(service, { generate: async () => pending })
        const run = instance.runOnce("challenge-a")
        await Bun.sleep(5)
        instance.abortAll()
        resolve(output())
        expect((await run).status).toBe("failed")
        expect(service.listReasonProposals("challenge-a")).toEqual([])
        expect(service.readReasonTriggers("challenge-a")[0]).toMatchObject({ status: "pending", attemptCount: 0 })
        store.close()
    })
})
