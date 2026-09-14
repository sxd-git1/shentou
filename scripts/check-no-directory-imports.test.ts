import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { formatDirectoryImportViolation, scanDirectoryImports } from "./check-no-directory-imports"

const directories: string[] = []

async function fixture(files: Record<string, string>): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "no-directory-imports-"))
    directories.push(root)
    for (const [path, content] of Object.entries(files)) {
        const absolutePath = join(root, path)
        await mkdir(dirname(absolutePath), { recursive: true })
        await Bun.write(absolutePath, content)
    }
    return root
}

afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe("check-no-directory-imports", () => {
    test("allows explicit files and external packages", async () => {
        const root = await fixture({
            "src/consumer.ts": `import { value } from "./value"\nimport page from "./index.html"\nimport type { ReactNode } from "react"\nvoid value\nvoid page\n`,
            "src/value.ts": "export const value = 1\n",
            "src/index.html": "<main>ok</main>\n",
        })

        expect((await scanDirectoryImports(root, { sourceRoots: ["src"] })).violations).toEqual([])
    })

    test("allows explicit index module file imports with and without an extension", async () => {
        const root = await fixture({
            "src/consumer.ts": `export { first } from "./feature/index"\nexport { second } from "./other/index.ts"\n`,
            "src/feature/index.ts": "export const first = 1\n",
            "src/other/index.ts": "export const second = 2\n",
        })

        expect((await scanDirectoryImports(root, { sourceRoots: ["src"] })).violations).toEqual([])
    })

    test("allows type-only explicit file imports and repeated specifiers", async () => {
        const root = await fixture({
            "src/consumer.ts": `import type { Nested } from "./feature/index.ts"\nexport type { Nested } from "./feature/index.ts"\n`,
            "src/feature/index.ts": "export interface Nested { value: number }\n",
        })

        expect((await scanDirectoryImports(root, { sourceRoots: ["src"] })).violations).toEqual([])
    })

    test("rejects an implicit directory index import with file, line, and specifier", async () => {
        const root = await fixture({
            "src/consumer.ts": `const before = true\n\nimport { nested } from "./feature"\n`,
            "src/feature/index.ts": "export const nested = 2\n",
        })

        const result = await scanDirectoryImports(root, { sourceRoots: ["src"] })
        expect(result.violations).toEqual([
            {
                file: "src/consumer.ts",
                line: 3,
                specifier: "./feature",
                directory: "src/feature",
            },
        ])
        expect(formatDirectoryImportViolation(result.violations[0])).toBe(
            'src/consumer.ts:3: directory import "./feature" resolves to "src/feature"',
        )
    })

    test("does not report a directory without an index entry", async () => {
        const root = await fixture({
            "src/consumer.ts": `import { missing } from "./feature"\nvoid missing\n`,
            "src/feature/value.ts": "export const value = 1\n",
        })

        expect((await scanDirectoryImports(root, { sourceRoots: ["src"] })).violations).toEqual([])
    })

    test("ignores external packages and excluded generated, dependency, build, and temporary sources", async () => {
        const root = await fixture({
            "src/external.ts": `import { join } from "node:path"\nimport type { ZodType } from "zod"\nexport type Example = ZodType\n`,
            "src/feature/index.ts": "export const nested = 2\n",
            "src/ignored.generated.ts": `import { nested } from "./feature"\nvoid nested\n`,
            "dist/ignored.ts": `import { nested } from "./feature"\nvoid nested\n`,
            "dist/feature/index.ts": "export const nested = 2\n",
            "node_modules/pkg/ignored.ts": `import { nested } from "./feature"\nvoid nested\n`,
            "node_modules/pkg/feature/index.ts": "export const nested = 2\n",
            "temp/ignored.ts": `import { nested } from "./feature"\nvoid nested\n`,
            "temp/feature/index.ts": "export const nested = 2\n",
        })

        const result = await scanDirectoryImports(root, {
            sourceRoots: ["dist", "node_modules", "src", "temp"],
        })
        expect(result.violations).toEqual([])
    })
})
