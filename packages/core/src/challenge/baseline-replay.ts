import { createHash } from "node:crypto"
import type { IdeaRecord, MemoryEntry } from "./memory"
import type { UsageTotals } from "./stats"

export type ReplaySolverOutcome = "completed" | "interrupted"

export interface ReplayJsonlEntry {
    type?: string
    id?: string
    timestamp?: string
    message?: {
        role?: string
        content?: unknown
        timestamp?: number
    }
}

export interface ReplaySolver {
    solverId: string
    startedAt: string
    endedAt?: string
    outcome: ReplaySolverOutcome
    usage?: UsageTotals
    jsonl: ReplayJsonlEntry[]
}

export interface ReplaySubmission {
    id: string
    solverId?: string
    submittedAt: string
    correct: boolean
    flagFingerprint?: string
}

export interface BaselineReplayFixture {
    version: 1
    fixtureId: string
    challengeId: string
    capturedAt: string
    solvers: ReplaySolver[]
    memory: MemoryEntry[]
    ideas: IdeaRecord[]
    submissions: ReplaySubmission[]
}

export interface BaselineReplayMetrics {
    fixtureId: string
    solverCount: number
    interruptedSolverCount: number
    toolCallCount: number
    duplicateToolCallCount: number
    duplicateToolCallRate: number
    solverRoutePairCount: number
    solverRouteOverlapRate: number
    timeToFirstFlagMs: number | null
    uniqueCorrectFlagCount: number
    confirmedFindingCount: number
    totalTokens: number | null
    tokenCoverage: "complete" | "partial" | "missing"
    flagsPerMillionTokens: number | null
    confirmedFindingsPerMillionTokens: number | null
}

interface ToolCallPart {
    type?: string
    name?: string
    arguments?: unknown
}

const MEMORY_KINDS = new Set(["fact", "evidence", "failure", "note", "hint"])
const IDEA_STATUSES = new Set(["pending", "testing", "verified", "failed", "skipped"])
const FLAG_FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/
const SENSITIVE_FIXTURE_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
    { label: "API key", pattern: /\bapi[_-]?key\b/i },
    { label: "authorization header", pattern: /\bauthorization\b/i },
    { label: "bearer token", pattern: /\bbearer\s+[a-z0-9._~+/-]+=*/i },
    { label: "cookie", pattern: /\bset-cookie\b|\bcookie\s*[:=]/i },
    { label: "password", pattern: /\b(pass(word|wd)?|secret)\s*[:=]/i },
    { label: "plaintext flag", pattern: /\bflag\s*\{/i },
    { label: "Windows user path", pattern: /[a-z]:\\users\\/i },
    { label: "Unix user path", pattern: /\/(?:home|users)\/[^/\s]+/i },
]

function parseTimestamp(value: string): number {
    const timestamp = Date.parse(value)
    if (!Number.isFinite(timestamp)) throw new Error(`invalid timestamp: ${value}`)
    return timestamp
}

function stableValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stableValue)
    if (!value || typeof value !== "object") return value

    const record = value as Record<string, unknown>
    return Object.keys(record)
        .sort()
        .reduce<Record<string, unknown>>((result, key) => {
            result[key] = stableValue(record[key])
            return result
        }, {})
}

function toolCallSignature(toolCall: ToolCallPart): string {
    const name = typeof toolCall.name === "string" && toolCall.name.trim() ? toolCall.name.trim() : "unknown"
    return `${name}:${JSON.stringify(stableValue(toolCall.arguments ?? null))}`
}

function extractToolCallSignatures(solver: ReplaySolver): string[] {
    const signatures: string[] = []
    for (const entry of solver.jsonl) {
        const content = entry.message?.content
        if (!Array.isArray(content)) continue
        for (const part of content) {
            if (!part || typeof part !== "object") continue
            const toolCall = part as ToolCallPart
            if (toolCall.type !== "toolCall") continue
            signatures.push(toolCallSignature(toolCall))
        }
    }
    return signatures
}

function findingFingerprint(entry: MemoryEntry): string {
    const normalizedContent = entry.content.trim().replace(/\s+/g, " ").toLowerCase()
    return createHash("sha256").update(`${entry.kind}\n${normalizedContent}`).digest("hex")
}

function jaccard(left: Set<string>, right: Set<string>): number {
    if (left.size === 0 && right.size === 0) return 0
    let intersection = 0
    for (const value of left) {
        if (right.has(value)) intersection += 1
    }
    const union = left.size + right.size - intersection
    return union > 0 ? intersection / union : 0
}

function computeRouteOverlap(routeSets: Set<string>[]): { pairCount: number; rate: number } {
    let pairCount = 0
    let overlapTotal = 0
    for (let left = 0; left < routeSets.length; left += 1) {
        for (let right = left + 1; right < routeSets.length; right += 1) {
            pairCount += 1
            overlapTotal += jaccard(routeSets[left], routeSets[right])
        }
    }
    return {
        pairCount,
        rate: pairCount > 0 ? overlapTotal / pairCount : 0,
    }
}

function tokenMetrics(solvers: ReplaySolver[]): {
    totalTokens: number | null
    tokenCoverage: BaselineReplayMetrics["tokenCoverage"]
} {
    const withUsage = solvers.filter((solver) => solver.usage !== undefined)
    if (withUsage.length === 0) return { totalTokens: null, tokenCoverage: "missing" }
    if (withUsage.length !== solvers.length) return { totalTokens: null, tokenCoverage: "partial" }
    return {
        totalTokens: withUsage.reduce((total, solver) => total + Math.max(solver.usage?.total ?? 0, 0), 0),
        tokenCoverage: "complete",
    }
}

function perMillion(count: number, totalTokens: number | null): number | null {
    if (totalTokens === null || totalTokens <= 0) return null
    return (count * 1_000_000) / totalTokens
}

function correctFlagFingerprints(submissions: ReplaySubmission[]): Set<string> {
    const fingerprints = new Set<string>()
    for (const submission of submissions) {
        if (!submission.correct) continue
        const fingerprint = submission.flagFingerprint?.trim()
        if (!fingerprint || !FLAG_FINGERPRINT_PATTERN.test(fingerprint)) {
            throw new Error(`correct submission ${submission.id} requires sha256 flagFingerprint`)
        }
        fingerprints.add(fingerprint)
    }
    return fingerprints
}

function requireRecord(value: unknown, fieldName: string): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${fieldName} must be an object`)
    return value as Record<string, unknown>
}

function requireString(value: unknown, fieldName: string): string {
    if (typeof value !== "string" || !value.trim()) throw new Error(`${fieldName} is required`)
    return value
}

function requireStringArray(value: unknown, fieldName: string): string[] {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(`${fieldName} must be a string array`)
    return value
}

function validateUsage(value: unknown, fieldName: string): UsageTotals {
    const usage = requireRecord(value, fieldName)
    const fields: Array<keyof UsageTotals> = ["input", "output", "cache_read", "cache_write", "reasoning", "total"]
    for (const field of fields) {
        const amount = usage[field]
        if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
            throw new Error(`${fieldName}.${field} must be a finite non-negative number`)
        }
    }
    return usage as unknown as UsageTotals
}

export function parseBaselineReplayFixture(value: unknown): BaselineReplayFixture {
    const fixture = requireRecord(value, "replay fixture") as Partial<BaselineReplayFixture>
    if (fixture.version !== 1) throw new Error("unsupported replay fixture version")
    const fixtureId = requireString(fixture.fixtureId, "fixtureId")
    const challengeId = requireString(fixture.challengeId, "challengeId")
    const capturedAt = requireString(fixture.capturedAt, "capturedAt")
    parseTimestamp(capturedAt)
    if (!Array.isArray(fixture.solvers)) throw new Error("solvers must be an array")
    if (!Array.isArray(fixture.memory)) throw new Error("memory must be an array")
    if (!Array.isArray(fixture.ideas)) throw new Error("ideas must be an array")
    if (!Array.isArray(fixture.submissions)) throw new Error("submissions must be an array")

    const solverIds = new Set<string>()
    for (const [index, solverValue] of fixture.solvers.entries()) {
        const solver = requireRecord(solverValue, `solvers[${index}]`)
        const solverId = requireString(solver.solverId, `solvers[${index}].solverId`)
        if (solverIds.has(solverId)) throw new Error(`duplicate solverId: ${solverId}`)
        solverIds.add(solverId)
        parseTimestamp(requireString(solver.startedAt, `solvers[${index}].startedAt`))
        if (solver.endedAt !== undefined) parseTimestamp(requireString(solver.endedAt, `solvers[${index}].endedAt`))
        if (solver.outcome !== "completed" && solver.outcome !== "interrupted") throw new Error(`invalid solver outcome: ${solver.outcome}`)
        if (solver.usage !== undefined) validateUsage(solver.usage, `solvers[${index}].usage`)
        if (!Array.isArray(solver.jsonl)) throw new Error(`solvers[${index}].jsonl must be an array`)
        for (const [entryIndex, entry] of solver.jsonl.entries()) {
            requireRecord(entry, `solvers[${index}].jsonl[${entryIndex}]`)
        }
    }

    for (const [index, memoryValue] of fixture.memory.entries()) {
        const memory = requireRecord(memoryValue, `memory[${index}]`)
        requireString(memory.id, `memory[${index}].id`)
        if (requireString(memory.challengeId, `memory[${index}].challengeId`) !== challengeId) {
            throw new Error(`memory[${index}].challengeId must match fixture challengeId`)
        }
        if (typeof memory.kind !== "string" || !MEMORY_KINDS.has(memory.kind)) throw new Error(`memory[${index}].kind is invalid`)
        requireString(memory.content, `memory[${index}].content`)
        requireStringArray(memory.refs, `memory[${index}].refs`)
        requireString(memory.source, `memory[${index}].source`)
        parseTimestamp(requireString(memory.created_at, `memory[${index}].created_at`))
        parseTimestamp(requireString(memory.updated_at, `memory[${index}].updated_at`))
    }

    for (const [index, ideaValue] of fixture.ideas.entries()) {
        const idea = requireRecord(ideaValue, `ideas[${index}]`)
        requireString(idea.id, `ideas[${index}].id`)
        requireString(idea.content, `ideas[${index}].content`)
        requireString(idea.normalized, `ideas[${index}].normalized`)
        if (typeof idea.status !== "string" || !IDEA_STATUSES.has(idea.status)) throw new Error(`ideas[${index}].status is invalid`)
        if (typeof idea.result !== "string") throw new Error(`ideas[${index}].result must be a string`)
        parseTimestamp(requireString(idea.created_at, `ideas[${index}].created_at`))
        parseTimestamp(requireString(idea.updated_at, `ideas[${index}].updated_at`))
    }

    for (const [index, submissionValue] of fixture.submissions.entries()) {
        const submission = requireRecord(submissionValue, `submissions[${index}]`)
        requireString(submission.id, `submissions[${index}].id`)
        if (submission.solverId !== undefined) {
            const solverId = requireString(submission.solverId, `submissions[${index}].solverId`)
            if (!solverIds.has(solverId)) throw new Error(`submissions[${index}].solverId references unknown solver`)
        }
        parseTimestamp(requireString(submission.submittedAt, `submissions[${index}].submittedAt`))
        if (typeof submission.correct !== "boolean") throw new Error(`submissions[${index}].correct must be a boolean`)
        if (submission.flagFingerprint !== undefined) {
            const fingerprint = requireString(submission.flagFingerprint, `submissions[${index}].flagFingerprint`)
            if (!FLAG_FINGERPRINT_PATTERN.test(fingerprint)) {
                throw new Error(`submissions[${index}].flagFingerprint must match sha256:<64 hex>`)
            }
        }
    }

    const parsed = {
        ...fixture,
        fixtureId,
        challengeId,
        capturedAt,
    } as BaselineReplayFixture
    correctFlagFingerprints(parsed.submissions)
    return parsed
}

export function assertBaselineReplayFixtureSanitized(fixture: BaselineReplayFixture): void {
    const serialized = JSON.stringify(fixture)
    for (const check of SENSITIVE_FIXTURE_PATTERNS) {
        if (check.pattern.test(serialized)) {
            throw new Error(`replay fixture contains sensitive ${check.label}`)
        }
    }
}

export function computeBaselineReplayMetrics(fixture: BaselineReplayFixture): BaselineReplayMetrics {
    const toolCallsBySolver = fixture.solvers.map(extractToolCallSignatures)
    const routeSets = toolCallsBySolver.map((signatures) => new Set(signatures))
    const toolCallCount = toolCallsBySolver.reduce((total, signatures) => total + signatures.length, 0)
    const uniqueToolCallCount = routeSets.reduce((total, routes) => total + routes.size, 0)
    const duplicateToolCallCount = toolCallCount - uniqueToolCallCount
    const routeOverlap = computeRouteOverlap(routeSets)
    const correctFlags = correctFlagFingerprints(fixture.submissions)
    const confirmedFindingCount = new Set(
        fixture.memory.filter((entry) => entry.kind === "fact" || entry.kind === "evidence").map(findingFingerprint),
    ).size
    const startedAt = fixture.solvers.map((solver) => parseTimestamp(solver.startedAt)).sort((left, right) => left - right)[0]
    const firstFlagAt = fixture.submissions
        .filter((submission) => submission.correct)
        .map((submission) => parseTimestamp(submission.submittedAt))
        .sort((left, right) => left - right)[0]
    const timeToFirstFlagMs =
        startedAt !== undefined && firstFlagAt !== undefined && firstFlagAt >= startedAt ? firstFlagAt - startedAt : null
    const tokens = tokenMetrics(fixture.solvers)

    return {
        fixtureId: fixture.fixtureId,
        solverCount: fixture.solvers.length,
        interruptedSolverCount: fixture.solvers.filter((solver) => solver.outcome === "interrupted").length,
        toolCallCount,
        duplicateToolCallCount,
        duplicateToolCallRate: toolCallCount > 0 ? duplicateToolCallCount / toolCallCount : 0,
        solverRoutePairCount: routeOverlap.pairCount,
        solverRouteOverlapRate: routeOverlap.rate,
        timeToFirstFlagMs,
        uniqueCorrectFlagCount: correctFlags.size,
        confirmedFindingCount,
        totalTokens: tokens.totalTokens,
        tokenCoverage: tokens.tokenCoverage,
        flagsPerMillionTokens: perMillion(correctFlags.size, tokens.totalTokens),
        confirmedFindingsPerMillionTokens: perMillion(confirmedFindingCount, tokens.totalTokens),
    }
}
