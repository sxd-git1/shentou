import { requestHostBridge } from "../../../challenge/host-bridge-client"

export interface ObserverGraphCandidate {
    type: "fact" | "intent"
    payload: Record<string, unknown>
    toolCallId?: string
}

export interface ObserverGraphPublisherOptions {
    batchSize?: number
    minIntervalMs?: number
    now?: () => number
    publish?: typeof requestHostBridge
    onError?: (error: unknown) => void
}

export interface ObserverGraphPublishResult {
    published: number
    dropped: number
    rateLimited: boolean
}

export function createObserverGraphPublisher(options: ObserverGraphPublisherOptions = {}) {
    const batchSize = options.batchSize ?? 8
    const minIntervalMs = options.minIntervalMs ?? 1_000
    const now = options.now ?? Date.now
    const publish = options.publish ?? requestHostBridge
    let lastPublishedAt = -Infinity

    return async (candidates: ObserverGraphCandidate[]): Promise<ObserverGraphPublishResult> => {
        if (now() - lastPublishedAt < minIntervalMs) {
            return { published: 0, dropped: candidates.length, rateLimited: true }
        }
        const batch = candidates.slice(0, batchSize)
        let published = 0
        let failed = 0
        for (const candidate of batch) {
            try {
                await publish(
                    candidate.type === "fact" ? "fact_propose" : "intent_propose",
                    candidate.payload,
                    candidate.toolCallId,
                )
                published += 1
            } catch (error) {
                failed += 1
                options.onError?.(error)
            }
        }
        if (batch.length > 0) lastPublishedAt = now()
        return {
            published,
            dropped: candidates.length - batch.length + failed,
            rateLimited: false,
        }
    }
}
