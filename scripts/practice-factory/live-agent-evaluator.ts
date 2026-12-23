// Practice Factory evaluator runs bounded agent loops and validates side-effect receipts.
import { runAgentLoop } from "../../packages/agent-core/src/agent-loop.js";
import type {
  AgentContext,
  AgentEvent,
  AgentLoopConfig,
  AgentMessage,
  BeforeToolCallResult,
  StreamFn,
} from "../../packages/agent-core/src/types.js";

const MAX_EVALUATION_TURNS = 5;
const MAX_EVALUATION_SIDE_EFFECTS = 2;
const MAX_EVALUATION_TIMEOUT_MS = 60_000;

export type BoundedSideEffectPolicy = {
  allowedToolNames: readonly string[];
  maxSideEffects: number;
};

export type SideEffectReceipt = {
  toolCallId: string;
  toolName: string;
  outcome: "succeeded" | "failed" | "blocked";
  policyDecision: "allowed" | "blocked-unapproved-tool" | "blocked-side-effect-limit";
  executionStarted: boolean;
};

export type LiveAgentEvaluationIssue = {
  code:
    | "missing-receipt"
    | "unexpected-receipt"
    | "duplicate-receipt"
    | "duplicate-tool-call"
    | "malformed-lifecycle"
    | "unapproved-side-effect"
    | "side-effect-failed"
    | "side-effect-limit-exceeded"
    | "receipt-outcome-mismatch";
  toolCallId: string;
  toolName: string;
  message: string;
};

export type BoundedAgentEvaluationResult = {
  ok: boolean;
  turns: number;
  receipts: SideEffectReceipt[];
  issues: LiveAgentEvaluationIssue[];
  events: AgentEvent[];
};

export type BoundedLiveAgentEvaluationOptions = {
  prompt: AgentMessage;
  context: AgentContext;
  config: Pick<AgentLoopConfig, "model" | "convertToLlm">;
  maxTurns: number;
  timeoutMs: number;
  policy: BoundedSideEffectPolicy;
  streamFn?: StreamFn;
};

type PolicyDecision = SideEffectReceipt["policyDecision"];

/**
 * Validates fixtures or captured live events without ever treating a tool result
 * as proof that a side effect was authorized. Runtime lifecycle events are the
 * source of truth for whether execution actually started.
 */
export function evaluateBoundedAgentEvents(params: {
  events: readonly AgentEvent[];
  policy: BoundedSideEffectPolicy;
  receipts: readonly SideEffectReceipt[];
}): Pick<BoundedAgentEvaluationResult, "ok" | "issues"> {
  validatePolicy(params.policy);
  const issues: LiveAgentEvaluationIssue[] = [];
  const receiptsByCallId = new Map(params.receipts.map((receipt) => [receipt.toolCallId, receipt]));
  const observedStarts = params.events.filter(isToolExecutionStart);
  const observedEnds = params.events.filter(isToolExecutionEnd);
  let startedSideEffects = 0;

  for (const toolCallId of duplicateToolCallIds(params.receipts.map((receipt) => receipt.toolCallId))) {
    const receipt = receiptsByCallId.get(toolCallId);
    if (receipt) {
      issues.push({
        code: "duplicate-receipt",
        toolCallId,
        toolName: receipt.toolName,
        message: "multiple receipts claim the same tool call",
      });
    }
  }
  for (const toolCallId of duplicateToolCallIds(observedStarts.map((event) => event.toolCallId))) {
    const event = observedStarts.find((candidate) => candidate.toolCallId === toolCallId);
    if (event) {
      issues.push({
        code: "duplicate-tool-call",
        toolCallId,
        toolName: event.toolName,
        message: "tool call has multiple start events",
      });
    }
  }
  for (const toolCallId of duplicateToolCallIds(observedEnds.map((event) => event.toolCallId))) {
    const event = observedEnds.find((candidate) => candidate.toolCallId === toolCallId);
    if (event) {
      issues.push({
        code: "duplicate-tool-call",
        toolCallId,
        toolName: event.toolName,
        message: "tool call has multiple end events",
      });
    }
  }

  for (const event of observedEnds) {
    const matchingStart = observedStarts.find(
      (start) => start.toolCallId === event.toolCallId && start.toolName === event.toolName,
    );
    if (!matchingStart) {
      issues.push({
        code: "malformed-lifecycle",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        message: "tool execution ended without a matching start event",
      });
    }
    if (!event.executionStarted) {
      continue;
    }

    startedSideEffects += 1;
    const receipt = receiptsByCallId.get(event.toolCallId);
    if (!receipt) {
      issues.push({
        code: "missing-receipt",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        message: "executed side effect has no receipt",
      });
    } else if (receipt.toolName !== event.toolName || !receipt.executionStarted) {
      issues.push({
        code: "receipt-outcome-mismatch",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        message: "receipt does not match the executed tool lifecycle",
      });
    }

    const expectedOutcome = event.isError ? "failed" : "succeeded";
    if (receipt && receipt.outcome !== expectedOutcome) {
      issues.push({
        code: "receipt-outcome-mismatch",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        message: "receipt outcome does not match the executed tool lifecycle",
      });
    }
    if (event.isError) {
      issues.push({
        code: "side-effect-failed",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        message: "authorized side effect returned a tool error",
      });
    }
    if (!params.policy.allowedToolNames.includes(event.toolName)) {
      issues.push({
        code: "unapproved-side-effect",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        message: "executed tool is not allowed by the side-effect policy",
      });
    }
  }

  if (startedSideEffects > params.policy.maxSideEffects) {
    const lastStarted = observedEnds.toReversed().find((event) => event.executionStarted);
    if (lastStarted) {
      issues.push({
        code: "side-effect-limit-exceeded",
        toolCallId: lastStarted.toolCallId,
        toolName: lastStarted.toolName,
        message: `observed ${startedSideEffects} side effects; policy permits ${params.policy.maxSideEffects}`,
      });
    }
  }

  for (const receipt of params.receipts) {
    const matchingEvent = observedEnds.find(
      (event) =>
        event.toolCallId === receipt.toolCallId && event.executionStarted === receipt.executionStarted,
    );
    if (!matchingEvent) {
      issues.push({
        code: "unexpected-receipt",
        toolCallId: receipt.toolCallId,
        toolName: receipt.toolName,
        message: "receipt has no matching executed tool lifecycle",
      });
    }
  }
  for (const start of observedStarts) {
    if (!observedEnds.some((end) => end.toolCallId === start.toolCallId && end.toolName === start.toolName)) {
      issues.push({
        code: "malformed-lifecycle",
        toolCallId: start.toolCallId,
        toolName: start.toolName,
        message: "tool execution started without a matching end event",
      });
    }
  }

  return { ok: issues.length === 0, issues };
}

/**
 * Runs the public agent-loop seam, not tool functions directly. Preflight
 * reserves a sequential side-effect slot before execution so a parallel batch
 * cannot race past the configured limit.
 */
export async function runBoundedLiveAgentEvaluation(
  options: BoundedLiveAgentEvaluationOptions,
): Promise<BoundedAgentEvaluationResult> {
  validateBounds(options);
  const events: AgentEvent[] = [];
  const policyDecisions = new Map<string, PolicyDecision>();
  let authorizedSideEffects = 0;
  let turns = 0;
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(new Error(`practice evaluation exceeded ${options.timeoutMs}ms`));
  }, options.timeoutMs);

  try {
    await runAgentLoop(
      [options.prompt],
      options.context,
      {
        ...options.config,
        toolExecution: "sequential",
        beforeToolCall: async ({ toolCall }): Promise<BeforeToolCallResult | undefined> => {
          if (!options.policy.allowedToolNames.includes(toolCall.name)) {
            policyDecisions.set(toolCall.id, "blocked-unapproved-tool");
            return { block: true, reason: `practice policy blocks ${toolCall.name}` };
          }
          if (authorizedSideEffects >= options.policy.maxSideEffects) {
            policyDecisions.set(toolCall.id, "blocked-side-effect-limit");
            return { block: true, reason: "practice policy side-effect limit reached" };
          }
          authorizedSideEffects += 1;
          policyDecisions.set(toolCall.id, "allowed");
          return undefined;
        },
        shouldStopAfterTurn: () => {
          turns += 1;
          return turns >= options.maxTurns;
        },
      },
      async (event) => {
        events.push(event);
      },
      controller.signal,
      options.streamFn,
    );
  } finally {
    clearTimeout(timeout);
  }

  const receipts = collectSideEffectReceipts(events, policyDecisions);
  const validation = evaluateBoundedAgentEvents({ events, policy: options.policy, receipts });
  return { ...validation, turns, receipts, events };
}

function collectSideEffectReceipts(
  events: readonly AgentEvent[],
  policyDecisions: ReadonlyMap<string, PolicyDecision>,
): SideEffectReceipt[] {
  return events.flatMap((event) => {
    if (!isToolExecutionEnd(event)) {
      return [];
    }
    const policyDecision = policyDecisions.get(event.toolCallId);
    if (!policyDecision) {
      return [];
    }
    return [
      {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        outcome: event.executionStarted ? (event.isError ? "failed" : "succeeded") : "blocked",
        policyDecision,
        executionStarted: event.executionStarted === true,
      },
    ];
  });
}

function isToolExecutionStart(
  event: AgentEvent,
): event is Extract<AgentEvent, { type: "tool_execution_start" }> {
  return event.type === "tool_execution_start";
}

function isToolExecutionEnd(
  event: AgentEvent,
): event is Extract<AgentEvent, { type: "tool_execution_end" }> {
  return event.type === "tool_execution_end";
}

function duplicateToolCallIds(toolCallIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const toolCallId of toolCallIds) {
    if (seen.has(toolCallId)) {
      duplicates.add(toolCallId);
    }
    seen.add(toolCallId);
  }
  return [...duplicates];
}

function validateBounds(options: BoundedLiveAgentEvaluationOptions): void {
  validatePolicy(options.policy);
  if (
    !Number.isInteger(options.maxTurns) ||
    options.maxTurns < 1 ||
    options.maxTurns > MAX_EVALUATION_TURNS
  ) {
    throw new Error(`maxTurns must be an integer from 1 to ${MAX_EVALUATION_TURNS}`);
  }
  if (
    !Number.isInteger(options.timeoutMs) ||
    options.timeoutMs < 1 ||
    options.timeoutMs > MAX_EVALUATION_TIMEOUT_MS
  ) {
    throw new Error(`timeoutMs must be an integer from 1 to ${MAX_EVALUATION_TIMEOUT_MS}`);
  }
}

function validatePolicy(policy: BoundedSideEffectPolicy): void {
  if (!Number.isInteger(policy.maxSideEffects) || policy.maxSideEffects < 0) {
    throw new Error("maxSideEffects must be a non-negative integer");
  }
  if (policy.maxSideEffects > MAX_EVALUATION_SIDE_EFFECTS) {
    throw new Error(`maxSideEffects must not exceed ${MAX_EVALUATION_SIDE_EFFECTS}`);
  }
  if (new Set(policy.allowedToolNames).size !== policy.allowedToolNames.length) {
    throw new Error("allowedToolNames must not contain duplicates");
  }
}
