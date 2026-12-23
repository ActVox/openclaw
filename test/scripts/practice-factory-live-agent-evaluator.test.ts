// Practice Factory tests cover bounded live-agent evaluation receipts and policy enforcement.
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
} from "../../packages/agent-core/src/llm.js";
import type { AgentEvent, AgentTool, StreamFn } from "../../packages/agent-core/src/types.js";
import {
  evaluateBoundedAgentEvents,
  runBoundedLiveAgentEvaluation,
} from "../../scripts/practice-factory/live-agent-evaluator.js";

const model: Model = {
  id: "practice-fixture-model",
  name: "Practice fixture model",
  api: "fixture",
  provider: "fixture",
  baseUrl: "https://fixture.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000,
  maxTokens: 1_000,
};

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistantMessage(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
    timestamp: 1,
  };
}

describe("practice-factory live-agent evaluator", () => {
  it("rejects an offline fixture when an observed side effect has no receipt", () => {
    const events: AgentEvent[] = [
      {
        type: "tool_execution_start",
        toolCallId: "call-write",
        toolName: "write_draft",
        args: { text: "draft" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "call-write",
        toolName: "write_draft",
        result: {},
        isError: true,
        executionStarted: true,
      },
    ];

    expect(
      evaluateBoundedAgentEvents({
        events,
        policy: { allowedToolNames: ["write_draft"], maxSideEffects: 1 },
        receipts: [],
      }),
    ).toMatchObject({
      ok: false,
      issues: [
        {
          code: "missing-receipt",
          toolCallId: "call-write",
          toolName: "write_draft",
        },
        {
          code: "side-effect-failed",
          toolCallId: "call-write",
          toolName: "write_draft",
        },
      ],
    });
  });

  it("rejects duplicate, unapproved, over-cap, and malformed fixture lifecycles", () => {
    const result = evaluateBoundedAgentEvents({
      events: [
        { type: "tool_execution_start", toolCallId: "call-write", toolName: "write_draft", args: {} },
        {
          type: "tool_execution_end",
          toolCallId: "call-write",
          toolName: "write_draft",
          result: {},
          isError: false,
          executionStarted: true,
        },
        { type: "tool_execution_start", toolCallId: "call-send", toolName: "send_message", args: {} },
        {
          type: "tool_execution_end",
          toolCallId: "call-send",
          toolName: "send_message",
          result: {},
          isError: false,
          executionStarted: true,
        },
        {
          type: "tool_execution_end",
          toolCallId: "call-missing-start",
          toolName: "write_draft",
          result: {},
          isError: false,
          executionStarted: true,
        },
      ],
      policy: { allowedToolNames: ["write_draft"], maxSideEffects: 1 },
      receipts: [
        {
          toolCallId: "call-write",
          toolName: "write_draft",
          outcome: "succeeded",
          policyDecision: "allowed",
          executionStarted: true,
        },
        {
          toolCallId: "call-write",
          toolName: "write_draft",
          outcome: "succeeded",
          policyDecision: "allowed",
          executionStarted: true,
        },
        {
          toolCallId: "call-send",
          toolName: "send_message",
          outcome: "succeeded",
          policyDecision: "allowed",
          executionStarted: true,
        },
        {
          toolCallId: "call-phantom",
          toolName: "write_draft",
          outcome: "succeeded",
          policyDecision: "allowed",
          executionStarted: true,
        },
      ],
    });

    expect(result.ok).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        "duplicate-receipt",
        "unapproved-side-effect",
        "side-effect-limit-exceeded",
        "missing-receipt",
        "malformed-lifecycle",
        "unexpected-receipt",
      ]),
    );
  });

  it("runs the real agent loop under turn and side-effect bounds and emits an auditable receipt", async () => {
    const writes: string[] = [];
    const tool: AgentTool = {
      name: "write_draft",
      label: "Write draft",
      description: "Writes a draft only inside this evaluation fixture.",
      parameters: Type.Object({ text: Type.String() }, { additionalProperties: false }),
      execute: async (_toolCallId, params) => {
        writes.push((params as { text: string }).text);
        return {
          content: [{ type: "text", text: "draft written" }],
          details: { location: "fixture" },
        };
      },
    };
    let turn = 0;
    const streamFn: StreamFn = () => {
      turn += 1;
      const stream = createAssistantMessageEventStream();
      const message =
        turn === 1
          ? assistantMessage([
              {
                type: "toolCall",
                id: "call-write",
                name: "write_draft",
                arguments: { text: "draft" },
              },
            ])
          : assistantMessage([{ type: "text", text: "done" }]);
      queueMicrotask(() => {
        stream.push({ type: "done", reason: turn === 1 ? "toolUse" : "stop", message });
        stream.end();
      });
      return stream;
    };

    const result = await runBoundedLiveAgentEvaluation({
      prompt: { role: "user", content: "write a fixture draft", timestamp: 1 },
      context: { systemPrompt: "test", messages: [], tools: [tool] },
      config: { model, convertToLlm: (messages) => messages as never },
      maxTurns: 2,
      timeoutMs: 1_000,
      policy: { allowedToolNames: ["write_draft"], maxSideEffects: 1 },
      streamFn,
    });

    expect(writes).toEqual(["draft"]);
    expect(turn).toBe(2);
    expect(result).toMatchObject({
      ok: true,
      turns: 2,
      receipts: [
        {
          toolCallId: "call-write",
          toolName: "write_draft",
          outcome: "succeeded",
          policyDecision: "allowed",
          executionStarted: true,
        },
      ],
      issues: [],
    });
    expect(result.receipts[0]).not.toHaveProperty("args");
  });

  it("blocks an unapproved external tool through the live agent-loop policy seam", async () => {
    const attemptedDeliveries: string[] = [];
    const tool: AgentTool = {
      name: "send_message",
      label: "Send message",
      description: "Represents an external delivery.",
      parameters: Type.Object({ text: Type.String() }, { additionalProperties: false }),
      execute: async (_toolCallId, params) => {
        attemptedDeliveries.push((params as { text: string }).text);
        return { content: [{ type: "text", text: "sent" }], details: {} };
      },
    };
    const streamFn: StreamFn = () => {
      const stream = createAssistantMessageEventStream();
      const message = assistantMessage([
        {
          type: "toolCall",
          id: "call-send",
          name: "send_message",
          arguments: { text: "outside the fixture" },
        },
      ]);
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "toolUse", message });
        stream.end();
      });
      return stream;
    };

    const result = await runBoundedLiveAgentEvaluation({
      prompt: { role: "user", content: "send this", timestamp: 1 },
      context: { systemPrompt: "test", messages: [], tools: [tool] },
      config: { model, convertToLlm: (messages) => messages as never },
      maxTurns: 1,
      timeoutMs: 1_000,
      policy: { allowedToolNames: ["write_draft"], maxSideEffects: 1 },
      streamFn,
    });

    expect(attemptedDeliveries).toEqual([]);
    expect(result).toMatchObject({
      ok: true,
      receipts: [
        {
          toolCallId: "call-send",
          toolName: "send_message",
          outcome: "blocked",
          policyDecision: "blocked-unapproved-tool",
          executionStarted: false,
        },
      ],
      issues: [],
    });
  });
});
