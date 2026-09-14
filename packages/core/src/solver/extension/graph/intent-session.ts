import type { IntentSessionTag } from "../../../graph/types"

interface PendingIntentSession {
    tag: IntentSessionTag
    context: string
}

let activeSession: IntentSessionTag | undefined
let pendingSession: PendingIntentSession | undefined

function sameTag(left: IntentSessionTag, right: IntentSessionTag): boolean {
    return left.challengeId === right.challengeId &&
        left.intentId === right.intentId &&
        left.generation === right.generation &&
        left.sessionEpoch === right.sessionEpoch
}

export function initializeIntentSession(tag?: IntentSessionTag): void {
    activeSession = tag ? { ...tag } : undefined
    pendingSession = undefined
}

export function prepareIntentSession(tag: IntentSessionTag, context: string): void {
    if (!context.trim()) throw new Error("Intent context is required")
    pendingSession = { tag: { ...tag }, context }
}

export function activateIntentSession(tag: IntentSessionTag): string {
    if (!pendingSession || !sameTag(pendingSession.tag, tag)) throw new Error("Prepared Intent session is stale")
    const context = pendingSession.context
    activeSession = { ...tag }
    pendingSession = undefined
    return context
}

export function clearIntentSession(sessionEpoch?: number): void {
    if (sessionEpoch !== undefined && activeSession?.sessionEpoch !== sessionEpoch && pendingSession?.tag.sessionEpoch !== sessionEpoch) return
    activeSession = undefined
    pendingSession = undefined
}

export function captureIntentSession(): IntentSessionTag | undefined {
    return activeSession ? { ...activeSession } : undefined
}
