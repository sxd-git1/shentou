import tailwind from "bun-plugin-tailwind"
import { mkdir, rm } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { generateBuiltinAssets } from "./generate-builtin-assets"

type BuildTarget =
    | "bun-linux-x64"
    | "bun-linux-x64-baseline"
    | "bun-linux-arm64"
    | "bun-darwin-x64"
    | "bun-darwin-arm64"
    | "bun-windows-x64"
    | "bun-windows-x64-baseline"

const projectRoot = resolve(import.meta.dir, "..")
const entrypoint = resolve(projectRoot, "apps/cli/src/main.ts")
const runtimeAssetsDir = resolve(projectRoot, "packages/core/src/runtime/assets")
const embeddedLinuxSolverPath = resolve(runtimeAssetsDir, "cairnpilot-linux-x64")
const target = process.argv[2] as BuildTarget | undefined
const outfile = process.argv[3]

if (!target || !outfile) {
    throw new Error("usage: bun run scripts/build.ts <target> <outfile>")
}

const buildTarget: BuildTarget = target

export function shouldEmbedLinuxSolverBinary(buildTarget: BuildTarget): boolean {
    return buildTarget !== "bun-linux-x64" && buildTarget !== "bun-linux-x64-baseline"
}

async function ensureEmbeddedLinuxSolverBinary(): Promise<boolean> {
    if (!shouldEmbedLinuxSolverBinary(buildTarget)) return false
    if (process.env.CAIRNPILOT_SKIP_EMBEDDED_LINUX_SOLVER === "1") return false

    const proc = Bun.spawn(["bun", resolve(projectRoot, "scripts/build.ts"), "bun-linux-x64-baseline", embeddedLinuxSolverPath], {
        cwd: projectRoot,
        stdout: "inherit",
        stderr: "inherit",
        env: { ...process.env, CAIRNPILOT_SKIP_EMBEDDED_LINUX_SOLVER: "1" },
    })
    const exitCode = await proc.exited
    if (exitCode !== 0) {
        throw new Error(`failed to build embedded linux solver binary (exit ${exitCode})`)
    }
    return true
}

async function ensureEmbeddedLinuxSolverPlaceholder(): Promise<boolean> {
    if (shouldEmbedLinuxSolverBinary(buildTarget) && process.env.CAIRNPILOT_SKIP_EMBEDDED_LINUX_SOLVER !== "1") return false
    await mkdir(runtimeAssetsDir, { recursive: true })
    await Bun.write(embeddedLinuxSolverPath, "")
    return true
}

async function runBuild(): Promise<void> {
    await generateBuiltinAssets()
    const generatedEmbeddedLinuxSolver = await ensureEmbeddedLinuxSolverBinary()
    const generatedEmbeddedLinuxSolverPlaceholder = generatedEmbeddedLinuxSolver ? false : await ensureEmbeddedLinuxSolverPlaceholder()
    let buildSucceeded = false

    try {
        await mkdir(dirname(outfile), { recursive: true })
        const result = await Bun.build({
            entrypoints: [entrypoint],
            outdir: dirname(outfile),
            naming: {
                entry: dirname(outfile) === "." ? "[dir]/[name]" : "[name]",
            },
            compile: {
                outfile,
                target: buildTarget,
            },
            plugins: [tailwind],
        })

        if (!result.success) {
            const messages = result.logs.map((log) => log.message).join("\n")
            throw new Error(messages || "build failed")
        }
        buildSucceeded = true
    } finally {
        const preservesSuccessfulEmbeddedOutput = generatedEmbeddedLinuxSolverPlaceholder &&
            outfile === embeddedLinuxSolverPath && buildSucceeded
        if (generatedEmbeddedLinuxSolver || (generatedEmbeddedLinuxSolverPlaceholder && !preservesSuccessfulEmbeddedOutput)) {
            await rm(embeddedLinuxSolverPath, { force: true })
        }
    }
}

await runBuild()
