import { describe, expect, mock, test } from "bun:test"
import { createObserverGraphPublisher } from "./observer-publisher"

describe("observer graph publisher", () => {
    test("only submits Candidates in a bounded batch and isolates Graph failures", async () => {
        const publish = mock(async (action: string) => {
            if (action === "intent_propose") throw new Error("graph unavailable")
            return {}
        })
        const onError = mock(() => {})
        const send = createObserverGraphPublisher({
            batchSize: 2,
            minIntervalMs: 1_000,
            now: () => 10_000,
            publish: publish as never,
            onError,
        })

        expect(
            await send([
                { type: "fact", payload: { statement: "a" } },
                { type: "intent", payload: { objective: "b" } },
                { type: "fact", payload: { statement: "c" } },
            ]),
        ).toEqual({ published: 1, dropped: 2, rateLimited: false })
        expect(publish).toHaveBeenCalledTimes(2)
        expect(publish.mock.calls.map((call) => call[0])).toEqual(["fact_propose", "intent_propose"])
        expect(onError).toHaveBeenCalledTimes(1)
        expect(await send([{ type: "fact", payload: {} }])).toEqual({
            published: 0,
            dropped: 1,
            rateLimited: true,
        })
    })
})
