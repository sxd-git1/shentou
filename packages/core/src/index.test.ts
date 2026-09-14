import { describe, expect, mock, test } from "bun:test"
import type { ChallengeManager } from "./challenge/manager"
import type { ConfigManager } from "./config/index"
import type { ReasonLeaseReaper } from "./graph/reason-reaper"
import type { ReasonWorker } from "./graph/reason-worker"
import type { SchedulerWorker } from "./graph/scheduler-worker"
import { DaemonManager, resolveGraphRuntimeFlags } from "./index"
import type { RuntimeManager } from "./runtime/runtime"

type DaemonConstructor = new (
    config: ConfigManager,
    challenge: ChallengeManager,
    runtime: RuntimeManager,
    schedulerWorker?: SchedulerWorker,
    reasonWorker?: ReasonWorker,
    reasonLeaseReaper?: ReasonLeaseReaper,
) => DaemonManager

describe("Graph runtime feature gates", () => {
    test("defaults automatic Reason Apply to disabled", () => {
        expect(resolveGraphRuntimeFlags()).toEqual({
            leaseEnabled: false,
            schedulerEnabled: false,
            reasonerEnabled: false,
            reasonApplyEnabled: false,
        })
    })

    test("requires shadow, write, lease, and scheduler for automatic scheduling", () => {
        for (let mask = 0; mask < 16; mask += 1) {
            const shadowEnabled = (mask & 1) !== 0
            const writeEnabled = (mask & 2) !== 0
            const leaseEnabled = (mask & 4) !== 0
            const schedulerEnabled = (mask & 8) !== 0
            expect(resolveGraphRuntimeFlags({ shadowEnabled, writeEnabled, leaseEnabled, schedulerEnabled }).schedulerEnabled)
                .toBe(shadowEnabled && writeEnabled && leaseEnabled && schedulerEnabled)
        }
    })

    test("requires shadow, write, reasoner, and reasonApply in every boolean combination", () => {
        for (let mask = 0; mask < 16; mask += 1) {
            const shadowEnabled = (mask & 1) !== 0
            const writeEnabled = (mask & 2) !== 0
            const reasonerEnabled = (mask & 4) !== 0
            const reasonApplyEnabled = (mask & 8) !== 0
            const resolved = resolveGraphRuntimeFlags({
                shadowEnabled,
                writeEnabled,
                reasonerEnabled,
                reasonApplyEnabled,
            })

            expect(resolved.reasonerEnabled).toBe(shadowEnabled && writeEnabled && reasonerEnabled)
            expect(resolved.reasonApplyEnabled).toBe(
                shadowEnabled && writeEnabled && reasonerEnabled && reasonApplyEnabled,
            )
        }
    })
})

describe("DaemonManager lifecycle", () => {
    test("stops an existing Scheduler when configuration reload disables its gate", async () => {
        const stopScheduler = mock(() => {})
        const daemon = new (DaemonManager as unknown as DaemonConstructor)(
            { getHostSettings: async () => ({ runtime: {}, challenge: {}, planner: {}, graph: { schedulerEnabled: false } }) } as unknown as ConfigManager,
            { reloadFromConfig: mock(() => {}) } as unknown as ChallengeManager,
            { reloadFromConfig: mock(async () => {}) } as unknown as RuntimeManager,
            { stop: stopScheduler } as unknown as SchedulerWorker,
        )
        await daemon.reloadFromConfig()
        expect(stopScheduler).toHaveBeenCalledTimes(1)
    })

    test("stops both Reapers and Runtime exactly once", async () => {
        const stopReason = mock(() => {})
        const stopWorker = mock(() => {})
        const stopScheduler = mock(() => {})
        const stopIntent = mock(() => {})
        const stopAll = mock(async () => {})
        const daemon = new (DaemonManager as unknown as DaemonConstructor)(
            {} as ConfigManager,
            {} as ChallengeManager,
            { stopLeaseReaper: stopIntent, stopAll } as unknown as RuntimeManager,
            { stop: stopScheduler } as unknown as SchedulerWorker,
            { stop: stopWorker } as unknown as ReasonWorker,
            { stop: stopReason } as unknown as ReasonLeaseReaper,
        )

        const first = daemon.stop()
        const second = daemon.stop()
        expect(second).toBe(first)
        await first
        expect(stopWorker).toHaveBeenCalledTimes(1)
        expect(stopScheduler).toHaveBeenCalledTimes(1)
        expect(stopReason).toHaveBeenCalledTimes(1)
        expect(stopIntent).toHaveBeenCalledTimes(1)
        expect(stopAll).toHaveBeenCalledTimes(1)
    })

    test("does not require a Reason Reaper when the feature is disabled", async () => {
        const stopIntent = mock(() => {})
        const stopAll = mock(async () => {})
        const daemon = new (DaemonManager as unknown as DaemonConstructor)(
            {} as ConfigManager,
            {} as ChallengeManager,
            { stopLeaseReaper: stopIntent, stopAll } as unknown as RuntimeManager,
        )

        await daemon.stop()
        expect(stopIntent).toHaveBeenCalledTimes(1)
        expect(stopAll).toHaveBeenCalledTimes(1)
    })
})
