import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { ClaudeStream, stopIfLingering } from "../../../agent/agent.mjs";

/** Starts a fake CLI; resolves with how it ended and how long that took after its first output. */
function run(script: string, ms: number) {
  return new Promise<{ via: "lingered" | "close"; tookMs: number; signal: string | null }>((resolve) => {
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"], detached: true });
    let first = 0;
    let lingered = false;
    const poke = stopIfLingering(child, () => (lingered = true), ms);
    child.stdout.on("data", () => {
      first ||= Date.now();
      poke();
    });
    child.on("exit", (_code, signal) => resolve({ via: lingered ? "lingered" : "close", tookMs: Date.now() - first, signal }));
  });
}

describe("stopIfLingering", () => {
  it("kills a CLI that ignores SIGTERM and never exits after its result", async () => {
    const r = await run(`process.on("SIGTERM", () => {}); console.log("result"); setInterval(() => {}, 1000)`, 200);
    expect(r).toMatchObject({ via: "lingered", signal: "SIGKILL" });
  });

  it("leaves a CLI alone that exits by itself", async () => {
    const r = await run(`console.log("result"); setTimeout(() => process.exit(0), 50)`, 3000);
    expect(r).toMatchObject({ via: "close", signal: null });
  });

  it("waits again while output keeps coming", async () => {
    const r = await run(`let n = 0; const t = setInterval(() => { console.log("more"); if (++n === 6) clearInterval(t); }, 200); setInterval(() => {}, 1000)`, 2000);
    expect(r.via).toBe("lingered");
    expect(r.tookMs).toBeGreaterThan(2400);
  });

  it("only counts as finished once Claude's final result is in", () => {
    const stream = new ClaudeStream(() => {}, null);
    stream.line(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } }));
    expect(stream.finished).toBe(false);
    stream.line(JSON.stringify({ type: "result", subtype: "success", result: "ok" }));
    expect(stream.finished).toBe(true);
    expect(stream.result().text).toBe("ok");
  });
});
