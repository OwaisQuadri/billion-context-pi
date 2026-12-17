import { test } from "node:test";
import assert from "node:assert/strict";
import { INACTIVE_SUMMARY_MARKER, coreOutToAgentMessages, storedSummaryMarker } from "../src/messages.js";
import type { CompressionBlock, CoreMessage } from "acp-kernel";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

const LT = "\x3c";
const GT = "\x3e";
function acpRef(ref: string, tokens = "2", type = "text"): string {
  return LT + 'acp tokens="' + tokens + '" type="' + type + '"' + GT + ref + LT + "/acp" + GT;
}

function msgEntry(id: string, message: object): SessionMessageEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date().toISOString(),
    message: message as SessionMessageEntry["message"],
  };
}

function assistantMeta(): Record<string, unknown> {
  return {
    api: "anthropic",
    provider: "anthropic",
    model: "m",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

const LONG_SUMMARY = "S".repeat(600);
const STUB_SUMMARY = "S".repeat(199) + "\u2026";
const MARKER = storedSummaryMarker(LONG_SUMMARY.length, "b1");
const MARKER_TEXT = "[summary stored · 600 chars · full text in block b1 summary; decompress b1]";

function blockFor(compressCallId: string): CompressionBlock {
  return {
    blockId: "b1", runId: "r1", tier: 1, summary: LONG_SUMMARY,
    directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
    compressedTokens: 0, createdAt: 0, survivedCount: 0, generation: "young", active: true,
    compressCallId, startRef: "m00001", endRef: "m00009",
  };
}

function compressArgs(): { content: unknown[] } {
  return {
    content: [
      { startId: "m00001", endId: "m00009", summary: LONG_SUMMARY },
      { startId: "m00020", endId: "m00022", summary: "dead range, block distilled away" },
    ],
  };
}

function kernelStubbedText(): string {
  return JSON.stringify({
    content: [{ startId: "m00001", endId: "m00009", summary: STUB_SUMMARY }],
  });
}

function callsOf(out: unknown): Array<{ type: string; id: string; name: string; arguments: unknown }> {
  const m = out as { content: Array<{ type: string; id: string; name: string; arguments: unknown }> };
  return m.content.filter((b) => b.type === "toolCall");
}

test("single-call compress anchor: kernel-stubbed summary renders as a stored-summary marker", () => {
  const original = msgEntry("a", {
    role: "assistant",
    content: [{ type: "toolCall", id: "tc1", name: "compress", arguments: compressArgs() }],
    ...assistantMeta(),
  }).message;
  const originalById = new Map([["a", original]]);
  const coreOut: CoreMessage[] = [
    { id: "a", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "tc1", text: kernelStubbedText() },
  ];

  const out = coreOutToAgentMessages(coreOut, originalById, [blockFor("tc1")]);
  const call = callsOf(out[0])[0]!;
  const content = (call.arguments as { content: unknown[] }).content;
  assert.equal(content.length, 1, "dead range entry dropped");
  assert.equal((content[0] as { summary: string }).summary, MARKER_TEXT, "cut-off text replaced by a marker that names the block");
  assert.ok(!JSON.stringify(call.arguments).includes("dead range"), "no dead-range residue");
});

test("string-form content (non-strict providers) is preserved and stubbed through sync", () => {
  const stringArgs = { content: JSON.stringify(compressArgs().content) };
  const original = msgEntry("a", {
    role: "assistant",
    content: [{ type: "toolCall", id: "tc1", name: "compress", arguments: stringArgs }],
    ...assistantMeta(),
  }).message;
  const originalById = new Map([["a", original]]);
  const kernelText = JSON.stringify({ content: JSON.stringify([{ startId: "m00001", endId: "m00009", summary: STUB_SUMMARY }]) });
  const coreOut: CoreMessage[] = [
    { id: "a", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "tc1", text: kernelText },
  ];

  const out = coreOutToAgentMessages(coreOut, originalById, [blockFor("tc1")]);
  const args = callsOf(out[0])[0]!.arguments as { content: string };
  assert.equal(typeof args.content, "string", "string shape preserved");
  const inner = JSON.parse(args.content) as Array<{ summary: string }>;
  assert.equal(inner.length, 1);
  assert.equal(inner[0]!.summary, MARKER);
});

test("multi-call message: per-call sync via sub-id cores, untouched call keeps original args", () => {
  const bashArgs = { command: "ls" };
  const original = msgEntry("a", {
    role: "assistant",
    content: [
      { type: "text", text: "Running tools" },
      { type: "toolCall", id: "tcC", name: "compress", arguments: compressArgs() },
      { type: "toolCall", id: "tcB", name: "bash", arguments: bashArgs },
    ],
    ...assistantMeta(),
  }).message;
  const originalById = new Map([["a", original]]);
  const coreOut: CoreMessage[] = [
    { id: "a#tcC", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "tcC", text: kernelStubbedText() },
    { id: "a#tcB", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "tcB", text: JSON.stringify(bashArgs) },
  ];

  const out = coreOutToAgentMessages(coreOut, originalById, [blockFor("tcC")]);
  const calls = callsOf(out[0]);
  assert.equal(calls.length, 2);
  const compress = calls.find((c) => c.name === "compress")!;
  const bash = calls.find((c) => c.name === "bash")!;
  const content = (compress.arguments as { content: Array<{ summary: string }> }).content;
  assert.equal(content.length, 1, "dead range entry dropped");
  assert.equal(content[0]!.summary, MARKER_TEXT, "multi-call path renders the same marker");
  assert.deepEqual(bash.arguments, bashArgs, "bash untouched");
});

test("no kernel diff: arguments object passes through unchanged (same reference)", () => {
  const args = compressArgs();
  const original = msgEntry("a", {
    role: "assistant",
    content: [{ type: "toolCall", id: "tc1", name: "compress", arguments: args }],
    ...assistantMeta(),
  }).message;
  const originalById = new Map([["a", original]]);
  const coreOut: CoreMessage[] = [
    { id: "a", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "tc1", text: JSON.stringify(args) },
  ];

  const out = coreOutToAgentMessages(coreOut, originalById, []);
  assert.equal(callsOf(out[0])[0]!.arguments, args, "identity preserved when kernel did not rewrite");
});

test("unparseable kernel text keeps original arguments", () => {
  const args = compressArgs();
  const original = msgEntry("a", {
    role: "assistant",
    content: [{ type: "toolCall", id: "tc1", name: "compress", arguments: args }],
    ...assistantMeta(),
  }).message;
  const originalById = new Map([["a", original]]);
  const coreOut: CoreMessage[] = [
    { id: "a", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "tc1", text: "no json here" },
  ];

  const out = coreOutToAgentMessages(coreOut, originalById, []);
  assert.equal(callsOf(out[0])[0]!.arguments, args, "fail-safe: original args kept");
});

test("tag-prefixed kernel text still syncs (first-{ scan, prefix dropped from arguments)", () => {
  const original = msgEntry("a", {
    role: "assistant",
    content: [{ type: "toolCall", id: "tc1", name: "compress", arguments: compressArgs() }],
    ...assistantMeta(),
  }).message;
  const originalById = new Map([["a", original]]);
  const coreOut: CoreMessage[] = [
    { id: "a", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "tc1", text: acpRef("m00009") + "\n" + kernelStubbedText() },
  ];

  const out = coreOutToAgentMessages(coreOut, originalById, [blockFor("tc1")]);
  const call = callsOf(out[0])[0]!;
  const content = (call.arguments as { content: unknown[] }).content;
  assert.equal(content.length, 1, "JSON after tag prefix synced");
  assert.equal((content[0] as { summary: string }).summary, MARKER);
});

test("tool-result cores must not overwrite call-args in multi-call reconstruction (#440)", () => {
  const bashArgs = { command: "ls -la" };
  const grepArgs = { pattern: "foo" };
  const original = msgEntry("a", {
    role: "assistant",
    content: [
      { type: "text", text: "Running tools" },
      { type: "toolCall", id: "tcA", name: "bash", arguments: bashArgs },
      { type: "toolCall", id: "tcB", name: "grep", arguments: grepArgs },
    ],
    ...assistantMeta(),
  }).message;
  const originalById = new Map([["a", original]]);
  const coreOut: CoreMessage[] = [
    { id: "a#tcA", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "tcA", text: JSON.stringify(bashArgs) },
    { id: "a#tcB", role: "assistant", contentType: "tool-call", toolName: "grep", toolCallId: "tcB", text: JSON.stringify(grepArgs) },
    // Tool-results share the same toolCallIds and carry JSON-object outputs.
    { id: "rA", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "tcA", text: JSON.stringify({ total: 5, files: ["a.txt"] }) },
    { id: "rB", role: "tool", contentType: "tool-result", toolName: "grep", toolCallId: "tcB", text: JSON.stringify({ matches: ["line42: foo"] }) },
  ];

  const out = coreOutToAgentMessages(coreOut, originalById, []);
  const calls = callsOf(out[0]);
  const bash = calls.find((c) => c.name === "bash")!;
  const grep = calls.find((c) => c.name === "grep")!;
  assert.deepEqual(bash.arguments, bashArgs, "bash args must not be replaced by its result output");
  assert.deepEqual(grep.arguments, grepArgs, "grep args must not be replaced by its result output");
});

function singleCall(name: string, args: unknown, kernelText: string, blocks: CompressionBlock[] = [blockFor("tc1")]): unknown {
  const original = msgEntry("a", {
    role: "assistant",
    content: [{ type: "toolCall", id: "tc1", name, arguments: args }],
    ...assistantMeta(),
  }).message;
  const coreOut: CoreMessage[] = [
    { id: "a", role: "assistant", contentType: "tool-call", toolName: name, toolCallId: "tc1", text: kernelText },
  ];
  return callsOf(coreOutToAgentMessages(coreOut, new Map([["a", original]]), blocks)[0])[0]!.arguments;
}

test("write call whose string content is a pretty JSON array keeps its exact arguments", () => {
  const args = { path: "data.json", content: "[\n  {\"a\": 1},\n  2\n]\n" };
  assert.equal(singleCall("write", args, JSON.stringify(args)), args);
});

test("compress call with pretty string content and no stub keeps its exact arguments", () => {
  const args = { content: JSON.stringify([{ startId: "m00001", endId: "m00009", summary: "short" }], null, 2) };
  assert.equal(singleCall("compress", args, JSON.stringify(args)), args);
});

test("uncut summary of at most 200 chars that ends in an ellipsis is not marked", () => {
  const summary = "S".repeat(150) + "\u2026";
  const args = { content: [{ startId: "m00001", endId: "m00009", summary }] };
  assert.equal(singleCall("compress", args, JSON.stringify(args)), args);
});

test("cut-off summary without an active block for its range renders the inactive marker", () => {
  const args = singleCall("compress", compressArgs(), kernelStubbedText(), [{ ...blockFor("tc1"), active: false }]);
  assert.equal((args as { content: Array<{ summary: string }> }).content[0]!.summary, INACTIVE_SUMMARY_MARKER);
});

function summariesOf(args: unknown): string[] {
  return (args as { content: Array<{ summary: string }> }).content.map((e) => e.summary);
}

test("ranges written with startRef/endRef keys get the stored-summary marker", () => {
  const args = { content: [{ startRef: "m00001", endRef: "m00009", summary: LONG_SUMMARY }] };
  const kernelText = JSON.stringify({ content: [{ startRef: "m00001", endRef: "m00009", summary: STUB_SUMMARY }] });
  assert.deepEqual(summariesOf(singleCall("compress", args, kernelText)), [MARKER_TEXT]);
});

test("empty startRef falls back to startId, as the kernel's stringOr does", () => {
  const args = { content: [{ startRef: "", startId: "m00001", endId: "m00009", summary: LONG_SUMMARY }] };
  const kernelText = JSON.stringify({ content: [{ startRef: "", startId: "m00001", endId: "m00009", summary: STUB_SUMMARY }] });
  assert.deepEqual(summariesOf(singleCall("compress", args, kernelText)), [MARKER_TEXT]);
});

test("marker counts the stored block summary of each range, not the raw argument", () => {
  const args = {
    content: [
      { startId: "m00001", endId: "m00009", summary: LONG_SUMMARY },
      { startId: "m00010", endId: "m00019", summary: "T".repeat(900) },
    ],
  };
  const kernelText = JSON.stringify({
    content: [
      { startId: "m00001", endId: "m00009", summary: STUB_SUMMARY },
      { startId: "m00010", endId: "m00019", summary: "T".repeat(199) + "\u2026" },
    ],
  });
  const blocks = [
    { ...blockFor("tc1"), summary: "R".repeat(450) },
    { ...blockFor("tc1"), blockId: "b2", summary: "U".repeat(300), startRef: "m00010", endRef: "m00019" },
  ];
  assert.deepEqual(summariesOf(singleCall("compress", args, kernelText, blocks)), [
    "[summary stored · 450 chars · full text in block b1 summary; decompress b1]",
    "[summary stored · 300 chars · full text in block b2 summary; decompress b2]",
  ]);
});

test("cut-off summary of a call that made no block renders the inactive marker", () => {
  const args = singleCall("compress", compressArgs(), kernelStubbedText(), []);
  assert.deepEqual(summariesOf(args), [INACTIVE_SUMMARY_MARKER]);
});

test("failed call retried with the same summary names the retry's block as same text, not as a refold", () => {
  const args = singleCall("compress", compressArgs(), kernelStubbedText(), [blockFor("tc2")]);
  assert.deepEqual(summariesOf(args), ["[summary stored · 600 chars · same text as block b1 · full text in block b1 summary; decompress b1]"]);
});

test("refold call whose summary a later refold replaced renders the inactive marker", () => {
  const args = singleCall("compress", compressArgs(), kernelStubbedText(), [{ ...blockFor("tc0"), summary: "R".repeat(700) }]);
  assert.deepEqual(summariesOf(args), [INACTIVE_SUMMARY_MARKER]);
});

test("startRef-keyed multi-range call marks the range whose block is no longer active", () => {
  const args = {
    content: [
      { startRef: "m00001", endRef: "m00009", summary: LONG_SUMMARY },
      { startRef: "m00010", endRef: "m00019", summary: "T".repeat(900) },
    ],
  };
  const kernelText = JSON.stringify({
    content: [
      { startRef: "m00001", endRef: "m00009", summary: STUB_SUMMARY },
      { startRef: "m00010", endRef: "m00019", summary: "T".repeat(199) + "\u2026" },
    ],
  });
  const blocks = [blockFor("tc1"), { ...blockFor("tc1"), blockId: "b2", summary: "T".repeat(900), startRef: "m00010", endRef: "m00019", active: false }];
  assert.deepEqual(summariesOf(singleCall("compress", args, kernelText, blocks)), [MARKER_TEXT, INACTIVE_SUMMARY_MARKER]);
});
