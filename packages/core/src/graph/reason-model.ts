import { completeSimple } from "@mariozechner/pi-ai"
import type { ConfigManager } from "../config/index"
import type { ReasonModel, ReasonModelInput, ReasonModelOutput } from "./types"

export class ConfigReasonModel implements ReasonModel {
    constructor(
        private readonly config: Pick<ConfigManager, "resolveModelPref" | "getApiKeyValue">,
        private readonly modelPrefId: string,
    ) {}

    async generate(input: ReasonModelInput, signal: AbortSignal): Promise<ReasonModelOutput> {
        const modelPrefId = this.modelPrefId.trim()
        if (!modelPrefId) throw new Error("graph.reasonModel is not configured")
        const resolved = await this.config.resolveModelPref(modelPrefId)
        const result = await completeSimple(
            resolved.model,
            {
                systemPrompt: "Return only the requested JSON object. Do not emit hidden reasoning or tool calls.",
                messages: [{ role: "user", content: input.prompt, timestamp: Date.now() }],
            },
            {
                signal,
                maxTokens: input.maxOutputTokens,
                reasoning: resolved.thinkingLevel === "off" ? undefined : resolved.thinkingLevel,
                apiKey: this.config.getApiKeyValue(resolved.model.provider),
            },
        )
        if (result.stopReason === "error" || result.stopReason === "aborted") {
            throw new Error(result.errorMessage?.trim() || `Reason model stopped with ${result.stopReason}`)
        }
        const text = result.content
            .filter((item): item is { type: "text"; text: string } => item.type === "text")
            .map((item) => item.text)
            .join("")
            .trim()
        return { text, model: result.model, provider: result.provider }
    }
}
