import { randomUUID } from "node:crypto"
import { buildReasonPrompt, REASON_MODEL_MAX_OUTPUT_BYTES } from "./reason-prompt"
import { parseReasonProposal } from "./reason-proposal"
import type { GraphActor, ReasonModel, ReasonProposal } from "./types"
import { GraphService } from "./service"

export interface GraphReasonerOptions {
    service: GraphService
    model: ReasonModel
    ownerId?: string
    leaseDurationMs?: number
    timeoutMs?: number
    clock?: { now(): Date }
    runIdFactory?: () => string
    reasonApplyEnabled?: boolean
}

export type ReasonRunResult =
    | { status: "idle" | "busy" }
    | { status: "proposed" | "rejected"; proposal: ReasonProposal }
    | { status: "failed"; error: string }

export class GraphReasoner {
    private readonly activeChallenges = new Set<string>()
    private readonly controllers = new Set<AbortController>()
    private readonly ownerId: string
    private readonly leaseDurationMs: number
    private readonly timeoutMs: number
    private readonly clock: { now(): Date }
    private readonly runIdFactory: () => string
    private readonly reasonApplyEnabled: boolean

    constructor(private readonly options: GraphReasonerOptions) {
        this.ownerId = options.ownerId ?? "graph-reason-worker"
        this.leaseDurationMs = options.leaseDurationMs ?? 120_000
        this.timeoutMs = options.timeoutMs ?? 60_000
        this.clock = options.clock ?? { now: () => new Date() }
        this.runIdFactory = options.runIdFactory ?? randomUUID
        this.reasonApplyEnabled = options.reasonApplyEnabled === true
    }

    async runOnce(challengeId: string, externalSignal?: AbortSignal): Promise<ReasonRunResult> {
        if (this.activeChallenges.has(challengeId)) return { status: "busy" }
        this.activeChallenges.add(challengeId)
        const runId = this.runIdFactory()
        const actor: GraphActor = { id: this.ownerId, role: "host", challengeId }
        let lease: ReturnType<GraphService["acquireReasonLease"]> | undefined
        let triggerIds: string[] = []
        const controller = new AbortController()
        this.controllers.add(controller)
        const abort = () => controller.abort()
        externalSignal?.addEventListener("abort", abort, { once: true })
        let timedOut = false
        const timeout = setTimeout(() => {
            timedOut = true
            abort()
        }, this.timeoutMs)
        try {
            const createdAt = this.now()
            lease = this.options.service.acquireReasonLease({
                actor,
                idempotencyKey: `reason-run:${runId}:lease`,
                createdAt,
                ownerId: this.ownerId,
                leaseDurationMs: this.leaseDurationMs,
            })
            const triggers = this.options.service.claimReasonTriggers({
                actor,
                idempotencyKey: `reason-run:${runId}:claim`,
                createdAt,
                ownerId: lease.ownerId,
                generation: lease.generation,
                token: lease.token,
            })
            triggerIds = triggers.map((trigger) => trigger.id)
            if (triggerIds.length === 0) return { status: "idle" }
            const context = this.options.service.getReasonContext({
                actor,
                ownerId: lease.ownerId,
                generation: lease.generation,
                token: lease.token,
                triggerIds,
            })
            const prompt = buildReasonPrompt(context)
            const output = await this.options.model.generate(
                { prompt: prompt.text, promptVersion: prompt.version, maxOutputTokens: prompt.maxOutputTokens },
                controller.signal,
            )
            if (controller.signal.aborted) throw new DOMException("Reason run aborted", "AbortError")
            if (!output.text.trim()) throw new Error("Reason model returned empty output")
            if (Buffer.byteLength(output.text, "utf8") > REASON_MODEL_MAX_OUTPUT_BYTES) {
                throw new Error("Reason model output exceeds byte limit")
            }
            const parsed = parseReasonProposal(output.text)
            const validationErrors = this.options.service.validateReasonProposalDraft(challengeId, parsed)
            const proposalInput = {
                actor,
                idempotencyKey: `reason-run:${runId}:proposal`,
                createdAt: this.now(),
                ownerId: lease.ownerId,
                generation: lease.generation,
                token: lease.token,
                sourceTriggerIds: triggerIds,
                baseEventSequence: context.context.baseEventSequence,
                contextFingerprint: context.fingerprint,
                model: output.model,
                provider: output.provider,
                promptVersion: prompt.version,
                ...parsed,
            }
            const proposal =
                validationErrors.length === 0
                    ? this.options.service.createReasonProposal(proposalInput)
                    : this.options.service.rejectReasonProposal({ ...proposalInput, validationErrors })
            if (this.reasonApplyEnabled && proposal.status === "proposed") {
                this.options.service.applyReasonProposal({
                    actor,
                    idempotencyKey: `reason-run:${runId}:apply`,
                    createdAt: this.now(),
                    proposalId: proposal.id,
                })
            }
            return { status: proposal.status === "rejected" ? "rejected" : "proposed", proposal }
        } catch (error) {
            if ((!controller.signal.aborted || timedOut) && lease && triggerIds.length > 0) {
                try {
                    this.options.service.failReasonTriggers({
                        actor,
                        idempotencyKey: `reason-run:${runId}:fail`,
                        createdAt: this.now(),
                        ownerId: lease.ownerId,
                        generation: lease.generation,
                        token: lease.token,
                        triggerIds,
                        error: this.safeError(error),
                    })
                } catch {
                    // A stale Lease or completed Challenge must not accept a late write.
                }
            }
            return { status: "failed", error: this.safeError(error) }
        } finally {
            clearTimeout(timeout)
            externalSignal?.removeEventListener("abort", abort)
            this.controllers.delete(controller)
            if (lease) {
                try {
                    this.options.service.releaseReasonLease({
                        actor,
                        idempotencyKey: `reason-run:${runId}:release`,
                        createdAt: this.now(),
                        ownerId: lease.ownerId,
                        generation: lease.generation,
                        token: lease.token,
                    })
                } catch {
                    // Release is best-effort after expiry, completion, or revocation.
                }
            }
            this.activeChallenges.delete(challengeId)
        }
    }

    abortAll(): void {
        for (const controller of this.controllers) controller.abort()
    }

    private now(): string {
        const now = this.clock.now()
        if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("Reasoner Clock returned invalid time")
        return now.toISOString()
    }

    private safeError(error: unknown): string {
        const message = error instanceof Error ? error.message : String(error)
        return message
            .replace(/(?:token|cookie|api[-_ ]?key|authorization)\s*[:=]\s*\S+/gi, "credential:[redacted]")
            .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]")
            .slice(0, 240)
    }
}
