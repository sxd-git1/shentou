import type { IntentSessionTag } from "../graph/types"

export type HostBridgeAction =
    | "challenge_get_state"
    | "challenge_get_hint"
    | "challenge_submit_flag"
    | "challenge_is_completed"
    | "graph_get_context"
    | "graph_get_delta"
    | "fact_propose"
    | "fact_append_evidence"
    | "intent_propose"
    | "artifact_register"
    | "intent_acknowledge"
    | "intent_checkpoint"
    | "intent_conclude"
    | "intent_release"

export interface HostBridgeRequestEvent {
    type: "host_bridge_request"
    request_id: string
    tool_call_id?: string
    intent_session?: IntentSessionTag
    action: HostBridgeAction
    params: unknown
}
