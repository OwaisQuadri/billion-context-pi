import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { makeDelegateTool, makeDelegateWaitTool, setDelegatePolicy, runningRunsSnapshot, OUT_DIR } from "../src/delegate-tool.js";
import { DEFAULT_DELEGATE_POLICY } from "../src/config.js";
import { acpDelegatePrompt, ACP_DELEGATE_PROMPT } from "../src/system-prompt.js";

type Pi = Parameters<typeof makeDelegateTool>[0];

function mockCtx(cwd: string, mode = "tui"): ExtensionContext {
  return {
    model: { provider: "test", id: "test-model" },
    sessionManager: { buildContextEntries: () => [] },
    mode,
    cwd,
  } as unknown as ExtensionContext;
}

async function waitFor(pred: () => boolean, deadlineMs: number, what: string): Promise<void> {
  const end = Date.now() + deadlineMs;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timeout waiting: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function textOf(res: { content: unknown[] }): string {
  return (res.content[0] as { text?: string }).text ?? "";
}

function runIdOf(text: string): string | undefined {
  return /`(del_[a-z0-9_]+)`/.exec(text)?.[1];
}

async function withChild(script: string, blocking: "allow" | "refuse", body: (workDir: string, runIds: string[]) => Promise<void>): Promise<void> {
  const prevCli = process.env.PI_CLI_PATH;
  const workDir = await mkdtemp(join(tmpdir(), "delegate-blocking-"));
  const scriptPath = join(workDir, "child.js");
  await writeFile(scriptPath, script);
  const runIds: string[] = [];
  try {
    process.env.PI_CLI_PATH = scriptPath;
    setDelegatePolicy({ ...DEFAULT_DELEGATE_POLICY, blocking });
    await body(workDir, runIds);
  } finally {
    setDelegatePolicy(DEFAULT_DELEGATE_POLICY);
    if (prevCli === undefined) delete process.env.PI_CLI_PATH;
    else process.env.PI_CLI_PATH = prevCli;
    for (const runId of runIds) {
      for (const ext of [".out", ".activity", ".session.jsonl"]) await rm(join(OUT_DIR, runId + ext), { force: true });
    }
    await rm(workDir, { recursive: true, force: true });
  }
}

test("blocking refuse: async=false runs in the background, wait on it is refused, and its notification still arrives", async () => {
  await withChild("setTimeout(() => process.exit(0), 1500);\n", "refuse", async (workDir, runIds) => {
    const sent: string[] = [];
    const pi = { sendUserMessage: (t: string) => sent.push(t) } as unknown as Pi;
    const launch = textOf(await makeDelegateTool(pi).execute("tc-blocking-launch", { agent: "oracle", task: "x", cwd: workDir, async: false }, undefined, undefined, mockCtx(workDir)));
    const runId = runIdOf(launch);
    assert.ok(runId, `async=false returned a background launch: ${launch}`);
    runIds.push(runId);
    assert.ok(!launch.includes("acp_delegate_wait"), `launch message does not invite a wait: ${launch}`);

    const refused = textOf(await makeDelegateWaitTool(pi).execute("tc-blocking-wait", { runId, timeout: 300_000 }, undefined, undefined, mockCtx(workDir)));
    assert.match(refused, /has not finished\. Blocking waits are off/);

    await waitFor(() => sent.some((t) => t.includes(runId)), 15_000, "completion notification");
  });
});

test("blocking refuse: wait on a finished run returns its result", async () => {
  await withChild("process.exit(0);\n", "refuse", async (workDir, runIds) => {
    const pi = { sendUserMessage: () => {} } as unknown as Pi;
    const launch = textOf(await makeDelegateTool(pi).execute("tc-blocking-finished", { agent: "oracle", task: "x", cwd: workDir, async: false }, undefined, undefined, mockCtx(workDir)));
    const runId = runIdOf(launch);
    assert.ok(runId, `background launch: ${launch}`);
    runIds.push(runId);
    await waitFor(() => !runningRunsSnapshot().some((r) => r.runId === runId), 15_000, "run finished");

    const finished = textOf(await makeDelegateWaitTool(pi).execute("tc-blocking-wait-done", { runId }, undefined, undefined, mockCtx(workDir)));
    assert.match(finished, new RegExp(`^Delegate \\*\\*oracle\\*\\* .*${runId}`));
  });
});

test("blocking refuse: print and json hosts still run async=false synchronously", async () => {
  await withChild("process.exit(0);\n", "refuse", async (workDir, runIds) => {
    for (const mode of ["print", "json"]) {
      const res = textOf(await makeDelegateTool({} as unknown as Pi).execute(`tc-blocking-${mode}`, { agent: "oracle", task: "x", cwd: workDir, async: false }, undefined, undefined, mockCtx(workDir, mode)));
      const runId = runIdOf(res);
      if (runId) runIds.push(runId);
      assert.match(res, /^Delegate \*\*oracle\*\* /, `${mode} host returned the sync result: ${res}`);
    }
  });
});

test("blocking allow: the launch message still offers acp_delegate_wait", async () => {
  await withChild("process.exit(0);\n", "allow", async (workDir, runIds) => {
    const sent: string[] = [];
    const pi = { sendUserMessage: (t: string) => sent.push(t) } as unknown as Pi;
    const launch = textOf(await makeDelegateTool(pi).execute("tc-blocking-allow", { agent: "oracle", task: "x", cwd: workDir }, undefined, undefined, mockCtx(workDir)));
    const runId = runIdOf(launch);
    assert.ok(runId, `background launch: ${launch}`);
    runIds.push(runId);
    assert.ok(launch.includes(`Call acp_delegate_wait({ runId: "${runId}" }) to block for the result`), launch);
    await waitFor(() => sent.some((t) => t.includes(runId)), 15_000, "completion notification");
  });
});

test("blocking refuse: prompt texts stop telling the model to block; allow keeps them", () => {
  const pi = {} as unknown as Pi;
  const blockingPhrases = ["to block for its result", "async=false: blocks until", "it blocks until the run finishes"];
  try {
    setDelegatePolicy({ ...DEFAULT_DELEGATE_POLICY, blocking: "allow" });
    const allowTool = makeDelegateTool(pi).description;
    const allowWait = makeDelegateWaitTool(pi);
    for (const phrase of blockingPhrases) assert.ok(allowTool.includes(phrase), phrase);
    assert.ok(allowWait.description.startsWith("Block until an acp_delegate async run finishes"));
    assert.equal(acpDelegatePrompt("allow"), ACP_DELEGATE_PROMPT);

    setDelegatePolicy({ ...DEFAULT_DELEGATE_POLICY, blocking: "refuse" });
    const refuseTool = makeDelegateTool(pi).description;
    const refuseWait = makeDelegateWaitTool(pi);
    for (const phrase of blockingPhrases) assert.ok(!refuseTool.includes(phrase), phrase);
    assert.ok(!refuseWait.description.includes("Block until"));
    assert.notDeepEqual(refuseWait.promptGuidelines, allowWait.promptGuidelines);
    assert.match(refuseWait.description, /for a run that has not finished, this tool returns at once/);
    assert.ok(refuseWait.promptGuidelines?.some((line) => line.startsWith("For a delegate that has not finished it returns at once.")));
    assert.ok(!acpDelegatePrompt("refuse").includes("BLOCKS until"));
  } finally {
    setDelegatePolicy(DEFAULT_DELEGATE_POLICY);
  }
});

test("blocking refuse: parameter texts match the setting; allow keeps them byte-identical", () => {
  const pi = {} as unknown as Pi;
  const paramText = () => {
    const tool = makeDelegateTool(pi).parameters.properties;
    const wait = makeDelegateWaitTool(pi).parameters.properties;
    return { async: tool.async.description, timeoutMinutes: tool.timeoutMinutes.description, waitTimeout: wait.timeout.description };
  };
  try {
    setDelegatePolicy({ ...DEFAULT_DELEGATE_POLICY, blocking: "allow" });
    assert.deepEqual(paramText(), {
      async: "If true (default), return immediately with a runId. In long-lived sessions (interactive/rpc) a short notification is injected into chat when the delegate finishes; in one-shot sessions (print/json, e.g. `pi -p` / SDK) async auto-downgrades to sync and the result is returned here. If false, always block and return the output here.",
      timeoutMinutes: "Per-call override for this run's hard wall-clock timeout, in minutes (e.g. 90). When async=true it overrides the async hard limit; when async=false it overrides the sync limit. Omit to use the configured default (delegate.asyncTimeoutMinutes / syncTimeoutMinutes via acp.json or env). Capped at 1440m (24h); the no-output (idle) watchdog is unaffected.",
      waitTimeout: 'Maximum time to block waiting for the result, in milliseconds. Default 10000 (10s); max 300000 (300s). Values below 1000 are treated as seconds (so 180 means 180s, not 180ms). If the delegate does not finish in time, returns "failed (not ready)" — do NOT keep waiting or retry; go do other work, and a completion notification will still be injected when it completes.',
    });

    setDelegatePolicy({ ...DEFAULT_DELEGATE_POLICY, blocking: "refuse" });
    const refuse = paramText();
    assert.ok(!refuse.async?.includes("always block"), refuse.async);
    assert.match(refuse.async ?? "", /If false, the delegate also runs in the background/);
    assert.ok(!refuse.timeoutMinutes?.includes("when async=false it overrides the sync limit"), refuse.timeoutMinutes);
    assert.match(refuse.timeoutMinutes ?? "", /overrides the async hard limit, also when async=false/);
    assert.ok(!/\bsyncTimeoutMinutes/.test(refuse.timeoutMinutes ?? ""), refuse.timeoutMinutes);
    assert.ok(!refuse.waitTimeout?.includes("Maximum time to block"), refuse.waitTimeout);
    assert.match(refuse.waitTimeout ?? "", /^Not used: blocking waits are off/);
  } finally {
    setDelegatePolicy(DEFAULT_DELEGATE_POLICY);
  }
});
