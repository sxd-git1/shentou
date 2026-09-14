import type { PromptSessionExtensionLike } from "../../../config/index"
import { graphLeaseToolNames, graphSolverTools } from "./tools"

export function graphExtension(options: { leaseEnabled?: boolean } = {}): PromptSessionExtensionLike {
    return {
        factory(pi) {
            for (const tool of graphSolverTools) {
                if (graphLeaseToolNames.has(tool.name) && options.leaseEnabled !== true) continue
                pi.registerTool(tool)
            }
        },
    }
}
