import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEBUG_DIR_ENV,
  resolveDebugArtifactsDir,
  saveFailureArtifacts,
  type DumpablePage,
} from "./debug-artifacts.js";

describe("resolveDebugArtifactsDir", () => {
  it("returns null when the env var is missing or blank", () => {
    expect(resolveDebugArtifactsDir({})).toBeNull();
    expect(resolveDebugArtifactsDir({ [DEBUG_DIR_ENV]: "  " })).toBeNull();
  });

  it("resolves relative paths against cwd and keeps absolute paths", () => {
    expect(resolveDebugArtifactsDir({ [DEBUG_DIR_ENV]: "debug-out" }, "/tmp/work")).toBe(
      path.resolve("/tmp/work", "debug-out"),
    );
    expect(resolveDebugArtifactsDir({ [DEBUG_DIR_ENV]: "/var/tmp/obc" }, "/tmp/work")).toBe(
      "/var/tmp/obc",
    );
  });
});

describe("saveFailureArtifacts", () => {
  const previous = process.env[DEBUG_DIR_ENV];
  let tmpDir: string | undefined;

  afterEach(() => {
    if (previous === undefined) delete process.env[DEBUG_DIR_ENV];
    else process.env[DEBUG_DIR_ENV] = previous;
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    tmpDir = undefined;
  });

  it("is a no-op when the env var is unset", async () => {
    delete process.env[DEBUG_DIR_ENV];
    const debugLog: string[] = [];
    const page: DumpablePage = {
      screenshot: async () => {
        throw new Error("should not screenshot");
      },
      content: async () => {
        throw new Error("should not read content");
      },
    };
    expect(await saveFailureArtifacts(page, { bank: "falabella", label: "empty", debugLog })).toBeNull();
    expect(debugLog).toEqual([]);
  });

  it("writes png and html under the configured directory", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "obc-debug-"));
    process.env[DEBUG_DIR_ENV] = tmpDir;
    const debugLog: string[] = [];
    const page: DumpablePage = {
      screenshot: async ({ path: filePath }) => {
        fs.writeFileSync(filePath, "fake-png");
      },
      content: async () => "<html>dump</html>",
    };

    const dir = await saveFailureArtifacts(page, { bank: "bice", label: "tc-rows", debugLog });
    expect(dir).toBe(path.resolve(tmpDir));

    const files = fs.readdirSync(tmpDir);
    expect(files.some((f) => f.endsWith(".png"))).toBe(true);
    expect(files.some((f) => f.endsWith(".html"))).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, files.find((f) => f.endsWith(".html"))!), "utf8")).toBe(
      "<html>dump</html>",
    );
    expect(debugLog.some((l) => l.includes("Failure artifacts:"))).toBe(true);
  });
});
