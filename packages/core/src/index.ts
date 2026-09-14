export { ConfigManager } from "./config/index"
export { RuntimeManager } from "./runtime/runtime"
export { runSolverCli, runSubagentCli, runSolverRpc } from "./solver/cli"
export type { SolverEventListener } from "./solver/cli"

import { ConfigManager } from "./config/index"
import type { HostGraphSettings } from "./config/types"
import { ChallengeManager } from "./challenge/manager"
import { createChallengeHostBridgeHandler } from "./challenge/host-bridge-handler"
import { RuntimeManager } from "./runtime/runtime"
import { createGraphHostBridgeHandler } from "./graph/host-bridge-handler"
import { openGraphService } from "./graph/service"
import { ReasonLeaseReaper } from "./graph/reason-reaper"
import { ConfigReasonModel } from "./graph/reason-model"
import { GraphReasoner } from "./graph/reasoner"
import { ReasonWorker } from "./graph/reason-worker"
import { SchedulerCoordinator } from "./graph/scheduler-coordinator"
import { SchedulerWorker } from "./graph/scheduler-worker"

function schedulerSolverLimit(value: number | undefined, fallback: number): number {
    if (!Number.isSafeInteger(value) || value === undefined || value < 0) return fallback
    return Math.min(value, 64)
}

function schedulerInterval(value: number | undefined): number {
    if (!Number.isSafeInteger(value) || value === undefined || value < 100) return 5_000
    return value
}

function schedulerStringList(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    return value.filter((item): item is string => typeof item === "string")
}

export function resolveGraphRuntimeFlags(graphSettings?: HostGraphSettings) {
    const shadowEnabled = graphSettings?.shadowEnabled === true
    const writeEnabled = graphSettings?.writeEnabled === true
    const reasonerEnabled = shadowEnabled && writeEnabled && graphSettings?.reasonerEnabled === true
    const leaseEnabled = shadowEnabled && writeEnabled && graphSettings?.leaseEnabled === true
    return {
        leaseEnabled,
        schedulerEnabled: leaseEnabled && graphSettings?.schedulerEnabled === true,
        reasonerEnabled,
        reasonApplyEnabled: reasonerEnabled && graphSettings?.reasonApplyEnabled === true,
    }
}

export class DaemonManager {
    private static instance: Promise<DaemonManager> | undefined

    readonly config: ConfigManager
    readonly challenge: ChallengeManager
    readonly runtime: RuntimeManager
    private stopPromise?: Promise<void>

    private constructor(
        config: ConfigManager,
        challenge: ChallengeManager,
        runtime: RuntimeManager,
        private readonly schedulerWorker?: SchedulerWorker,
        private readonly reasonWorker?: ReasonWorker,
        private readonly reasonLeaseReaper?: ReasonLeaseReaper,
    ) {
        this.config = config
        this.challenge = challenge
        this.runtime = runtime
    }

    static async getInstance(): Promise<DaemonManager> {
        if (this.instance) return this.instance
        const created = (async () => {
            const config = await ConfigManager.getInstance()
            const challenge = new ChallengeManager(config)
            const graphSettings = (await config.getHostSettings()).graph
            const { leaseEnabled, schedulerEnabled, reasonerEnabled, reasonApplyEnabled } = resolveGraphRuntimeFlags(graphSettings)
            const graph = openGraphService({
                shadowEnabled: graphSettings?.shadowEnabled,
                writeEnabled: graphSettings?.writeEnabled,
                leaseEnabled,
                reasonerEnabled,
            })
            const runtime = new RuntimeManager(config, [
                createChallengeHostBridgeHandler(challenge),
                ...(graph ? [createGraphHostBridgeHandler(graph.service, { leaseEnabled, intentSessionEnabled: schedulerEnabled })] : []),
            ], { leaseEnabled, leaseService: graph?.service })
            challenge.attachRuntime(runtime)
            const schedulerCoordinator =
                schedulerEnabled && graph
                    ? new SchedulerCoordinator({
                          hostId: "scheduler-host",
                          leaseDurationMs: 30_000,
                          service: graph.service,
                          listSolvers: () =>
                              runtime.list().map((solver) => ({
                                  id: solver.id,
                                  challengeId: solver.challengeId,
                                  profileId: solver.promptName,
                                  profileFingerprint: solver.profileFingerprint,
                                  status: solver.status,
                                  activeIntentId: graph.store.readActiveClaimBySolver(solver.id)?.intentId,
                                  reuseReady: runtime.getIntentSessionSnapshot(solver.id)?.reuseReady === true,
                              })),
                          listProfiles: async () =>
                              (await config.listAgentPrompts()).map((prompt) => ({
                                  id: prompt.name,
                                  capabilityTags: schedulerStringList(prompt.meta.capabilityTags),
                                  tools: schedulerStringList(prompt.meta.tools),
                                  skills: schedulerStringList(prompt.meta.skills),
                                  mcps: schedulerStringList(prompt.meta.mcps),
                                  enabled: prompt.meta.disabled !== true,
                              })),
                          readCapacity: async () => {
                              const settings = await config.getHostSettings()
                              const globalCap = schedulerSolverLimit(settings.runtime.maxSolvers, 7)
                              const perChallengeSolverCap = Math.min(
                                  schedulerSolverLimit(settings.planner.maxSolversPerChallenge, globalCap),
                                  globalCap,
                              )
                              const active = runtime
                                  .list()
                                  .filter((solver) => ["starting", "running", "stopping"].includes(solver.status)).length
                              return {
                                  perChallengeSolverCap,
                                  globalRemainingSolverSlots: Math.max(globalCap - active, 0),
                              }
                          },
                          launchSolver: async ({ challengeId, profileId, profileFingerprint, solverId, lease, handoff }) => {
                              await challenge.launchSolver(challengeId, profileId, {
                                  solverId,
                                  intentLease: lease,
                                  plannerHandoff: handoff,
                                  profileFingerprint,
                              })
                          },
                          bindSolverLease: async (_solverId, lease) => {
                              await runtime.bindIntentLease(lease)
                          },
                          reuseSolver: async (input) => {
                              await runtime.reuseIntentSession(input)
                          },
                          stopSolver: async (solverId) => {
                              const solver = runtime.get(solverId)
                              if (!solver || solver.status === "stopped") return
                              await runtime.stopSolver(solverId)
                          },
                      })
                    : undefined
            const schedulerWorker =
                schedulerCoordinator && graph
                    ? new SchedulerWorker({
                          intervalMs: schedulerInterval(graphSettings?.schedulerIntervalMs),
                          service: graph.service,
                          coordinator: schedulerCoordinator,
                          onError: (error, challengeId) =>
                              console.error(`[graph] Scheduler${challengeId ? ` for ${challengeId}` : ""} failed`, error),
                      })
                    : undefined
            schedulerWorker?.start()
            const reasonLeaseReaper =
                reasonerEnabled && graph
                    ? new ReasonLeaseReaper({
                          intervalMs: 5_000,
                          service: graph.service,
                          onError: (error) => console.error("[graph] Reason Lease expiry scan failed", error),
                      })
                    : undefined
            reasonLeaseReaper?.start()
            const reasonWorker =
                reasonerEnabled && graph
                    ? new ReasonWorker({
                          intervalMs: 5_000,
                          service: graph.service,
                          reasoner: new GraphReasoner({
                              service: graph.service,
                              model: new ConfigReasonModel(config, graphSettings?.reasonModel ?? ""),
                              reasonApplyEnabled,
                          }),
                          onError: (error) => console.error("[graph] Reason Worker scan failed", error),
                      })
                    : undefined
            reasonWorker?.start()
            if (leaseEnabled && graph) {
                challenge.onChallengeCompleted((challengeId) => {
                    graph.service.cancelActiveIntents(challengeId)
                    runtime.stopChallengeLeases(challengeId)
                })
            }
            return new DaemonManager(config, challenge, runtime, schedulerWorker, reasonWorker, reasonLeaseReaper)
        })()
        this.instance = created.catch((error) => {
            if (this.instance === created) {
                this.instance = undefined
            }
            throw error
        })
        return this.instance
    }

    async reloadFromConfig(): Promise<void> {
        this.challenge.reloadFromConfig()
        await this.runtime.reloadFromConfig()
        const flags = resolveGraphRuntimeFlags((await this.config.getHostSettings()).graph)
        if (flags.schedulerEnabled) this.schedulerWorker?.start()
        else this.schedulerWorker?.stop()
    }

    stop(): Promise<void> {
        if (this.stopPromise) return this.stopPromise
        this.stopPromise = (async () => {
            this.reasonWorker?.stop()
            this.schedulerWorker?.stop()
            this.reasonLeaseReaper?.stop()
            this.runtime.stopLeaseReaper()
            await this.runtime.stopAll()
        })()
        return this.stopPromise
    }
}
