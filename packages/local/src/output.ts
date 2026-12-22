// SPDX-License-Identifier: Apache-2.0
// What a hook may answer: nothing, a refusal, or something for Claude to read.
// There is no way to say "allow": Crewlatch never approves a tool call.

type Speaking =
  "PreToolUse" | "PostToolUse" | "PostToolBatch" | "SessionStart" | "UserPromptSubmit" | "Stop";

export type HookOutput =
  | Record<string, never>
  | {
      hookSpecificOutput:
        | {
            hookEventName: "PreToolUse";
            permissionDecision: "deny";
            permissionDecisionReason: string;
          }
        | { hookEventName: Speaking; additionalContext: string };
    };

export const nothing = (): HookOutput => ({});
export const deny = (reason: string): HookOutput => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
});
export const tell = (hookEventName: Speaking, additionalContext: string): HookOutput => ({
  hookSpecificOutput: { hookEventName, additionalContext },
});
/** What an answer gives Claude to read, if anything. */
export const contextOf = (o: HookOutput): string | null => {
  const h = o.hookSpecificOutput;
  return h !== undefined && "additionalContext" in h ? h.additionalContext : null;
};
