import { expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "index-lifecycle.fixture.ts");

test("mcpAdapter session lifecycle passes in an isolated Bun process", async () => {
  const child = Bun.spawn([process.execPath, "test", fixturePath], {
    cwd: dirname(fixturePath),
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const output = `${stdout}\n${stderr}`;
  if (exitCode !== 0) throw new Error(`isolated lifecycle suite failed (${exitCode}):\n${output}`);
  expect(output).toContain("2 pass");
  expect(output).toContain("0 fail");
});
