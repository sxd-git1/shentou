import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const exampleDir = join(__dirname, "..", "examples", "interactive-visualizer");
const distDir = join(exampleDir, "dist");

beforeAll(async () => {
  const child = Bun.spawn([process.execPath, join(exampleDir, "scripts", "build.mjs")], {
    cwd: exampleDir,
    stdout: "ignore",
    stderr: "pipe",
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    const stderr = await new Response(child.stderr).text();
    throw new Error(`interactive visualizer build failed (${exitCode}): ${stderr}`);
  }
});

afterAll(async () => {
  await rm(distDir, { recursive: true, force: true });
});

describe("interactive visualizer", () => {
  it("dist/app.html exists and contains chart.js", () => {
    const html = readFileSync(
      join(distDir, "app.html"),
      "utf-8",
    );
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("chart.js");
    expect(html).toContain('<div id="app">');
  });

  it("dist/server.js exists and is executable", () => {
    const server = readFileSync(
      join(distDir, "server.js"),
      "utf-8",
    );
    expect(server).toContain("#!/usr/bin/env node");
    expect(server).toContain("show_chart");
    expect(server).toContain("interactive-visualizer");
  });
});
