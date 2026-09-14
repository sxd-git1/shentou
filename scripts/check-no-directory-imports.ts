import { lstat } from "node:fs/promises"
import { dirname, extname, relative, resolve } from "node:path"

const DEFAULT_SOURCE_ROOTS = ["apps", "packages", "scripts"]
const EXCLUDED_DIRECTORY_NAMES = new Set([
    ".cache",
    ".git",
    ".temp",
    ".tmp",
    ".turbo",
    "__generated__",
    "build",
    "coverage",
    "dist",
    "generated",
    "node_modules",
    "out",
    "temp",
    "tmp",
])
const MODULE_FILE_EXTENSIONS = [".ts", ".tsx", ".d.ts", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"]
const INDEX_MODULE_EXTENSIONS = MODULE_FILE_EXTENSIONS.filter((extension) => extension !== ".json")

export interface DirectoryImportViolation {
    file: string
    line: number
    specifier: string
    directory: string
}

export interface DirectoryImportScanResult {
    filesScanned: number
    violations: DirectoryImportViolation[]
}

export interface DirectoryImportScanOptions {
    sourceRoots?: string[]
}

interface StringToken {
    start: number
    value: string
}

function toPosixPath(path: string): string {
    return path.replaceAll("\\", "/")
}

function isExcludedSource(relativePath: string): boolean {
    const segments = toPosixPath(relativePath).split("/")
    if (segments.some((segment) => EXCLUDED_DIRECTORY_NAMES.has(segment))) return true
    return /\.generated\.(?:ts|tsx)$/.test(relativePath)
}

async function pathKind(path: string): Promise<"file" | "directory" | undefined> {
    try {
        const stat = await lstat(path)
        if (stat.isFile()) return "file"
        if (stat.isDirectory()) return "directory"
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
}

async function collectSourceFiles(projectRoot: string, sourceRoots: string[]): Promise<string[]> {
    const files = new Set<string>()
    const glob = new Bun.Glob("**/*.{ts,tsx}")

    for (const sourceRoot of [...sourceRoots].sort()) {
        const absoluteRoot = resolve(projectRoot, sourceRoot)
        if ((await pathKind(absoluteRoot)) !== "directory") continue
        for await (const absolutePath of glob.scan({ cwd: absoluteRoot, absolute: true, onlyFiles: true })) {
            const relativePath = toPosixPath(relative(projectRoot, absolutePath))
            if (!isExcludedSource(relativePath)) files.add(absolutePath)
        }
    }

    return [...files].sort((left, right) => toPosixPath(relative(projectRoot, left)).localeCompare(toPosixPath(relative(projectRoot, right))))
}

function maskComments(source: string): string {
    const output = source.split("")
    let index = 0

    while (index < source.length) {
        const char = source[index]
        const next = source[index + 1]
        if (char === '"' || char === "'" || char === "`") {
            const quote = char
            index += 1
            while (index < source.length) {
                if (source[index] === "\\") {
                    index += 2
                    continue
                }
                if (source[index] === quote) {
                    index += 1
                    break
                }
                index += 1
            }
            continue
        }
        if (char === "/" && next === "/") {
            output[index] = " "
            output[index + 1] = " "
            index += 2
            while (index < source.length && source[index] !== "\n") {
                output[index] = " "
                index += 1
            }
            continue
        }
        if (char === "/" && next === "*") {
            output[index] = " "
            output[index + 1] = " "
            index += 2
            while (index < source.length) {
                if (source[index] === "*" && source[index + 1] === "/") {
                    output[index] = " "
                    output[index + 1] = " "
                    index += 2
                    break
                }
                if (source[index] !== "\n") output[index] = " "
                index += 1
            }
            continue
        }
        index += 1
    }

    return output.join("")
}

function collectStringTokens(source: string): StringToken[] {
    const tokens: StringToken[] = []
    let index = 0

    while (index < source.length) {
        const quote = source[index]
        if (quote === "`") {
            index += 1
            while (index < source.length) {
                if (source[index] === "\\") {
                    index += 2
                    continue
                }
                if (source[index] === "`") {
                    index += 1
                    break
                }
                index += 1
            }
            continue
        }
        if (quote !== '"' && quote !== "'") {
            index += 1
            continue
        }

        const start = index
        let value = ""
        index += 1
        while (index < source.length) {
            const char = source[index]
            if (char === "\\" && index + 1 < source.length) {
                value += source[index + 1]
                index += 2
                continue
            }
            if (char === quote) {
                index += 1
                break
            }
            value += char
            index += 1
        }
        tokens.push({ start, value })
    }

    return tokens
}

function importSpecifiers(source: string): Array<{ line: number; specifier: string }> {
    const masked = maskComments(source)
    const specifiers: Array<{ line: number; specifier: string }> = []
    for (const token of collectStringTokens(masked)) {
        const prefix = masked.slice(0, token.start)
        const isStaticImport = /(?:^|[^\w$.])(?:from|import)\s*$/.test(prefix)
        const isCallImport = /(?:^|[^\w$.])(?:import|require)\s*\(\s*$/.test(prefix)
        if (!isStaticImport && !isCallImport) continue
        specifiers.push({
            line: source.slice(0, token.start).split("\n").length,
            specifier: token.value,
        })
    }
    return specifiers
}

function relativeImportPath(specifier: string): string | undefined {
    if (specifier !== "." && specifier !== ".." && !specifier.startsWith("./") && !specifier.startsWith("../")) return
    return specifier.split(/[?#]/, 1)[0]
}

async function resolvesAsFile(target: string, specifierPath: string): Promise<boolean> {
    if ((await pathKind(target)) === "file") return true
    if (extname(specifierPath)) return false
    for (const extension of MODULE_FILE_EXTENSIONS) {
        if ((await pathKind(`${target}${extension}`)) === "file") return true
    }
    return false
}

async function resolvesAsDirectoryIndex(target: string): Promise<boolean> {
    if ((await pathKind(target)) !== "directory") return false
    for (const extension of INDEX_MODULE_EXTENSIONS) {
        if ((await pathKind(resolve(target, `index${extension}`))) === "file") return true
    }
    return false
}

export async function scanDirectoryImports(
    projectRoot: string,
    options: DirectoryImportScanOptions = {},
): Promise<DirectoryImportScanResult> {
    const sourceFiles = await collectSourceFiles(projectRoot, options.sourceRoots ?? DEFAULT_SOURCE_ROOTS)
    const violations: DirectoryImportViolation[] = []

    for (const absoluteFile of sourceFiles) {
        const file = toPosixPath(relative(projectRoot, absoluteFile))
        const source = await Bun.file(absoluteFile).text()
        let imports: Array<{ line: number; specifier: string }>
        try {
            imports = importSpecifiers(source)
        } catch (error) {
            throw new Error(`failed to parse ${file}: ${error instanceof Error ? error.message : String(error)}`)
        }
        for (const imported of imports) {
            const specifierPath = relativeImportPath(imported.specifier)
            if (!specifierPath) continue
            const target = resolve(dirname(absoluteFile), specifierPath)
            if (await resolvesAsFile(target, specifierPath)) continue
            if (!(await resolvesAsDirectoryIndex(target))) continue
            violations.push({
                file,
                line: imported.line,
                specifier: imported.specifier,
                directory: toPosixPath(relative(projectRoot, target)),
            })
        }
    }

    violations.sort((left, right) =>
        left.file.localeCompare(right.file) || left.line - right.line || left.specifier.localeCompare(right.specifier),
    )
    return { filesScanned: sourceFiles.length, violations }
}

export function formatDirectoryImportViolation(violation: DirectoryImportViolation): string {
    return `${violation.file}:${violation.line}: directory import ${JSON.stringify(violation.specifier)} resolves to ${JSON.stringify(violation.directory)}`
}

if (import.meta.main) {
    const projectRoot = resolve(import.meta.dir, "..")
    const result = await scanDirectoryImports(projectRoot)
    if (result.violations.length > 0) {
        console.error(`Directory imports are not allowed (${result.violations.length} violation(s)):`)
        for (const violation of result.violations) console.error(formatDirectoryImportViolation(violation))
        process.exitCode = 1
    } else {
        console.log(`No directory imports found (${result.filesScanned} TypeScript source files checked).`)
    }
}
