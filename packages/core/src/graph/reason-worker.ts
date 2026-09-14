import type { LeaseTimer } from "../runtime/intent-lease-controller"
import type { GraphService } from "./service"
import type { GraphReasoner } from "./reasoner"

export interface ReasonWorkerOptions {
    intervalMs: number
    service: Pick<GraphService, "listReasonWorkChallenges">
    reasoner: Pick<GraphReasoner, "runOnce" | "abortAll">
    timer?: LeaseTimer
    onError?: (error: unknown) => void
}

const defaultTimer: LeaseTimer = {
    set(callback, delayMs) {
        const handle = setTimeout(callback, delayMs)
        handle.unref?.()
        return handle
    },
    clear(handle) {
        clearTimeout(handle as ReturnType<typeof setTimeout>)
    },
}

export class ReasonWorker {
    private timerHandle?: unknown
    private stopped = true
    private running = false
    private epoch = 0
    private scanController?: AbortController

    constructor(private readonly options: ReasonWorkerOptions) {
        if (!Number.isSafeInteger(options.intervalMs) || options.intervalMs <= 0) {
            throw new Error("intervalMs must be a positive integer")
        }
    }

    start(): void {
        if (!this.stopped) return
        this.stopped = false
        const epoch = ++this.epoch
        void this.scan(epoch)
    }

    stop(): void {
        if (this.stopped) return
        this.stopped = true
        this.epoch += 1
        this.scanController?.abort()
        this.options.reasoner.abortAll()
        if (this.timerHandle !== undefined) {
            ;(this.options.timer ?? defaultTimer).clear(this.timerHandle)
            this.timerHandle = undefined
        }
    }

    private schedule(epoch: number): void {
        if (this.stopped || epoch !== this.epoch || this.timerHandle !== undefined) return
        this.timerHandle = (this.options.timer ?? defaultTimer).set(() => {
            this.timerHandle = undefined
            void this.scan(epoch)
        }, this.options.intervalMs)
    }

    private async scan(epoch: number): Promise<void> {
        if (this.stopped || epoch !== this.epoch || this.running) return
        this.running = true
        const controller = new AbortController()
        this.scanController = controller
        try {
            const challengeIds = this.options.service.listReasonWorkChallenges()
            await Promise.all(challengeIds.map((challengeId) => this.options.reasoner.runOnce(challengeId, controller.signal)))
        } catch (error) {
            this.options.onError?.(error)
        } finally {
            if (this.scanController === controller) this.scanController = undefined
            this.running = false
        }
        this.schedule(epoch)
    }
}
