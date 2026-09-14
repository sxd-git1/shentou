import { createHash } from "node:crypto"
import type { IdeaRecord, IdeaStatus, MemoryEntry, MemoryKind } from "../challenge/memory"
import { createShadowGraphEvent } from "./events"
import { openShadowGraphStore } from "./store"
import type {
    GraphFact,
    GraphHint,
    GraphIntent,
    IntentOutcome,
    IntentStatus,
    ShadowCountByIdeaStatus,
    ShadowCountByKind,
    ShadowMigrationBatch,
    ShadowMigrationIssue,
    ShadowMigrationReport,
    ShadowMigrationWriteResult,
} from "./types"

export interface ShadowMigrationInput {
    challengeId: string
    capturedAt: string
    memory: MemoryEntry[]
    ideas: IdeaRecord[]
}

export interface RunShadowMigrationOptions extends ShadowMigrationInput {
    shadowEnabled?: boolean
    databasePath?: string
}

export interface RunShadowMigrationResult {
    enabled: boolean
    report?: ShadowMigrationReport
    writeResult?: ShadowMigrationWriteResult
}

interface MappedIntentState {
    status: IntentStatus
    outcome?: IntentOutcome
}

function normalizeText(value: string): string {
    return value.trim().replace(/\s+/g, " ").toLowerCase()
}

function fingerprint(parts: string[]): string {
    return createHash("sha256").update(parts.join("\n")).digest("hex")
}

function entityId(prefix: string, value: string): string {
    return `${prefix}_${value.slice(0, 24)}`
}

function earliestTimestamp(values: string[]): string {
    return [...values].sort((left, right) => Date.parse(left) - Date.parse(right) || left.localeCompare(right))[0]
}

function latestTimestamp(values: string[]): string {
    return [...values].sort((left, right) => Date.parse(right) - Date.parse(left) || right.localeCompare(left))[0]
}

function emptyMemoryCounts(): ShadowCountByKind {
    return { fact: 0, evidence: 0, failure: 0, note: 0, hint: 0 }
}

function emptyIdeaCounts(): ShadowCountByIdeaStatus {
    return { pending: 0, testing: 0, verified: 0, failed: 0, skipped: 0 }
}

function mapIdeaState(status: IdeaStatus): MappedIntentState {
    if (status === "pending" || status === "testing") return { status: "open" }
    if (status === "verified") return { status: "concluded", outcome: "success" }
    if (status === "failed") return { status: "concluded", outcome: "failure" }
    return { status: "superseded" }
}

function memoryFactKind(kind: MemoryKind): GraphFact["kind"] | undefined {
    if (kind === "fact") return "fact"
    if (kind === "evidence") return "evidence"
    if (kind === "failure") return "failure_boundary"
    return
}

function groupByFingerprint<T>(items: T[], getFingerprint: (item: T) => string): Map<string, T[]> {
    const groups = new Map<string, T[]>()
    for (const item of items) {
        const key = getFingerprint(item)
        const existing = groups.get(key) ?? []
        existing.push(item)
        groups.set(key, existing)
    }
    return groups
}

function buildFacts(challengeId: string, memory: MemoryEntry[]): GraphFact[] {
    const candidates = memory.filter((entry) => memoryFactKind(entry.kind) !== undefined)
    const groups = groupByFingerprint(candidates, (entry) => {
        const kind = memoryFactKind(entry.kind)
        return fingerprint([challengeId, kind ?? "", normalizeText(entry.content)])
    })

    return [...groups.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([factFingerprint, entries]) => {
            const sorted = [...entries].sort((left, right) => left.id.localeCompare(right.id))
            const first = sorted[0]
            const kind = memoryFactKind(first.kind)
            if (!kind) throw new Error(`unsupported fact memory kind: ${first.kind}`)
            return {
                id: entityId("fact", factFingerprint),
                challengeId,
                kind,
                statement: first.content.trim(),
                evidenceRefs: [...new Set(sorted.flatMap((entry) => entry.refs).map((item) => item.trim()).filter(Boolean))].sort(),
                sourceSolverId: first.source,
                sourceMemoryIds: sorted.map((entry) => entry.id),
                fingerprint: factFingerprint,
                status: "active",
                observedAt: latestTimestamp(sorted.map((entry) => entry.updated_at)),
                createdAt: earliestTimestamp(sorted.map((entry) => entry.created_at)),
            }
        })
}

function buildHints(challengeId: string, memory: MemoryEntry[]): GraphHint[] {
    const groups = groupByFingerprint(
        memory.filter((entry) => entry.kind === "hint"),
        (entry) => fingerprint([challengeId, "hint", normalizeText(entry.content)]),
    )
    return [...groups.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([hintFingerprint, entries]) => {
            const sorted = [...entries].sort((left, right) => left.id.localeCompare(right.id))
            const first = sorted[0]
            return {
                id: entityId("hint", hintFingerprint),
                challengeId,
                content: first.content.trim(),
                creator: first.source,
                sourceMemoryIds: sorted.map((entry) => entry.id),
                fingerprint: hintFingerprint,
                createdAt: earliestTimestamp(sorted.map((entry) => entry.created_at)),
            }
        })
}

function buildIntents(challengeId: string, ideas: IdeaRecord[]): GraphIntent[] {
    const groups = groupByFingerprint(ideas, (idea) => fingerprint([challengeId, "legacy-idea", normalizeText(idea.content)]))
    return [...groups.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([intentFingerprint, entries]) => {
            const sorted = [...entries].sort(
                (left, right) =>
                    Date.parse(right.updated_at) - Date.parse(left.updated_at) ||
                    right.updated_at.localeCompare(left.updated_at) ||
                    left.id.localeCompare(right.id),
            )
            const first = sorted[0]
            const mapped = mapIdeaState(first.status)
            return {
                id: entityId("intent", intentFingerprint),
                challengeId,
                fromFactIds: [],
                sourceHintIds: [],
                objective: first.content.trim(),
                scope: "legacy-idea",
                capabilityTags: [],
                priority: 0,
                status: mapped.status,
                outcome: mapped.outcome,
                resultFactIds: [],
                attemptCount: 0,
                version: 1,
                createdBy: "shadow-migration",
                sourceIdeaIds: sorted.map((idea) => idea.id).sort(),
                fingerprint: intentFingerprint,
                createdAt: earliestTimestamp(sorted.map((idea) => idea.created_at)),
                updatedAt: latestTimestamp(sorted.map((idea) => idea.updated_at)),
            }
        })
}

function countReferences(memory: MemoryEntry[]): { missingMemoryReferenceCount: number; unverifiableReferenceCount: number } {
    const sourceIds = new Set(memory.map((entry) => entry.id))
    let missingMemoryReferenceCount = 0
    let unverifiableReferenceCount = 0
    for (const ref of memory.flatMap((entry) => entry.refs)) {
        if (ref.startsWith("memory:")) {
            if (!sourceIds.has(ref.slice("memory:".length))) missingMemoryReferenceCount += 1
        } else {
            unverifiableReferenceCount += 1
        }
    }
    return { missingMemoryReferenceCount, unverifiableReferenceCount }
}

function createReport(input: ShadowMigrationInput, facts: GraphFact[], hints: GraphHint[], intents: GraphIntent[]): ShadowMigrationReport {
    const memoryByKind = emptyMemoryCounts()
    const ideasByStatus = emptyIdeaCounts()
    for (const entry of input.memory) memoryByKind[entry.kind] += 1
    for (const idea of input.ideas) ideasByStatus[idea.status] += 1

    const mappedMemoryCount = input.memory.filter((entry) => entry.kind !== "note").length
    const duplicateMergedCount = mappedMemoryCount + input.ideas.length - facts.length - hints.length - intents.length
    const issues: ShadowMigrationIssue[] = input.ideas
        .filter((idea) => idea.status === "testing")
        .sort((left, right) => left.id.localeCompare(right.id))
        .map((idea) => ({
            sourceType: "idea",
            sourceId: idea.id,
            message: "testing idea has no owner field and was mapped to open",
        }))

    const referenceCounts = countReferences(input.memory)
    return {
        challengeId: input.challengeId,
        memoryTotal: input.memory.length,
        memoryByKind,
        ideaTotal: input.ideas.length,
        ideasByStatus,
        factCount: facts.length,
        hintCount: hints.length,
        intentCount: intents.length,
        ignoredNoteCount: memoryByKind.note,
        duplicateMergedCount,
        statusMappingDifferenceCount: issues.length,
        ...referenceCounts,
        issues,
    }
}

export function buildShadowMigration(input: ShadowMigrationInput): { batch: ShadowMigrationBatch; report: ShadowMigrationReport } {
    if (!input.capturedAt.trim() || !Number.isFinite(Date.parse(input.capturedAt))) {
        throw new Error("capturedAt must be a valid timestamp")
    }
    const mismatchedMemory = input.memory.find((entry) => entry.challengeId !== input.challengeId)
    if (mismatchedMemory) {
        throw new Error(`memory ${mismatchedMemory.id} belongs to a different challenge`)
    }
    const memory = [...input.memory].sort((left, right) => left.id.localeCompare(right.id))
    const ideas = [...input.ideas].sort((left, right) => left.id.localeCompare(right.id))
    const normalizedInput = { ...input, memory, ideas }
    const facts = buildFacts(input.challengeId, memory)
    const hints = buildHints(input.challengeId, memory)
    const intents = buildIntents(input.challengeId, ideas)
    const snapshotFingerprint = fingerprint([
        input.challengeId,
        JSON.stringify({ facts, hints, intents }),
    ])
    const events = [
        ...facts.map((fact) =>
            createShadowGraphEvent({
                challengeId: input.challengeId,
                snapshotFingerprint,
                type: "shadow_fact_imported",
                entityId: fact.id,
                sourceIds: fact.sourceMemoryIds,
                createdAt: input.capturedAt,
            }),
        ),
        ...hints.map((hint) =>
            createShadowGraphEvent({
                challengeId: input.challengeId,
                snapshotFingerprint,
                type: "shadow_hint_imported",
                entityId: hint.id,
                sourceIds: hint.sourceMemoryIds,
                createdAt: input.capturedAt,
            }),
        ),
        ...intents.map((intent) =>
            createShadowGraphEvent({
                challengeId: input.challengeId,
                snapshotFingerprint,
                type: "shadow_intent_imported",
                entityId: intent.id,
                sourceIds: intent.sourceIdeaIds,
                payload: {
                    status: intent.status,
                    outcome: intent.outcome ?? null,
                    version: intent.version,
                    sourceIdeaIds: intent.sourceIdeaIds,
                },
                createdAt: input.capturedAt,
            }),
        ),
    ].sort((left, right) => left.idempotencyKey.localeCompare(right.idempotencyKey))

    return {
        batch: {
            challengeId: input.challengeId,
            capturedAt: input.capturedAt,
            snapshotFingerprint,
            facts,
            hints,
            intents,
            events,
        },
        report: createReport(normalizedInput, facts, hints, intents),
    }
}

export function runShadowMigration(options: RunShadowMigrationOptions): RunShadowMigrationResult {
    const store = openShadowGraphStore({
        shadowEnabled: options.shadowEnabled,
        databasePath: options.databasePath,
    })
    if (!store) return { enabled: false }

    try {
        const { batch, report } = buildShadowMigration(options)
        return {
            enabled: true,
            report,
            writeResult: store.applyShadowMigration(batch),
        }
    } finally {
        store.close()
    }
}
