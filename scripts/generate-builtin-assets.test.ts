import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { collectRuntimeAssetFiles } from "./generate-builtin-assets"

const tempDirs: string[] = []

afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

test("runtime asset generation ignores transient Solver binaries", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "tch-runtime-assets-"))
    tempDirs.push(root)
    const assets = resolve(root, "runtime", "assets")
    await mkdir(assets, { recursive: true })
    await Bun.write(resolve(assets, "Dockerfile"), "FROM scratch\n")
    await Bun.write(resolve(assets, "cairnpilot-linux-x64"), "transient")

    expect(collectRuntimeAssetFiles(assets, root)).toEqual(["runtime/assets/Dockerfile"])
})

test("runtime asset generation fails when the stable Dockerfile is missing", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "tch-runtime-assets-missing-"))
    tempDirs.push(root)
    expect(() => collectRuntimeAssetFiles(root, root)).toThrow()
})
