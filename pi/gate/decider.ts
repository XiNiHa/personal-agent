import type {
  ExtensionContext,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import * as v from "valibot";
import { parse } from "../../tools/lib/parse.ts";
import type { Rule } from "../judge.ts";

export type Args = Record<string, unknown>;

export type Call = {
  name: string;
  id: string;
  // "" for a tool that is not the host's.
  hostTool: string;
  input: unknown;
  ctx: ExtensionContext;
};

const argsRecord = v.custom<Args>(
  (value) => typeof value === "object" && value !== null && !Array.isArray(value),
);

export function record(input: unknown): Args {
  return parse(argsRecord, input, "arguments");
}

export type Claim = {
  // Without a rule the judge decides.
  rule?: Rule;
  // Keeps the rule's text for the card's reason line and the audit entry.
  audited?: boolean;
  card?: (ask: (body: string) => Promise<boolean>) => Promise<boolean>;
  // Runs once the call has been allowed or approved: the arguments to run it with instead, or why
  // it is blocked after all.
  prepare?: () => Promise<{ input: Args } | { block: string } | void>;
  // Asked just before the call is let through: why it has to be blocked after all.
  changed?: () => string | undefined;
  allowed?: (id: string, input: unknown) => void;
};

// The first decider to claim a call settles it and no other runs, so what a decider throws
// blocks only a call of its own family.
export type Tool = Pick<Call, "name" | "hostTool">;

export type Decider = {
  family: string;
  claims(tool: Tool): boolean;
  // Called before the gate first yields, so the decision is made on the state the call arrived in.
  decide(call: Call): Claim | Promise<Claim>;
  // What it returns replaces the result the model sees.
  observe?(
    result: ToolResultEvent,
    tool: Tool,
  ): ToolResultEventResult | void | Promise<ToolResultEventResult | void>;
};

export function claimant(deciders: Decider[], tool: Tool) {
  return deciders.find((decider) => decider.claims(tool));
}
