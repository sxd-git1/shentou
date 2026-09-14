import type { HostBridgeAction, HostBridgeRequestEvent } from "./host-bridge-types"
import { captureIntentSession } from "../solver/extension/graph/intent-session"

interface PendingRequest {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: Timer
}

const pendingRequests = new Map<string, PendingRequest>()

export class HostBridgeRequestError extends Error {
    constructor(
        readonly type: string,
        message: string,
    ) {
        super(message)
        this.name = "HostBridgeRequestError"
    }
}

function toErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message
    return String(error)
}

function serializeJsonLine(value: unknown): string {
    return `${JSON.stringify(value)}\n`
}

export async function requestHostBridge<T>(action: HostBridgeAction, params: unknown, toolCallId?: string): Promise<T> {
    const requestId = crypto.randomUUID()
    const intentSession = captureIntentSession()
    const event: HostBridgeRequestEvent = {
        type: "host_bridge_request",
        request_id: requestId,
        ...(toolCallId ? { tool_call_id: toolCallId } : {}),
        ...(intentSession ? { intent_session: intentSession } : {}),
        action,
        params,
    }

    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            pendingRequests.delete(requestId)
            reject(new Error(`host bridge timeout: ${action}`))
        }, 30_000)

        pendingRequests.set(requestId, {
            resolve: (value) => resolve(value as T),
            reject,
            timer,
        })

        try {
            process.stdout.write(serializeJsonLine(event))
        } catch (error) {
            clearTimeout(timer)
            pendingRequests.delete(requestId)
            reject(new Error(`host bridge write failed: ${toErrorMessage(error)}`))
        }
    })
}

export function resolveHostBridgeResponse(
    requestId: string,
    success: boolean,
    data?: unknown,
    error?: string,
    errorType = "internal",
): void {
    const pending = pendingRequests.get(requestId)
    if (!pending) return
    pendingRequests.delete(requestId)
    clearTimeout(pending.timer)
    if (!success) {
        pending.reject(new HostBridgeRequestError(errorType, error?.trim() || "host bridge request failed"))
        return
    }
    pending.resolve(data)
}
