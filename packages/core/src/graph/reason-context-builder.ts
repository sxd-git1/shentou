import { createHash } from "node:crypto"
import type { ChallengeGraphSnapshot, GraphIntent, ReasonContext, ReasonContextEnvelope, ReasonTrigger } from "./types"

export const REASON_CONTEXT_LIMITS = {
    activeFacts: 32,
    failureBoundaries: 16,
    hints: 16,
    activeIntents: 24,
    terminalIntents: 16,
    characters: 24_000,
} as const

function stableValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stableValue)
    if (!value || typeof value !== "object") return value
    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, item]) => [key, stableValue(item)]),
    )
}

function fingerprint(value: unknown): string {
    return createHash("sha256").update(JSON.stringify(stableValue(value))).digest("hex")
}

function byId<T extends { id: string }>(left: T, right: T): number {
    return left.id.localeCompare(right.id)
}

function terminalOrder(left: GraphIntent, right: GraphIntent): number {
    return right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id)
}

function serializedSize(context: ReasonContext): number {
    return JSON.stringify(stableValue(context)).length
}

export function buildReasonContext(
    snapshot: ChallengeGraphSnapshot,
    triggers: ReasonTrigger[],
    baseEventSequence: number,
): ReasonContextEnvelope {
    const allActiveFacts = snapshot.facts.filter((fact) => fact.status === "active").sort(byId)
    const allFailureBoundaries = allActiveFacts.filter((fact) => fact.kind === "failure_boundary")
    const allHints = [...snapshot.hints].sort(byId)
    const allActiveIntents = snapshot.intents
        .filter((intent) => ["open", "claimed", "running", "blocked"].includes(intent.status))
        .sort(byId)
    const allTerminalIntents = snapshot.intents
        .filter((intent) => ["concluded", "superseded"].includes(intent.status))
        .sort(terminalOrder)

    const context: ReasonContext = {
        challengeId: snapshot.challengeId,
        goalState: snapshot.goalState,
        activeFacts: allActiveFacts.slice(0, REASON_CONTEXT_LIMITS.activeFacts),
        failureBoundaries: allFailureBoundaries.slice(0, REASON_CONTEXT_LIMITS.failureBoundaries),
        hints: allHints.slice(0, REASON_CONTEXT_LIMITS.hints),
        activeIntents: allActiveIntents.slice(0, REASON_CONTEXT_LIMITS.activeIntents),
        recentTerminalIntents: allTerminalIntents.slice(0, REASON_CONTEXT_LIMITS.terminalIntents).map((intent) => ({
            id: intent.id,
            objective: intent.objective,
            status: intent.status,
            outcome: intent.outcome,
            resultFactIds: [...intent.resultFactIds].sort(),
            updatedAt: intent.updatedAt,
        })),
        triggers: [...triggers].sort(
            (left, right) => left.sourceEventSequence - right.sourceEventSequence || left.id.localeCompare(right.id),
        ),
        baseEventSequence,
        truncated:
            allActiveFacts.length > REASON_CONTEXT_LIMITS.activeFacts ||
            allFailureBoundaries.length > REASON_CONTEXT_LIMITS.failureBoundaries ||
            allHints.length > REASON_CONTEXT_LIMITS.hints ||
            allActiveIntents.length > REASON_CONTEXT_LIMITS.activeIntents ||
            allTerminalIntents.length > REASON_CONTEXT_LIMITS.terminalIntents,
    }

    const removable: Array<keyof Pick<ReasonContext, "recentTerminalIntents" | "activeIntents" | "hints" | "activeFacts">> = [
        "recentTerminalIntents",
        "activeIntents",
        "hints",
        "activeFacts",
    ]
    while (serializedSize(context) > REASON_CONTEXT_LIMITS.characters) {
        const key = removable.find((candidate) => context[candidate].length > 0)
        if (!key) throw new Error("Reason Context mandatory data exceeds character budget")
        context[key].pop()
        context.truncated = true
    }

    return { context, fingerprint: fingerprint(context) }
}
