import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe.skipIf(process.platform !== "darwin")("native insertion acknowledgement", () => {
  it("accepts delivered text with stale accessibility snapshots and preserves dispatch failures", () => {
    const source = readFileSync("native/Sources/CodexVoiceActionHelper/main.swift", "utf8");
    const start = source.indexOf("private func dispatchPid(");
    const end = source.indexOf("private func elementRectangle(", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    // Compile the production routing functions against simulated OS operations.
    // This executable cannot open a microphone or dispatch real input events.
    const fixture = readFileSync("tests/support/native-insertion.swift", "utf8");
    const directory = mkdtempSync(path.join(os.tmpdir(), "cursay-native-insertion-"));
    try {
      const swift = path.join(directory, "main.swift");
      const executable = path.join(directory, "test-insertion");
      writeFileSync(swift, fixture.replace("// PRODUCTION_ROUTING", source.slice(start, end)));
      execFileSync("swiftc", [swift, "-o", executable], { timeout: 25_000, stdio: "pipe" });
      const result = JSON.parse(execFileSync(executable, { encoding: "utf8", timeout: 3_000 }));
      expect(result).toEqual({
        foregroundStale: { ok: true, posts: ["global"] },
        backgroundStale: { ok: true, posts: ["42"] },
        changedFocus: { ok: true, posts: ["42"] },
        accessibilityApplied: { ok: true, posts: [] },
        focusFailed: { ok: false, posts: [] },
        eventFailed: { ok: false, posts: ["global"] },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
