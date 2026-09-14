import { afterEach, describe, expect, mock, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import type { AgentSessionEvent } from "@mariozechner/pi-coding-agent"
import { getAgentEndError, hashDockerfileContent, initializeSolverAfterLeaseBinding, RuntimeManager } from "./runtime"
import { CHALLENGE_ENV_CHALLENGE_ID } from "../challenge/env"
import { ChallengeManager } from "../challenge/manager"
import { createChallengeHostBridgeHandler } from "../challenge/host-bridge-handler"
import type { ChallengeInfoRecord } from "../challenge/store"
import type { ConfigManager } from "../config/index"
import { solverDir } from "./types"
import type { GraphService } from "../graph/service"
import type { LeaseTimer } from "./intent-lease-controller"
import { IntentLeaseController } from "./intent-lease-controller"
import { IntentSessionController } from "./intent-session-controller"
import type { IntentLease } from "../graph/types"
import type { SolverInstance } from "./types"

const tempDirs: string[] = []

afterEach(async () => {
    delete process.env.CAIRNPILOT_CHALLENGE_DIR
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (!dir) continue
        await rm(dir, { recursive: true, force: true })
    }
})

async function createRuntimeManager(): Promise<{ runtime: RuntimeManager; challengeManager: ChallengeManager }> {
    const challengeDir = await mkdtemp(resolve(tmpdir(), "tch-runtime-challenge-"))
    tempDirs.push(challengeDir)
    process.env.CAIRNPILOT_CHALLENGE_DIR = challengeDir
    const config = {
        getHostSettings: async () => ({ runtime: {}, challenge: {}, planner: {} }),
    } as unknown as ConfigManager
    const challengeManager = new ChallengeManager(config)
    const runtime = new RuntimeManager(config, [createChallengeHostBridgeHandler(challengeManager)])
    return { runtime, challengeManager }
}

describe("Runtime Lease feature flag", () => {
    test("correlates awaited RPC responses by id and command", async () => {
        const { runtime } = await createRuntimeManager()
        const sendCommand = mock(() => {})
        ;(runtime as unknown as { sendCommand: typeof sendCommand }).sendCommand = sendCommand
        const pending = runtime.sendCommandAndWait<{ isStreaming: boolean }>(
            "solver-a",
            { id: "state-a", type: "get_state" },
            1_000,
        )
        ;(runtime as unknown as { resolveRpcResponse: (solverId: string, response: unknown) => void }).resolveRpcResponse(
            "solver-a",
            { id: "state-a", type: "response", command: "get_state", success: true, data: { isStreaming: false } },
        )
        await expect(pending).resolves.toEqual({ isStreaming: false })
        expect(sendCommand).toHaveBeenCalledWith("solver-a", { id: "state-a", type: "get_state" })
    })

    test("binds and acknowledges the Lease before Solver initialization", async () => {
        const order: string[] = []
        const lease: IntentLease = {
            challengeId: "challenge-a",
            intentId: "intent-a",
            solverId: "solver-a",
            token: "token",
            generation: 1,
            leaseUntil: "2026-06-15T00:01:00.000Z",
            version: 1,
        }
        await initializeSolverAfterLeaseBinding(
            lease,
            async () => { order.push("bind") },
            async () => { order.push("initialize") },
        )
        expect(order).toEqual(["bind", "initialize"])
    })

    test("does not initialize a Solver when Lease binding fails", async () => {
        const initialize = mock(async () => {})
        await expect(
            initializeSolverAfterLeaseBinding(
                { challengeId: "challenge-a", intentId: "intent-a", solverId: "solver-a", token: "token", generation: 1, leaseUntil: "2026-06-15T00:01:00.000Z", version: 1 },
                async () => { throw new Error("bind failed") },
                initialize,
            ),
        ).rejects.toThrow("bind failed")
        expect(initialize).not.toHaveBeenCalled()
    })

    test("does not start the Lease Reaper when Lease support is disabled", async () => {
        const config = {
            getHostSettings: async () => ({ runtime: {}, challenge: {}, planner: {} }),
        } as unknown as ConfigManager
        const set = mock(() => 1)
        const expireLeases = mock(() => ({ expired: 0 }))
        const timer: LeaseTimer = { set, clear: () => {} }
        new RuntimeManager(config, [], {
            leaseEnabled: false,
            leaseService: { expireLeases } as unknown as GraphService,
            leaseReaperTimer: timer,
        })
        await Promise.resolve()
        expect(expireLeases).not.toHaveBeenCalled()
        expect(set).not.toHaveBeenCalled()
    })

    test("does not bind a Lease to a stopped Solver", async () => {
        const config = {
            getHostSettings: async () => ({ runtime: {}, challenge: {}, planner: {} }),
        } as unknown as ConfigManager
        const acknowledgeIntent = mock(() => { throw new Error("must not acknowledge") })
        const runtime = new RuntimeManager(config, [], {
            leaseEnabled: true,
            leaseService: { expireLeases: () => ({ expired: 0 }), acknowledgeIntent } as unknown as GraphService,
            leaseReaperTimer: { set: () => 1, clear: () => {} },
        })
        const internals = runtime as unknown as { solvers: Map<string, SolverInstance> }
        internals.solvers.set("solver-stopped", {
            id: "solver-stopped", containerId: "container-stopped", name: "solver-stopped", promptName: "test",
            task: "test", challengeId: "challenge-a", status: "stopped", createdAt: 0,
        })
        await expect(runtime.bindIntentLease({
            challengeId: "challenge-a", intentId: "intent-a", solverId: "solver-stopped", token: "token",
            generation: 1, leaseUntil: "2026-06-15T00:01:00.000Z", version: 1,
        })).rejects.toThrow("does not match a running Solver")
        expect(acknowledgeIntent).not.toHaveBeenCalled()
        runtime.stopLeaseReaper()
    })

    test("challenge completion cannot restore a binding from a pending heartbeat", async () => {
        const config = {
            getHostSettings: async () => ({ runtime: {}, challenge: {}, planner: {} }),
        } as unknown as ConfigManager
        let resolveHeartbeat = (_lease: IntentLease) => {}
        const heartbeat = mock(
            () =>
                new Promise<IntentLease>((resolvePromise) => {
                    resolveHeartbeat = resolvePromise
                }),
        )
        const lease: IntentLease = {
            challengeId: "challenge-a",
            intentId: "intent-a",
            solverId: "solver-a",
            token: "runtime-test-token",
            generation: 1,
            leaseUntil: "2026-06-15T00:01:00.000Z",
            version: 1,
        }
        const service = {
            expireLeases: () => ({ expired: 0 }),
            acknowledgeIntent: () => ({ ...lease, version: 2 }),
            heartbeatIntent: heartbeat,
        } as unknown as GraphService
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
        const runtime = new RuntimeManager(config, [], {
            leaseEnabled: true,
            leaseService: service,
            leaseReaperTimer: { set: () => 1, clear: () => {} },
        })
        const internals = runtime as unknown as {
            solvers: Map<string, SolverInstance>
            leaseControllers: Map<string, IntentLeaseController>
        }
        internals.solvers.set("solver-a", {
            id: "solver-a",
            containerId: "container-a",
            name: "solver-a",
            promptName: "test",
            task: "test",
            challengeId: "challenge-a",
            status: "running",
            createdAt: 0,
        })
        await runtime.bindIntentLease(lease, { heartbeatIntervalMs: 1_000, timer })
        for (const callback of [...callbacks.values()]) callback()
        callbacks.clear()
        expect(heartbeat).toHaveBeenCalledTimes(1)
        runtime.stopChallengeLeases("challenge-a")
        expect(internals.leaseControllers.has("solver-a")).toBeFalse()
        resolveHeartbeat({ ...lease, version: 3 })
        await Promise.resolve()
        await Promise.resolve()
        expect(internals.leaseControllers.has("solver-a")).toBeFalse()
        runtime.stopLeaseReaper()
    })

    test("switches an idle checkpointed session in compact, prepare, bind, activate order", async () => {
        const config = { getHostSettings: async () => ({ runtime: {}, challenge: {}, planner: {} }) } as unknown as ConfigManager
        const order: string[] = []
        const acknowledgeIntent = mock((input: { intentId: string; generation: number; expectedVersion: number }) => {
            order.push(`bind:${input.intentId}`)
            return {
                challengeId: "challenge-a", intentId: input.intentId, solverId: "solver-a", token: `token-${input.intentId}`,
                generation: input.generation, leaseUntil: "2026-08-12T00:01:00.000Z", version: input.expectedVersion + 1,
            }
        })
        const runtime = new RuntimeManager(config, [], {
            leaseEnabled: true,
            leaseService: { expireLeases: () => ({ expired: 0 }), acknowledgeIntent } as unknown as GraphService,
            leaseReaperTimer: { set: () => 1, clear: () => {} },
        })
        const internals = runtime as unknown as {
            solvers: Map<string, SolverInstance>
            intentSessions: IntentSessionController
        }
        internals.solvers.set("solver-a", {
            id: "solver-a", containerId: "container-a", name: "solver-a", promptName: "web", profileFingerprint: "fp",
            task: "test", challengeId: "challenge-a", status: "running", createdAt: 0,
        })
        const oldLease: IntentLease = {
            challengeId: "challenge-a", intentId: "old", solverId: "solver-a", token: "old-token", generation: 1,
            leaseUntil: "2026-08-12T00:01:00.000Z", version: 1,
        }
        await runtime.bindIntentLease(oldLease, { timer: { set: () => 1, clear: () => {} } })
        order.length = 0
        internals.intentSessions.finish("solver-a", true)
        const sendCommandAndWait = mock(async (_solverId: string, command: { type: string }) => {
            order.push(command.type)
            return command.type === "get_state" ? { isStreaming: false, isCompacting: false, pendingMessageCount: 0 } : undefined
        })
        ;(runtime as unknown as { sendCommandAndWait: typeof sendCommandAndWait }).sendCommandAndWait = sendCommandAndWait

        await runtime.reuseIntentSession({
            solverId: "solver-a", profileId: "web", profileFingerprint: "fp", context: "focused",
            lease: {
                challengeId: "challenge-a", intentId: "next", solverId: "solver-a", token: "next-token", generation: 1,
                leaseUntil: "2026-08-12T00:01:00.000Z", version: 3,
            },
        })

        expect(order).toEqual(["get_state", "compact", "get_state", "prepare_intent", "bind:next", "activate_intent"])
        expect(runtime.getIntentSessionSnapshot("solver-a")?.tag.intentId).toBe("next")
        runtime.stopChallengeLeases("challenge-a")
        runtime.stopLeaseReaper()
    })

    test("conservatively releases an active Intent and retires a non-reusable Solver at agent_end", async () => {
        const config = { getHostSettings: async () => ({ runtime: {}, challenge: {}, planner: {} }) } as unknown as ConfigManager
        const lease: IntentLease = {
            challengeId: "challenge-a", intentId: "intent-a", solverId: "solver-a", token: "lease-token", generation: 2,
            leaseUntil: "2026-08-12T00:01:00.000Z", version: 4,
        }
        const releaseIntent = mock((_input: Parameters<GraphService["releaseIntent"]>[0]) => ({
            intentId: lease.intentId, version: 6, released: true as const,
        }))
        const runtime = new RuntimeManager(config, [], {
            leaseEnabled: true,
            leaseService: {
                expireLeases: () => ({ expired: 0 }),
                acknowledgeIntent: () => ({ ...lease, version: 5 }),
                releaseIntent,
            } as unknown as GraphService,
            leaseReaperTimer: { set: () => 1, clear: () => {} },
        })
        const internals = runtime as unknown as {
            solvers: Map<string, SolverInstance>
            intentSessions: IntentSessionController
            leaseControllers: Map<string, IntentLeaseController>
            recordAgentEnd: (solverId: string, errorMessage?: string) => Promise<void>
        }
        internals.solvers.set("solver-a", {
            id: "solver-a", containerId: "container-a", name: "solver-a", promptName: "web", task: "test",
            challengeId: "challenge-a", status: "running", createdAt: 0,
        })
        const stopSolver = mock(async () => { internals.solvers.get("solver-a")!.status = "stopped" })
        ;(runtime as unknown as { stopSolver: typeof stopSolver }).stopSolver = stopSolver
        await runtime.bindIntentLease(lease, { timer: { set: () => 1, clear: () => {} } })

        await internals.recordAgentEnd("solver-a")

        expect(releaseIntent).toHaveBeenCalledTimes(1)
        expect(releaseIntent.mock.calls[0][0]).toMatchObject({
            intentId: "intent-a", generation: 2, expectedVersion: 5,
            actor: { id: "solver-a", role: "solver", challengeId: "challenge-a" },
        })
        expect(stopSolver).toHaveBeenCalledTimes(1)
        expect(internals.leaseControllers.has("solver-a")).toBeFalse()
        expect(internals.intentSessions.get("solver-a")?.reuseReady).toBeFalse()
        runtime.stopLeaseReaper()
    })

    test("keeps a checkpointed concluded Solver alive for reuse at agent_end", async () => {
        const config = { getHostSettings: async () => ({ runtime: {}, challenge: {}, planner: {} }) } as unknown as ConfigManager
        const lease: IntentLease = {
            challengeId: "challenge-a", intentId: "intent-a", solverId: "solver-a", token: "lease-token", generation: 1,
            leaseUntil: "2026-08-12T00:01:00.000Z", version: 1,
        }
        const releaseIntent = mock(() => ({ intentId: lease.intentId, version: 3, released: true as const }))
        const runtime = new RuntimeManager(config, [], {
            leaseEnabled: true,
            leaseService: {
                expireLeases: () => ({ expired: 0 }), acknowledgeIntent: () => ({ ...lease, version: 2 }), releaseIntent,
            } as unknown as GraphService,
            leaseReaperTimer: { set: () => 1, clear: () => {} },
        })
        const internals = runtime as unknown as {
            solvers: Map<string, SolverInstance>
            intentSessions: IntentSessionController
            recordAgentEnd: (solverId: string, errorMessage?: string) => Promise<void>
        }
        internals.solvers.set("solver-a", {
            id: "solver-a", containerId: "container-a", name: "solver-a", promptName: "web", task: "test",
            challengeId: "challenge-a", status: "running", createdAt: 0,
        })
        const stopSolver = mock(async () => {})
        ;(runtime as unknown as { stopSolver: typeof stopSolver }).stopSolver = stopSolver
        await runtime.bindIntentLease(lease, { timer: { set: () => 1, clear: () => {} } })
        internals.intentSessions.finish("solver-a", true)

        await internals.recordAgentEnd("solver-a")

        expect(releaseIntent).not.toHaveBeenCalled()
        expect(stopSolver).not.toHaveBeenCalled()
        expect(internals.intentSessions.get("solver-a")?.reuseReady).toBeTrue()
        expect(internals.solvers.get("solver-a")?.status).toBe("running")
        runtime.stopChallengeLeases("challenge-a")
        runtime.stopLeaseReaper()
    })

    test("retires an active Solver when agent_end release races persisted state", async () => {
        const config = { getHostSettings: async () => ({ runtime: {}, challenge: {}, planner: {} }) } as unknown as ConfigManager
        const lease: IntentLease = {
            challengeId: "challenge-a", intentId: "intent-a", solverId: "solver-a", token: "lease-token", generation: 1,
            leaseUntil: "2026-08-12T00:01:00.000Z", version: 1,
        }
        const releaseIntent = mock(() => { throw new Error("version conflict") })
        const runtime = new RuntimeManager(config, [], {
            leaseEnabled: true,
            leaseService: {
                expireLeases: () => ({ expired: 0 }), acknowledgeIntent: () => ({ ...lease, version: 2 }), releaseIntent,
            } as unknown as GraphService,
            leaseReaperTimer: { set: () => 1, clear: () => {} },
        })
        const internals = runtime as unknown as {
            solvers: Map<string, SolverInstance>
            leaseControllers: Map<string, IntentLeaseController>
            recordAgentEnd: (solverId: string, errorMessage?: string) => Promise<void>
        }
        internals.solvers.set("solver-a", {
            id: "solver-a", containerId: "container-a", name: "solver-a", promptName: "web", task: "test",
            challengeId: "challenge-a", status: "running", createdAt: 0,
        })
        const stopSolver = mock(async () => { internals.solvers.get("solver-a")!.status = "stopped" })
        ;(runtime as unknown as { stopSolver: typeof stopSolver }).stopSolver = stopSolver
        await runtime.bindIntentLease(lease, { timer: { set: () => 1, clear: () => {} } })

        await internals.recordAgentEnd("solver-a", "model stopped")

        expect(releaseIntent).toHaveBeenCalledTimes(1)
        expect(stopSolver).toHaveBeenCalledTimes(1)
        expect(internals.leaseControllers.has("solver-a")).toBeFalse()
        runtime.stopLeaseReaper()
    })
})

describe("getAgentEndError", () => {
    test("returns assistant error from agent_end", () => {
        const event = {
            type: "agent_end",
            messages: [
                {
                    role: "user",
                    content: [{ type: "text", text: "hello" }],
                    timestamp: 1,
                },
                {
                    role: "assistant",
                    content: [],
                    stopReason: "error",
                    errorMessage: "402 Insufficient Balance",
                    timestamp: 2,
                },
            ],
        } as unknown as AgentSessionEvent

        expect(getAgentEndError(event)).toBe("402 Insufficient Balance")
    })

    test("ignores successful agent_end", () => {
        const event = {
            type: "agent_end",
            messages: [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "done" }],
                    stopReason: "end_turn",
                    timestamp: 1,
                },
            ],
        } as unknown as AgentSessionEvent

        expect(getAgentEndError(event)).toBeUndefined()
    })
})

describe("hashDockerfileContent", () => {
    test("returns stable hash for identical content", () => {
        const content = "FROM kali\nRUN echo test\n"

        expect(hashDockerfileContent(content)).toBe(hashDockerfileContent(content))
    })

    test("returns different hashes for different content", () => {
        expect(hashDockerfileContent("FROM kali\n")).not.toBe(hashDockerfileContent("FROM kali\nRUN echo test\n"))
    })
})

describe("RuntimeManager host bridge", () => {
    test("getDetails restores subagent parent tool call id from startup snapshot", async () => {
        const { runtime } = await createRuntimeManager()
        const solverId = `solver-${Date.now()}`
        const baseDir = solverDir(solverId)
        tempDirs.push(baseDir)
        await rm(baseDir, { recursive: true, force: true })
        await mkdir(resolve(baseDir, "session"), { recursive: true })
        await Bun.write(
            resolve(baseDir, "startup.json"),
            JSON.stringify({
                createdAt: 1,
                init: { promptName: "pentest-orchestrator", task: "solve" },
                prompt: { name: "pentest-orchestrator", meta: {}, content: "main" },
                paths: { solverDir: baseDir, sessionDir: resolve(baseDir, "session"), workspaceDir: resolve(baseDir, "workspace") },
                sessionOptions: {},
            }),
        )
        await Bun.write(resolve(baseDir, "session", "0001.jsonl"), "")
        const subagentDir = resolve(baseDir, "workspace", ".subagents", "recon-subagent:1")
        await mkdir(resolve(subagentDir, "session"), { recursive: true })
        await Bun.write(
            resolve(subagentDir, "startup.json"),
            JSON.stringify({
                createdAt: 2,
                init: { promptName: "recon", task: "scan", parentToolCallId: "subagent:1", step: 1 },
                prompt: { name: "recon", meta: {}, content: "sub" },
                paths: { subagentDir, sessionDir: resolve(subagentDir, "session"), workspaceDir: resolve(baseDir, "workspace") },
                sessionOptions: {},
            }),
        )
        await Bun.write(resolve(subagentDir, "session", "0001.jsonl"), "")

        const details = await runtime.getDetails(solverId)
        const subagentThread = details?.threads.find((thread) => thread.kind === "subagent")

        expect(subagentThread?.parentToolCallId).toBe("subagent:1")
        expect(subagentThread?.promptName).toBe("recon")
        expect(subagentThread?.task).toBe("scan")
    })

    test("challenge_get_hint returns cached hint without remote fetch or broadcast", async () => {
        const { runtime, challengeManager } = await createRuntimeManager()
        const getChallenge = mock(
            async () =>
                ({
                    id: "web-001",
                    title: "t",
                    difficulty: "easy",
                    description: "",
                    level: 1,
                    total_score: 100,
                    total_got_score: 0,
                    flag_count: 1,
                    flag_got_count: 0,
                    hint_viewed: true,
                    hint_content: "cached hint",
                    instance_status: "running",
                    entrypoint: null,
                    updated_at: new Date().toISOString(),
                    source: "test",
                }) satisfies ChallengeInfoRecord,
        )
        const getHint = mock(async () => {
            throw new Error("should not fetch remote hint")
        })
        const isChallengeCompleted = mock(async () => false)
        const sendCommand = mock(() => {})

        ;(challengeManager as unknown as { getChallenge: typeof getChallenge }).getChallenge = getChallenge
        ;(challengeManager as unknown as { getHint: typeof getHint }).getHint = getHint
        ;(challengeManager as unknown as { isChallengeCompleted: typeof isChallengeCompleted }).isChallengeCompleted = isChallengeCompleted
        ;(runtime as unknown as { sendCommand: typeof sendCommand }).sendCommand = sendCommand
        ;(runtime as unknown as { solverEnvs: Map<string, Record<string, string>> }).solverEnvs.set("solver-a", {
            [CHALLENGE_ENV_CHALLENGE_ID]: "web-001",
        })

        const data = await (
            runtime as unknown as {
                executeHostBridgeAction: (solverId: string, action: string, params: unknown) => Promise<Record<string, unknown>>
            }
        ).executeHostBridgeAction("solver-a", "challenge_get_hint", {})

        expect(getHint).not.toHaveBeenCalled()
        expect(sendCommand).not.toHaveBeenCalled()
        expect(data).toEqual({ code: "web-001", hint_content: "cached hint" })
    })

    test("challenge_get_hint broadcasts fresh hint to running solvers on same challenge", async () => {
        const { runtime, challengeManager } = await createRuntimeManager()
        const getChallenge = mock(async () => undefined)
        const getHint = mock(async () => ({
            remote: { code: "web-001", hint_content: "fresh hint" },
            challenge: undefined,
            is_completed: false,
        }))
        const sendCommand = mock(() => {})

        ;(challengeManager as unknown as { getChallenge: typeof getChallenge }).getChallenge = getChallenge
        ;(challengeManager as unknown as { getHint: typeof getHint }).getHint = getHint
        ;(runtime as unknown as { sendCommand: typeof sendCommand }).sendCommand = sendCommand
        ;(runtime as unknown as { solvers: Map<string, unknown> }).solvers.set("solver-a", {
            id: "solver-a",
            containerId: "solver-a",
            name: "solver-a",
            promptName: "prompt-a",
            task: "solve",
            challengeId: "web-001",
            status: "running",
            createdAt: Date.now(),
        })
        ;(runtime as unknown as { solvers: Map<string, unknown> }).solvers.set("solver-b", {
            id: "solver-b",
            containerId: "solver-b",
            name: "solver-b",
            promptName: "prompt-b",
            task: "solve",
            challengeId: "web-001",
            status: "running",
            createdAt: Date.now(),
        })
        ;(runtime as unknown as { solvers: Map<string, unknown> }).solvers.set("solver-c", {
            id: "solver-c",
            containerId: "solver-c",
            name: "solver-c",
            promptName: "prompt-c",
            task: "solve",
            challengeId: "other",
            status: "running",
            createdAt: Date.now(),
        })
        ;(runtime as unknown as { solverEnvs: Map<string, Record<string, string>> }).solverEnvs.set("solver-a", {
            [CHALLENGE_ENV_CHALLENGE_ID]: "web-001",
        })

        const data = await (
            runtime as unknown as {
                executeHostBridgeAction: (solverId: string, action: string, params: unknown) => Promise<Record<string, unknown>>
            }
        ).executeHostBridgeAction("solver-a", "challenge_get_hint", {})

        expect(getHint).toHaveBeenCalledWith("web-001")
        expect(sendCommand).toHaveBeenCalledTimes(2)
        expect(sendCommand).toHaveBeenNthCalledWith(1, "solver-a", {
            type: "steer",
            message:
                "系统同步：赛题 hint 已更新。\n- 立即吸收这条 hint，并结合当前路线评估是否需要转向。\n- 如果它改变了攻击面理解，优先刷新 memory_list / idea_list。\n- hint:\nfresh hint",
        })
        expect(sendCommand).toHaveBeenNthCalledWith(2, "solver-b", {
            type: "steer",
            message:
                "系统同步：赛题 hint 已更新。\n- 立即吸收这条 hint，并结合当前路线评估是否需要转向。\n- 如果它改变了攻击面理解，优先刷新 memory_list / idea_list。\n- hint:\nfresh hint",
        })
        expect(data).toEqual({ code: "web-001", hint_content: "fresh hint" })
    })

    test("challenge_submit_flag uses solver-scoped manager", async () => {
        const { runtime, challengeManager } = await createRuntimeManager()
        const fakeResult = {
            remote: { correct: true },
            challenge: {
                id: "web-001",
                title: "t",
                difficulty: "easy",
                description: "",
                level: 1,
                total_score: 100,
                total_got_score: 100,
                flag_count: 1,
                flag_got_count: 1,
                hint_viewed: false,
                instance_status: "running",
                entrypoint: null,
                updated_at: new Date().toISOString(),
                source: "test",
            },
            is_completed: true,
        }
        const submitFlag = mock(async () => fakeResult)

        ;(challengeManager as unknown as { submitFlag: typeof submitFlag }).submitFlag = submitFlag
        ;(runtime as unknown as { solvers: Map<string, unknown> }).solvers.set("solver-a", {
            id: "solver-a",
            containerId: "solver-a",
            name: "solver-a",
            promptName: "test-prompt",
            task: "solve it",
            status: "running",
            createdAt: Date.now(),
        })
        ;(runtime as unknown as { solverEnvs: Map<string, Record<string, string>> }).solverEnvs.set("solver-a", {
            [CHALLENGE_ENV_CHALLENGE_ID]: "web-001",
        })

        const data = await (
            runtime as unknown as {
                executeHostBridgeAction: (solverId: string, action: string, params: unknown) => Promise<Record<string, unknown>>
            }
        ).executeHostBridgeAction("solver-a", "challenge_submit_flag", {
            flag: "flag{ok}",
            writeup: "upload polyglot bypass -> webshell -> read flag",
        })

        expect(submitFlag).toHaveBeenCalledWith("web-001", "flag{ok}", {
            solverId: "solver-a",
            promptName: "test-prompt",
            modelName: undefined,
            writeup: "upload polyglot bypass -> webshell -> read flag",
        })
        expect(data.challenge_id).toBe("web-001")
        expect(data.is_completed).toBe(true)
    })

    test("challenge_is_completed uses solver-scoped manager", async () => {
        const { runtime, challengeManager } = await createRuntimeManager()
        const isChallengeCompleted = mock(async () => true)

        ;(challengeManager as unknown as { isChallengeCompleted: typeof isChallengeCompleted }).isChallengeCompleted = isChallengeCompleted
        ;(runtime as unknown as { solverEnvs: Map<string, Record<string, string>> }).solverEnvs.set("solver-a", {
            [CHALLENGE_ENV_CHALLENGE_ID]: "web-001",
        })

        const data = await (
            runtime as unknown as {
                executeHostBridgeAction: (solverId: string, action: string, params: unknown) => Promise<Record<string, unknown>>
            }
        ).executeHostBridgeAction("solver-a", "challenge_is_completed", {})

        expect(isChallengeCompleted).toHaveBeenCalledWith("web-001")
        expect(data.challenge_id).toBe("web-001")
        expect(data.is_completed).toBe(true)
    })
})
