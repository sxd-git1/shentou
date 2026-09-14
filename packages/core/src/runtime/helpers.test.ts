import { afterEach, expect, mock, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { createSolverBinaryEnsurer } from "./helpers"

const tempDirs: string[] = []

afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

test("concurrent Solver injection builds once and atomically publishes the binary", async () => {
    const binDir = await mkdtemp(resolve(tmpdir(), "tch-solver-binary-"))
    tempDirs.push(binDir)
    let finishBuild = () => {}
    const gate = new Promise<void>((resolveGate) => { finishBuild = resolveGate })
    const build = mock(async ({ outputPath }: { outputPath: string }) => {
        await gate
        await Bun.write(outputPath, "compiled")
    })
    const ensure = createSolverBinaryEnsurer({ binDir, projectRoot: binDir, build })

    const first = ensure()
    const second = ensure()
    const third = ensure()
    finishBuild()
    const paths = await Promise.all([first, second, third])

    expect(new Set(paths).size).toBe(1)
    expect(build).toHaveBeenCalledTimes(1)
    expect(await Bun.file(paths[0]).text()).toBe("compiled")
    expect((await readdir(binDir)).filter((file) => file.endsWith(".tmp"))).toEqual([])
})

test("failed Solver builds remove temporary output and can be retried", async () => {
    const binDir = await mkdtemp(resolve(tmpdir(), "tch-solver-binary-retry-"))
    tempDirs.push(binDir)
    let attempt = 0
    const build = mock(async ({ outputPath }: { outputPath: string }) => {
        attempt += 1
        await Bun.write(outputPath, "partial")
        if (attempt === 1) throw new Error("build failed")
        await Bun.write(outputPath, "compiled")
    })
    const ensure = createSolverBinaryEnsurer({ binDir, projectRoot: binDir, build })

    await expect(ensure()).rejects.toThrow("build failed")
    expect((await readdir(binDir)).filter((file) => file.endsWith(".tmp"))).toEqual([])
    const path = await ensure()

    expect(build).toHaveBeenCalledTimes(2)
    expect(await Bun.file(path).text()).toBe("compiled")
})

test("missing cached Solver binary is rebuilt", async () => {
    const binDir = await mkdtemp(resolve(tmpdir(), "tch-solver-binary-missing-"))
    tempDirs.push(binDir)
    const build = mock(async ({ outputPath }: { outputPath: string }) => { await Bun.write(outputPath, "compiled") })
    const ensure = createSolverBinaryEnsurer({ binDir, projectRoot: binDir, build })
    const path = await ensure()
    await rm(path)
    await ensure()
    expect(build).toHaveBeenCalledTimes(2)
})
