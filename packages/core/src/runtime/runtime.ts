import Dockerode from "dockerode"
import { basename, dirname, resolve } from "node:path"
import { appendFile, mkdir, readdir, rename } from "node:fs/promises"
import type {
    ContainerConfig,
    HostBridgeHandler,
    RuntimeMessageThread,
    RuntimeSolverDetails,
    SolverEventHandler,
    SolverInstance,
} from "./types"
import { ARCHIVE_SOLVERS_DIR, SOLVERS_DIR, solverDir, solverSessionDir, solverStartupPath, solverWorkspaceDir } from "./types"
import { ConfigManager, DEFAULT_CONFIG_DIR } from "../config/index"
import { CHALLENGE_ENV_CHALLENGE_ID } from "../challenge/env"
import type { AgentSessionEvent } from "@mariozechner/pi-coding-agent"
import type { Message } from "@mariozechner/pi-ai"
import type { HostBridgeRequestEvent } from "../challenge/host-bridge-types"
import type { RpcCommand, RpcResponse, SolverInitPayload } from "../solver/rpc/rpc-types"
import type { GraphService } from "../graph/service"
import type { IntentLease, IntentSessionTag } from "../graph/types"
import { IntentLeaseController } from "./intent-lease-controller"
import type { LeaseTimer } from "./intent-lease-controller"
import { IntentLeaseReaper } from "./intent-lease-reaper"
import { IntentSessionController } from "./intent-session-controller"
import type { Subprocess } from "bun"
import {
    DOCKERFILE_HASH_LABEL,
    RUNTIME_IMAGE_ARCH,
    ensureSolverBinary,
    getAgentEndError,
    getAssistantError,
    getStableSolverCreatedAt,
    hashDockerfileContent,
    pathExists,
    readMessagesFromSessionDir,
    readStartup,
    resolveDockerfilePath,
    resolveSolverInjection,
} from "./helpers"
const SOLVER_NAME_PREFIX = "tch-solver"
const DOCKER_PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const

export { getAgentEndError, hashDockerfileContent } from "./helpers"

export async function initializeSolverAfterLeaseBinding<T>(
    lease: IntentLease | undefined,
    bindLease: (lease: IntentLease) => Promise<void>,
    initialize: () => Promise<T>,
): Promise<T> {
    if (lease) await bindLease(lease)
    return initialize()
}

function isHostBridgeRequestEvent(value: unknown): value is HostBridgeRequestEvent {
    if (!value || typeof value !== "object") return false
    const event = value as { type?: unknown; request_id?: unknown; action?: unknown }
    return event.type === "host_bridge_request" && typeof event.request_id === "string" && typeof event.action === "string"
}

function isRpcResponse(value: unknown): value is RpcResponse {
    return !!value && typeof value === "object" && (value as { type?: unknown }).type === "response"
}

interface PendingRpcCommand {
    command: string
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: Timer
}

const INTENT_SWITCH_COMPACTION = [
    "Preserve verified Challenge findings, reusable tool results, and workspace knowledge.",
    "Remove the previous Intent objective, completion conditions, Lease details, and unfinished instructions.",
    "Do not invent or promote unverified findings during compaction.",
].join(" ")

function assertIdleSolverState(value: unknown): void {
    if (!value || typeof value !== "object") throw new Error("Solver returned an invalid state")
    const state = value as { isStreaming?: unknown; isCompacting?: unknown; pendingMessageCount?: unknown }
    if (state.isStreaming === true || state.isCompacting === true || (typeof state.pendingMessageCount === "number" && state.pendingMessageCount > 0)) {
        throw new Error("Solver session is not idle")
    }
}

function getMessageTimestamp(message: { timestamp?: unknown }): number | undefined {
    return typeof message.timestamp === "number" ? message.timestamp : undefined
}

function normalizeToolResultContent(payload: unknown): Array<{ type: "text"; text: string } | Record<string, unknown>> {
    if (payload && typeof payload === "object" && "content" in payload) {
        const content = (payload as { content?: unknown }).content
        if (Array.isArray(content)) {
            return content.filter((item): item is { type: "text"; text: string } | Record<string, unknown> => !!item && typeof item === "object")
        }
    }

    if (typeof payload === "string" && payload.trim()) {
        return [{ type: "text", text: payload }]
    }

    if (payload == null) return []

    try {
        return [{ type: "text", text: JSON.stringify(payload, null, 2) }]
    } catch {
        return [{ type: "text", text: String(payload) }]
    }
}

function buildRuntimeToolResultMessage(event: AgentSessionEvent): Message | undefined {
    if (event.type !== "tool_execution_end") return
    if (!event.toolCallId || !event.toolName) return

    const payload = event.result
    const message = {
        role: "toolResult",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        content: normalizeToolResultContent(payload),
        isError: event.isError === true,
        timestamp: "timestamp" in event && typeof event.timestamp === "number" ? event.timestamp : Date.now(),
    } as Message & { details?: unknown }

    if (payload && typeof payload === "object" && "details" in payload) {
        message.details = (payload as { details?: unknown }).details
    }

    return message
}

function upsertToolResultMessage(messages: Message[], nextMessage: Message): Message[] {
    const toolCallId = "toolCallId" in nextMessage && typeof nextMessage.toolCallId === "string" ? nextMessage.toolCallId : ""
    if (!toolCallId) return [...messages, nextMessage]

    const index = messages.findIndex(
        (message) => message.role === "toolResult" && "toolCallId" in message && typeof message.toolCallId === "string" && message.toolCallId === toolCallId,
    )
    if (index < 0) return [...messages, nextMessage]

    const merged = [...messages]
    merged[index] = {
        ...merged[index],
        ...nextMessage,
    }
    return merged
}

function mergeMainThreadMessages(baseMessages: Message[], liveMessages: Message[]): Message[] {
    if (liveMessages.length === 0) return baseMessages

    let merged = [...baseMessages]
    for (const liveMessage of liveMessages) {
        merged = upsertToolResultMessage(merged, liveMessage)
    }

    return merged
        .map((message, index) => ({ message, index }))
        .sort((left, right) => {
            const leftTs = getMessageTimestamp(left.message)
            const rightTs = getMessageTimestamp(right.message)
            if (leftTs === undefined && rightTs === undefined) return left.index - right.index
            if (leftTs === undefined) return 1
            if (rightTs === undefined) return -1
            if (leftTs === rightTs) return left.index - right.index
            return leftTs - rightTs
        })
        .map((item) => item.message)
}

function getTextContent(content: unknown): string {
    if (typeof content === "string") return content.trim()
    if (!Array.isArray(content)) return ""
    return content
        .filter((item): item is { type: string; text?: string } => !!item && typeof item === "object" && "type" in item)
        .filter((item) => item.type === "text" && typeof item.text === "string")
        .map((item) => item.text)
        .join("\n")
        .trim()
}

function getObserverReasonLabel(message: { role?: unknown; content?: unknown }, index: number): string {
    if (message.role !== "user") return `Observer #${index + 1}`
    const text = getTextContent(message.content)
    const reason = text.match(/本次触发原因:\s*([^\n]+)/)?.[1]?.trim()
    return reason ? `Observer ${reason}` : `Observer #${index + 1}`
}

function splitObserverThreads(
    solverId: string,
    session: { sessionId?: string; createdAt?: number; messages: Array<{ role?: unknown; timestamp?: unknown; content?: unknown }> },
): RuntimeMessageThread[] {
    const groups: Array<Array<{ role?: unknown; timestamp?: unknown; content?: unknown }>> = []
    let current: Array<{ role?: unknown; timestamp?: unknown; content?: unknown }> = []

    for (const message of session.messages) {
        if (message.role === "user" && current.length > 0) {
            groups.push(current)
            current = [message]
            continue
        }
        current.push(message)
    }

    if (current.length > 0) {
        groups.push(current)
    }

    return groups.map((messages, index) => {
        const firstMessage = messages[0]
        return {
            id: `${solverId}:observer:${index + 1}`,
            solverId,
            kind: "observer",
            label: getObserverReasonLabel(firstMessage ?? {}, index),
            promptName: "observer",
            sessionId: session.sessionId,
            createdAt: getMessageTimestamp(firstMessage ?? {}) ?? session.createdAt,
            messages: messages as RuntimeMessageThread["messages"],
        }
    })
}

function readDockerBuildProxyArgs(): string[] {
    const args: string[] = []
    for (const key of DOCKER_PROXY_ENV_KEYS) {
        const value = process.env[key]?.trim()
        if (!value) continue
        args.push("--build-arg", `${key}=${value}`)
    }
    return args
}

function formatError(error: unknown): string {
    return error instanceof Error ? error.stack || error.message : String(error)
}

function solverStartupLogPath(solverId: string): string {
    return resolve(solverDir(solverId), "startup.log")
}

export class RuntimeManager {
    private docker: Dockerode
    private config: ContainerConfig
    private solvers = new Map<string, SolverInstance>()
    private procs = new Map<string, Subprocess<"pipe", "pipe", "pipe">>()
    private solverEnvs = new Map<string, Record<string, string>>()
    private liveMainThreadMessages = new Map<string, Message[]>()
    private hostBridgeHandlers: HostBridgeHandler[]
    private hostConfig: ConfigManager
    private ready: Promise<void>
    private eventHandlers: SolverEventHandler[] = []
    private leaseControllers = new Map<string, IntentLeaseController>()
    private readonly leaseService?: GraphService
    private readonly leaseEnabled: boolean
    private readonly leaseReaper?: IntentLeaseReaper
    private readonly intentSessions = new IntentSessionController()
    private readonly pendingRpcCommands = new Map<string, Map<string, PendingRpcCommand>>()

    constructor(
        config: ConfigManager,
        hostBridgeHandlers: HostBridgeHandler[],
        options: {
            leaseEnabled?: boolean
            leaseService?: GraphService
            leaseReaperIntervalMs?: number
            leaseReaperTimer?: LeaseTimer
        } = {},
    ) {
        this.docker = new Dockerode()
        this.config = {
            image: "cairnpilot:latest",
            binds: [`${DEFAULT_CONFIG_DIR}:/root/.cairnpilot/config:ro`],
        }
        this.hostConfig = config
        this.hostBridgeHandlers = hostBridgeHandlers
        this.leaseEnabled = options.leaseEnabled === true
        this.leaseService = options.leaseService
        if (this.leaseEnabled && this.leaseService) {
            this.leaseReaper = new IntentLeaseReaper({
                intervalMs: options.leaseReaperIntervalMs ?? 5_000,
                service: this.leaseService,
                timer: options.leaseReaperTimer,
                onError: (error) => console.error("[runtime] Lease expiry scan failed", formatError(error)),
            })
            this.leaseReaper.start()
        }
        this.ready = this.reloadFromConfig()
    }

    private async ensureReady(): Promise<void> {
        await this.ready
    }

    async reloadFromConfig(): Promise<void> {
        const hostSettings = await this.hostConfig.getHostSettings()
        this.config = { ...this.config, ...hostSettings.runtime }
    }

    async init(onProgress?: (message: string) => void) {
        await this.ensureReady()
        await this.ensureImage(onProgress)
        const execName = basename(process.execPath).toLowerCase()
        if (execName === "bun" || execName === "bun.exe") {
            onProgress?.("Compiling runtime solver binary...")
            await ensureSolverBinary()
        }
    }

    onEvent(handler: SolverEventHandler) {
        this.eventHandlers.push(handler)
    }

    private emit(solverId: string, event: AgentSessionEvent) {
        const liveMessage = buildRuntimeToolResultMessage(event)
        if (liveMessage) {
            const current = this.liveMainThreadMessages.get(solverId) ?? []
            this.liveMainThreadMessages.set(solverId, upsertToolResultMessage(current, liveMessage))
        }
        for (const handler of this.eventHandlers) {
            try {
                handler(solverId, event)
            } catch {
                // ignore handler errors
            }
        }
    }

    private async recordAgentEnd(solverId: string, errorMessage?: string): Promise<void> {
        const solver = this.solvers.get(solverId)
        if (solver) {
            if (errorMessage) solver.error = errorMessage
            else delete solver.error
        }

        const session = this.intentSessions.get(solverId)
        const controller = this.leaseControllers.get(solverId)
        const binding = controller?.getActiveBinding()
        if (!session || session.phase !== "active" || !controller || !binding || !this.leaseService) return
        if (session.tag.challengeId !== binding.challengeId || session.tag.intentId !== binding.intentId ||
            session.tag.generation !== binding.generation) return

        try {
            this.leaseService.releaseIntent({
                actor: { id: binding.solverId, role: "solver", challengeId: binding.challengeId },
                idempotencyKey: `runtime-agent-end-release:${binding.intentId}:${binding.generation}`,
                intentId: binding.intentId,
                token: binding.token,
                generation: binding.generation,
                expectedVersion: binding.version,
            })
        } catch {
            // Stop the heartbeat and Runtime; the persisted Lease Reaper remains
            // authoritative if a concurrent state change prevented release.
        }
        controller.stop()
        this.leaseControllers.delete(solverId)
        this.intentSessions.finish(solverId, false)

        const current = this.solvers.get(solverId)
        if (current && (current.status === "running" || current.status === "starting")) {
            try {
                await this.stopSolver(solverId)
            } catch {
                // Process exit or the Lease Reaper will complete conservative recovery.
            }
        }
    }

    private clearSolverRuntimeState(solverId: string): void {
        this.leaseControllers.get(solverId)?.stop()
        this.leaseControllers.delete(solverId)
        this.procs.delete(solverId)
        this.solverEnvs.delete(solverId)
        this.liveMainThreadMessages.delete(solverId)
        this.rejectPendingRpcCommands(solverId, new Error("solver process is not available"))
        this.intentSessions.clear(solverId)
    }

    private async appendSolverStartupLog(solverId: string, line: string): Promise<void> {
        const text = line.trim()
        if (!text) return
        try {
            await appendFile(solverStartupLogPath(solverId), `${new Date().toISOString()} ${text}\n`)
        } catch (error) {
            console.error(`[runtime:${solverId}] failed to append startup log`, formatError(error))
        }
    }

    private normalizeSolverEnv(solverEnv?: Record<string, string>): Record<string, string> {
        if (!solverEnv) return {}
        const normalized: Record<string, string> = {}
        for (const [rawKey, rawValue] of Object.entries(solverEnv)) {
            const key = rawKey.trim()
            if (!key) continue
            if (typeof rawValue !== "string") continue
            normalized[key] = rawValue
        }
        return normalized
    }

    private getSolverEnvValue(solverId: string, key: string): string | undefined {
        const solverEnv = this.solverEnvs.get(solverId)
        if (!solverEnv) return
        const value = solverEnv[key]
        if (typeof value !== "string") return
        const text = value.trim()
        return text || undefined
    }

    private async executeHostBridgeAction(
        solverId: string,
        action: HostBridgeRequestEvent["action"],
        params: unknown,
        requestId = `legacy-${solverId}-${action}`,
        toolCallId?: string,
        intentSession?: IntentSessionTag,
    ): Promise<unknown> {
        for (const handler of this.hostBridgeHandlers) {
            const result = await handler.handle({
                solverId,
                requestId,
                toolCallId,
                action,
                params,
                getSolverEnvValue: (key: string) => this.getSolverEnvValue(solverId, key),
                getSolver: () => this.get(solverId),
                getSolverWorkspacePath: () => solverWorkspaceDir(solverId),
                getSolverStartup: () => readStartup(solverStartupPath(solverId)),
                listSolvers: () => this.list(),
                sendCommand: (targetSolverId, command) => this.sendCommand(targetSolverId, command),
                getIntentLeaseBinding: () => this.leaseControllers.get(solverId)?.getActiveBinding(),
                updateIntentLeaseBinding: (lease) => this.leaseControllers.get(solverId)?.update(lease),
                stopIntentLease: () => {
                    this.leaseControllers.get(solverId)?.stop()
                    this.leaseControllers.delete(solverId)
                },
                revokeIntentLease: (error) => this.leaseControllers.get(solverId)?.revoke(error),
                intentSession,
                isCurrentIntentSession: (tag) => this.intentSessions.isCurrent(solverId, tag),
                finishIntentSession: (reusable) => this.intentSessions.finish(solverId, reusable),
            })
            if (result.handled) {
                return result.data
            }
        }
        throw new Error(`unsupported host bridge action: ${action}`)
    }

    private async handleHostBridgeRequest(solverId: string, request: HostBridgeRequestEvent): Promise<void> {
        const commandId = `host-bridge-${request.request_id}`
        try {
            const data = await this.executeHostBridgeAction(
                solverId,
                request.action,
                request.params,
                request.request_id,
                request.tool_call_id,
                request.intent_session,
            )
            try {
                this.sendCommand(solverId, {
                    id: commandId,
                    type: "host_bridge_response",
                    request_id: request.request_id,
                    success: true,
                    data,
                })
            } catch (sendError) {
                console.error(`[runtime:${solverId}] failed to send host bridge success response`, formatError(sendError))
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            const errorType =
                error && typeof error === "object" && "type" in error && typeof error.type === "string"
                    ? error.type
                    : "internal"
            try {
                this.sendCommand(solverId, {
                    id: commandId,
                    type: "host_bridge_response",
                    request_id: request.request_id,
                    success: false,
                    error: message,
                    error_type: errorType,
                })
            } catch (sendError) {
                console.error(`[runtime:${solverId}] failed to send host bridge error response`, formatError(sendError))
            }
        }
    }

    /** Check if Docker daemon is accessible */
    async ping(): Promise<boolean> {
        try {
            await this.docker.ping()
            return true
        } catch {
            return false
        }
    }

    /** Check if the configured image exists locally */
    async hasImage(image?: string): Promise<boolean> {
        try {
            const img = this.docker.getImage(image ?? this.config.image)
            await img.inspect()
            return true
        } catch {
            return false
        }
    }

    private async getDockerfileHash(dockerfilePath: string): Promise<string> {
        const content = await Bun.file(dockerfilePath).text()
        return hashDockerfileContent(content)
    }

    private async getImageDockerfileHash(image?: string): Promise<string | undefined> {
        try {
            const img = this.docker.getImage(image ?? this.config.image)
            const inspect = await img.inspect()
            return inspect.Config?.Labels?.[DOCKERFILE_HASH_LABEL]
        } catch {
            return
        }
    }

    private async getImageArchitecture(image?: string): Promise<string | undefined> {
        try {
            const img = this.docker.getImage(image ?? this.config.image)
            const inspect = await img.inspect()
            return inspect.Architecture
        } catch {
            return
        }
    }

    /**
     * Ensure the solver image exists. If not, build it from the Dockerfile.
     *
     * Dockerfile resolution order:
     *   1. ~/.cairnpilot/config/Dockerfile  (user-customizable)
     *   2. Built-in Dockerfile bundled with the package
     *
     * If the user copy doesn't exist, the built-in one is copied there first.
     */
    async ensureImage(onProgress?: (message: string) => void): Promise<void> {
        const dockerfilePath = await resolveDockerfilePath(onProgress)
        const imageExists = await this.hasImage()

        if (imageExists) {
            const actualArchitecture = await this.getImageArchitecture()
            if (actualArchitecture === RUNTIME_IMAGE_ARCH) return
            onProgress?.(`Image ${this.config.image} has wrong architecture (${actualArchitecture ?? "unknown"}); rebuilding...`)
        }

        const expectedDockerfileHash = await this.getDockerfileHash(dockerfilePath)
        onProgress?.(`Building image ${this.config.image} from ${dockerfilePath}...`)

        const contextDir = dirname(dockerfilePath)
        const proxyArgs = readDockerBuildProxyArgs()
        const proc = Bun.spawn(
            [
                "docker",
                "buildx",
                "build",
                "--platform",
                "linux/amd64",
                "--load",
                "-t",
                this.config.image,
                "-f",
                dockerfilePath,
                "--label",
                `${DOCKERFILE_HASH_LABEL}=${expectedDockerfileHash}`,
                ...proxyArgs,
                contextDir,
            ],
            {
                stdout: "pipe",
                stderr: "pipe",
            },
        )

        const decoder = new TextDecoder()
        const readProgress = async (stream: ReadableStream<Uint8Array> | null) => {
            if (!stream) return
            const reader = stream.getReader()
            let buffer = ""
            while (true) {
                const { done, value } = await reader.read()
                if (done) break
                buffer += decoder.decode(value)
                const lines = buffer.split("\n")
                buffer = lines.pop() ?? ""
                for (const line of lines) {
                    const text = line.trim()
                    if (text) onProgress?.(text)
                }
            }
            const tail = buffer.trim()
            if (tail) onProgress?.(tail)
        }

        await Promise.all([readProgress(proc.stdout), readProgress(proc.stderr)])
        const exitCode = await proc.exited
        if (exitCode !== 0) {
            throw new Error(`Failed to build image ${this.config.image} (exit ${exitCode})`)
        }

        const builtArchitecture = await this.getImageArchitecture()
        if (builtArchitecture !== RUNTIME_IMAGE_ARCH) {
            throw new Error(`Image ${this.config.image} built with wrong architecture: ${builtArchitecture ?? "unknown"} (expected ${RUNTIME_IMAGE_ARCH})`)
        }

        onProgress?.(`Image ${this.config.image} built successfully`)
    }

    /** Start a new solver container for a given prompt */
    async launch(
        promptName: string,
        task: string,
        solverEnv?: Record<string, string>,
        options?: { solverId?: string; intentLease?: IntentLease; profileFingerprint?: string },
    ): Promise<SolverInstance> {
        await this.ensureReady()
        await this.ensureImage()

        const id = options?.solverId?.trim() || crypto.randomUUID().slice(0, 8)
        const existing = this.solvers.get(id)
        if (existing && ["starting", "running", "stopping"].includes(existing.status)) {
            throw new Error(`Solver ${id} is already active`)
        }
        const name = `${SOLVER_NAME_PREFIX}-${id}`
        const normalizedSolverEnv = this.normalizeSolverEnv(solverEnv)

        const solver: SolverInstance = {
            id,
            containerId: name,
            name,
            promptName,
            profileFingerprint: options?.profileFingerprint,
            task,
            challengeId: normalizedSolverEnv[CHALLENGE_ENV_CHALLENGE_ID]?.trim() || undefined,
            status: "starting",
            createdAt: Date.now(),
        }
        this.solvers.set(id, solver)
        this.solverEnvs.set(id, normalizedSolverEnv)

        const baseDir = solverDir(id)
        const sessionDir = solverSessionDir(id)
        const workspaceDir = solverWorkspaceDir(id)
        const containerRuntimeDir = "/runtime"
        const containerSessionDir = `${containerRuntimeDir}/session`
        const containerWorkspaceDir = "/root/workspace"

        await mkdir(baseDir, { recursive: true })
        await mkdir(sessionDir, { recursive: true })
        await mkdir(workspaceDir, { recursive: true })

        const binds = [
            ...(this.config.binds ?? []),
            `${baseDir}:${containerRuntimeDir}`,
            `${workspaceDir}:${containerWorkspaceDir}`,
        ]

        const injection = await resolveSolverInjection()
        binds.push(...injection.binds)

        try {
            const command = this.buildSolverRpcCommand(
                injection.cmd,
                {
                    ...normalizedSolverEnv,
                    CAIRNPILOT_SOLVER_BASE_DIR: containerRuntimeDir,
                    CAIRNPILOT_SOLVER_SESSION_DIR: containerSessionDir,
                    CAIRNPILOT_SOLVER_WORKSPACE: containerWorkspaceDir,
                },
            )
            const args = this.buildDockerArgs(name, binds, command, containerWorkspaceDir)

            const proc = Bun.spawn(args, {
                stdin: "pipe",
                stdout: "pipe",
                stderr: "pipe",
            })

            this.procs.set(id, proc)
            solver.status = "running"

            await initializeSolverAfterLeaseBinding(
                options?.intentLease,
                async (lease) => { await this.bindIntentLease(lease) },
                async () => {
                    // Start reading JSONL, wait for init handshake to complete
                    const initReady = this.readStream(id, proc)
                    const initPayload: SolverInitPayload = {
                        solverId: id,
                        promptName,
                        task,
                        challengeId: solver.challengeId,
                        intentSession: this.intentSessions.get(id)?.tag,
                    }
                    proc.stdin.write(JSON.stringify(initPayload) + "\n")
                    await initReady
                },
            )

            // Init done — task prompt is auto-executed by RPC server

            return solver
        } catch (err) {
            const binding = this.leaseControllers.get(id)?.getActiveBinding()
            if (binding && this.leaseService) {
                try {
                    this.leaseService.releaseIntent({
                        actor: { id: binding.solverId, role: "solver", challengeId: binding.challengeId },
                        idempotencyKey: `runtime-launch-release:${binding.intentId}:${binding.generation}`,
                        intentId: binding.intentId,
                        token: binding.token,
                        generation: binding.generation,
                        expectedVersion: binding.version,
                    })
                } catch {
                    // The persisted Lease Reaper remains the fallback recovery path.
                }
            }
            solver.status = "error"
            solver.error = err instanceof Error ? err.message : String(err)
            await this.appendSolverStartupLog(id, `[launch-error] ${solver.error}`)
            this.clearSolverRuntimeState(id)
            throw err
        }
    }

    /** Build `docker run` CLI arguments from config */
    private buildDockerArgs(name: string, binds: string[], cmd: string[], workdir: string): string[] {
        const args: string[] = [
            "docker",
            "run",
            "-i",
            "--platform",
            "linux/amd64",
            "--network",
            this.config.networkMode ?? "host",
            "--name",
            name,
            "-w",
            workdir,
        ]

        args.push("--rm")

        for (const bind of binds) args.push("-v", bind)

        for (const envVar of this.buildEnv()) args.push("-e", envVar)

        args.push(this.config.image, ...cmd)
        return args
    }

    /** Send an RPC command to a solver's stdin */
    sendCommand(solverId: string, command: RpcCommand) {
        const proc = this.procs.get(solverId)
        if (!proc) throw new Error(`No process for solver ${solverId}`)
        proc.stdin.write(JSON.stringify(command) + "\n")
    }

    sendCommandAndWait<T = unknown>(solverId: string, command: RpcCommand, timeoutMs = 30_000): Promise<T> {
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("timeoutMs must be a positive integer")
        const id = command.id?.trim() || `runtime-${crypto.randomUUID()}`
        let pending = this.pendingRpcCommands.get(solverId)
        if (!pending) {
            pending = new Map()
            this.pendingRpcCommands.set(solverId, pending)
        }
        if (pending.has(id)) throw new Error(`RPC command ${id} is already pending`)
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                pending!.delete(id)
                if (pending!.size === 0) this.pendingRpcCommands.delete(solverId)
                reject(new Error(`solver RPC timeout: ${command.type}`))
            }, timeoutMs)
            pending!.set(id, {
                command: command.type,
                resolve: (value) => resolve(value as T),
                reject,
                timer,
            })
            try {
                this.sendCommand(solverId, { ...command, id })
            } catch (error) {
                clearTimeout(timer)
                pending!.delete(id)
                if (pending!.size === 0) this.pendingRpcCommands.delete(solverId)
                reject(error instanceof Error ? error : new Error(String(error)))
            }
        })
    }

    private resolveRpcResponse(solverId: string, response: RpcResponse): void {
        if (!response.id) return
        const pendingById = this.pendingRpcCommands.get(solverId)
        const pending = pendingById?.get(response.id)
        if (!pending) return
        pendingById!.delete(response.id)
        if (pendingById!.size === 0) this.pendingRpcCommands.delete(solverId)
        clearTimeout(pending.timer)
        if (response.command !== pending.command) {
            pending.reject(new Error(`solver RPC response mismatch: expected ${pending.command}, received ${response.command}`))
        } else if (!response.success) {
            pending.reject(new Error(response.error))
        } else {
            pending.resolve(response.data)
        }
    }

    private rejectPendingRpcCommands(solverId: string, error: Error): void {
        const pendingById = this.pendingRpcCommands.get(solverId)
        if (!pendingById) return
        this.pendingRpcCommands.delete(solverId)
        for (const pending of pendingById.values()) {
            clearTimeout(pending.timer)
            pending.reject(error)
        }
    }

    /** Stop a solver container */
    async stopSolver(solverId: string) {
        const solver = this.solvers.get(solverId)
        if (!solver) throw new Error(`Solver ${solverId} not found`)

        solver.status = "stopping"

        try {
            const stop = Bun.spawn(["docker", "stop", solver.containerId], {
                stdout: "ignore",
                stderr: "ignore",
            })
            await stop.exited
        } catch {
            // Container may already be stopped
        } finally {
            solver.status = "stopped"
            this.clearSolverRuntimeState(solverId)
        }
    }

    async bindIntentLease(
        lease: IntentLease,
        options: { heartbeatIntervalMs?: number; leaseDurationMs?: number; timer?: LeaseTimer; sessionTag?: IntentSessionTag } = {},
    ): Promise<IntentLease> {
        if (!this.leaseEnabled || !this.leaseService) throw new Error("Graph Lease support is disabled")
        const solver = this.solvers.get(lease.solverId)
        if (!solver || solver.status !== "running" || solver.challengeId !== lease.challengeId) {
            throw new Error("Lease does not match a running Solver")
        }
        let controller = this.leaseControllers.get(lease.solverId)
        if (!controller) {
            controller = new IntentLeaseController({
                heartbeatIntervalMs: options.heartbeatIntervalMs ?? 10_000,
                leaseDurationMs: options.leaseDurationMs ?? 30_000,
                timer: options.timer,
                heartbeat: async (current, leaseDurationMs) =>
                    this.leaseService!.heartbeatIntent({
                        actor: { id: current.solverId, role: "solver", challengeId: current.challengeId },
                        idempotencyKey: `runtime-heartbeat:${current.intentId}:${current.generation}:${current.version}`,
                        intentId: current.intentId,
                        token: current.token,
                        generation: current.generation,
                        expectedVersion: current.version,
                        leaseDurationMs,
                    }),
            })
            this.leaseControllers.set(lease.solverId, controller)
        }
        const running = this.leaseService.acknowledgeIntent({
            actor: { id: lease.solverId, role: "solver", challengeId: lease.challengeId },
            idempotencyKey: `runtime-ack:${lease.intentId}:${lease.generation}`,
            intentId: lease.intentId,
            token: lease.token,
            generation: lease.generation,
            expectedVersion: lease.version,
        })
        controller.bind(running)
        this.intentSessions.bind(running, options.sessionTag)
        return running
    }

    getIntentSessionSnapshot(solverId: string) {
        return this.intentSessions.get(solverId)
    }

    async reuseIntentSession(input: {
        solverId: string
        profileId: string
        profileFingerprint: string
        lease: IntentLease
        context: string
    }): Promise<void> {
        const solver = this.solvers.get(input.solverId)
        if (!solver || solver.status !== "running" || solver.challengeId !== input.lease.challengeId) {
            throw new Error("Reusable Solver does not match the target Challenge")
        }
        if (solver.promptName !== input.profileId) throw new Error("Reusable Solver Profile is incompatible")
        if (!solver.profileFingerprint || solver.profileFingerprint !== input.profileFingerprint) {
            throw new Error("Reusable Solver toolchain is incompatible")
        }
        const snapshot = this.intentSessions.get(input.solverId)
        if (!snapshot?.reuseReady || snapshot.phase !== "checkpointed") {
            throw new Error("Solver has no durable concluded Intent checkpoint")
        }

        assertIdleSolverState(await this.sendCommandAndWait(input.solverId, { type: "get_state" }))
        await this.sendCommandAndWait(input.solverId, { type: "compact", customInstructions: INTENT_SWITCH_COMPACTION })
        assertIdleSolverState(await this.sendCommandAndWait(input.solverId, { type: "get_state" }))

        const sessionTag = this.intentSessions.prepare(input.lease)
        try {
            await this.sendCommandAndWait(input.solverId, { type: "prepare_intent", session: sessionTag, context: input.context })
            await this.bindIntentLease(input.lease, { sessionTag })
            await this.sendCommandAndWait(input.solverId, { type: "activate_intent", session: sessionTag })
        } catch (error) {
            const binding = this.leaseControllers.get(input.solverId)?.getActiveBinding()
            if (binding?.intentId === input.lease.intentId && binding.generation === input.lease.generation && this.leaseService) {
                try {
                    this.leaseService.releaseIntent({
                        actor: { id: binding.solverId, role: "solver", challengeId: binding.challengeId },
                        idempotencyKey: `runtime-reuse-release:${binding.intentId}:${binding.generation}`,
                        intentId: binding.intentId,
                        token: binding.token,
                        generation: binding.generation,
                        expectedVersion: binding.version,
                    })
                } catch {
                    // Lease expiry remains authoritative when release races another state change.
                }
            }
            this.leaseControllers.get(input.solverId)?.stop()
            this.leaseControllers.delete(input.solverId)
            this.intentSessions.finish(input.solverId, false)
            try {
                await this.sendCommandAndWait(input.solverId, { type: "clear_intent", sessionEpoch: sessionTag.sessionEpoch }, 1_000)
            } catch {
                // The Coordinator stops this Runtime before falling back to a new Solver.
            }
            throw error
        }
    }

    stopChallengeLeases(challengeId: string): void {
        for (const [solverId, controller] of this.leaseControllers) {
            if (controller.getActiveBinding()?.challengeId !== challengeId) continue
            controller.stop()
            this.leaseControllers.delete(solverId)
            this.intentSessions.finish(solverId, false)
        }
    }

    stopLeaseReaper(): void {
        this.leaseReaper?.stop()
    }

    /** List all tracked solver instances */
    list(): SolverInstance[] {
        return [...this.solvers.values()]
    }

    async listAll(): Promise<SolverInstance[]> {
        const items = new Map<string, SolverInstance>()
        for (const solver of this.solvers.values()) items.set(solver.id, solver)

        let solverIds: string[] = []
        try {
            solverIds = (await readdir(SOLVERS_DIR, { withFileTypes: true }))
                .filter((entry) => entry.isDirectory())
                .map((entry) => entry.name)
        } catch {
            return [...items.values()].sort((a, b) => b.createdAt - a.createdAt)
        }

        for (const solverId of solverIds) {
            if (items.has(solverId)) continue
            const startup = await readStartup(solverStartupPath(solverId))
            const mainSession = await readMessagesFromSessionDir(solverSessionDir(solverId))
            const startupInit =
                startup && typeof startup === "object" && "init" in startup
                    ? (startup as { init?: { promptName?: string; task?: string; challengeId?: string } }).init
                    : undefined
            const status = getAssistantError(mainSession.messages) ? "error" : "stopped"
            const createdAt = await getStableSolverCreatedAt(solverId, startup, mainSession.createdAt)
            items.set(solverId, {
                id: solverId,
                containerId: `${SOLVER_NAME_PREFIX}-${solverId}`,
                name: `${SOLVER_NAME_PREFIX}-${solverId}`,
                promptName: startupInit?.promptName ?? "unknown",
                task: startupInit?.task ?? "",
                challengeId: startupInit?.challengeId?.trim() || undefined,
                status,
                createdAt,
                error: getAssistantError(mainSession.messages),
            })
        }

        return [...items.values()].sort((a, b) => b.createdAt - a.createdAt)
    }

    /** Get a solver by ID */
    get(solverId: string): SolverInstance | undefined {
        return this.solvers.get(solverId)
    }

    async getDetails(solverId: string): Promise<RuntimeSolverDetails | undefined> {
        const solver = this.get(solverId) ?? (await this.listAll()).find((item) => item.id === solverId)
        if (!solver) return undefined

        const startup = await readStartup(solverStartupPath(solverId))
        const mainSession = await readMessagesFromSessionDir(solverSessionDir(solverId))
        const threads: RuntimeMessageThread[] = [
            {
                id: `${solverId}:main`,
                solverId,
                kind: "main",
                label: "Main",
                promptName: solver.promptName,
                task: solver.task,
                sessionId: mainSession.sessionId,
                createdAt: mainSession.createdAt,
                messages: mergeMainThreadMessages(mainSession.messages, this.liveMainThreadMessages.get(solverId) ?? []),
            },
        ]

        const subagentsDir = resolve(solverWorkspaceDir(solverId), ".subagents")
        try {
            const entries = await readdir(subagentsDir, { withFileTypes: true })
            for (const entry of entries) {
                if (!entry.isDirectory()) continue
                const subagentDir = resolve(subagentsDir, entry.name)
                const subStartup = await readStartup(resolve(subagentDir, "startup.json"))
                const subSession = await readMessagesFromSessionDir(resolve(subagentDir, "session"))
                const init =
                    subStartup && typeof subStartup === "object" && "init" in subStartup
                        ? (subStartup as { init?: { promptName?: string; task?: string; parentToolCallId?: string } }).init
                        : undefined
                threads.push({
                    id: `${solverId}:subagent:${entry.name}`,
                    solverId,
                    kind: "subagent",
                    label: entry.name,
                    parentToolCallId: init?.parentToolCallId?.trim() || undefined,
                    promptName: init?.promptName,
                    task: init?.task,
                    sessionId: subSession.sessionId,
                    createdAt: subSession.createdAt,
                    messages: subSession.messages,
                })
            }
        } catch {}

        const observerSessionDir = resolve(solverSessionDir(solverId), ".observer")
        if (await pathExists(observerSessionDir)) {
            const observerSession = await readMessagesFromSessionDir(observerSessionDir)
            threads.push(...splitObserverThreads(solverId, observerSession))
        }

        threads.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        return { solver, threads, startup }
    }

    /** Remove a stopped solver from tracking */
    remove(solverId: string) {
        const solver = this.solvers.get(solverId)
        if (solver && (solver.status === "stopped" || solver.status === "error")) {
            this.solvers.delete(solverId)
            this.clearSolverRuntimeState(solverId)
        }
    }

    async deleteSolver(solverId: string) {
        const solver = this.solvers.get(solverId)
        if (solver && (solver.status === "running" || solver.status === "starting" || solver.status === "stopping")) {
            throw new Error(`Solver ${solverId} is still running`)
        }

        this.solvers.delete(solverId)
        this.clearSolverRuntimeState(solverId)

        const sourceDir = solverDir(solverId)
        if (!(await pathExists(sourceDir))) return

        await mkdir(ARCHIVE_SOLVERS_DIR, { recursive: true })
        let archiveDir = resolve(ARCHIVE_SOLVERS_DIR, solverId)
        if (await pathExists(archiveDir)) {
            const stamp = new Date().toISOString().replace(/[:.]/g, "-")
            archiveDir = resolve(ARCHIVE_SOLVERS_DIR, `${solverId}-${stamp}`)
        }
        await rename(sourceDir, archiveDir)
    }

    /** Stop all running solvers */
    async stopAll() {
        const running = [...this.solvers.values()].filter((s) => s.status === "running" || s.status === "starting")
        await Promise.allSettled(running.map((s) => this.stopSolver(s.id)))
    }

    private buildSolverRpcCommand(baseCmd: string[], solverEnv?: Record<string, string>): string[] {
        if (!solverEnv) return baseCmd
        const args = [...baseCmd]
        for (const [key, value] of Object.entries(solverEnv)) {
            if (!key.trim()) continue
            if (typeof value !== "string") continue
            if (!value.trim()) continue
            args.push("--env", `${key}=${value}`)
        }
        return args
    }

    private buildEnv(): string[] {
        const env: string[] = []
        if (this.config.env) {
            for (const [k, v] of Object.entries(this.config.env)) {
                env.push(`${k}=${v}`)
            }
        }
        return env
    }

    private readStream(solverId: string, proc: Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
        const decoder = new TextDecoder()

        // Promise resolves when init response is received
        let resolveInit!: () => void
        let rejectInit!: (err: Error) => void
        const initReady = new Promise<void>((res, rej) => {
            resolveInit = res
            rejectInit = rej
        })

        // Read stdout for JSONL events
        ;(async () => {
            const reader = proc.stdout.getReader()
            let buffer = ""
            let initResolved = false
            try {
                while (true) {
                    const { done, value } = await reader.read()
                    if (done) break
                    buffer += decoder.decode(value)
                    const parts = buffer.split("\n")
                    buffer = parts.pop()!
                    for (const line of parts) {
                        if (!line.trim()) continue
                        try {
                            const parsed = JSON.parse(line)
                            if (isHostBridgeRequestEvent(parsed)) {
                                await this.handleHostBridgeRequest(solverId, parsed)
                                continue
                            }
                            if (parsed.type === "response") {
                                if (!initResolved && parsed.command === "init") {
                                    initResolved = true
                                    if (parsed.success) {
                                        resolveInit()
                                    } else {
                                        rejectInit(new Error(parsed.error ?? "init failed"))
                                    }
                                }
                                if (isRpcResponse(parsed)) this.resolveRpcResponse(solverId, parsed)
                                continue
                            }
                            const event = parsed as AgentSessionEvent
                            const finalError = getAgentEndError(event)
                            if (event.type === "agent_end") await this.recordAgentEnd(solverId, finalError)
                            this.emit(solverId, event)
                        } catch {
                            // ignore malformed stdout lines
                        }
                    }
                }
            } catch (error) {
                console.error(`[runtime:${solverId}] stdout reader failed`, formatError(error))
                const solver = this.solvers.get(solverId)
                if (solver && !solver.error) {
                    solver.error = error instanceof Error ? error.message : String(error)
                }
                await this.appendSolverStartupLog(solverId, `[stdout-reader-failed] ${formatError(error)}`)
                if (!initResolved) {
                    rejectInit(error instanceof Error ? error : new Error(String(error)))
                }
            } finally {
                if (!initResolved) {
                    rejectInit(new Error("solver process exited before init response"))
                }
                const solver = this.solvers.get(solverId)
                if (solver && (solver.status === "running" || solver.status === "starting" || solver.status === "stopping")) {
                    solver.status = solver.error ? "error" : "stopped"
                }
                this.clearSolverRuntimeState(solverId)
            }
        })().catch((error) => {
            console.error(`[runtime:${solverId}] stdout loop crashed`, formatError(error))
        })

        // Read stderr (log for debugging)
        ;(async () => {
            try {
                const reader = proc.stderr.getReader()
                while (true) {
                    const { done, value } = await reader.read()
                    if (done) break
                    const text = decoder.decode(value).trim()
                    if (!text) continue
                    console.error(`[solver:${solverId}:stderr]`, text)
                    await this.appendSolverStartupLog(solverId, `[stderr] ${text}`)
                }
            } catch (error) {
                console.error(`[runtime:${solverId}] stderr reader failed`, formatError(error))
                await this.appendSolverStartupLog(solverId, `[stderr-reader-failed] ${formatError(error)}`)
            }
        })().catch((error) => {
            console.error(`[runtime:${solverId}] stderr loop crashed`, formatError(error))
        })

        return initReady
    }
}
