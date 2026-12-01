// SPDX-License-Identifier: Apache-2.0

/**
 * Hand-rolled argument parser per CreateCLI Tier 1 — zero CLI-framework deps.
 * Tight surface: parses `bbta <command> [positional...] [--flag] [--key value]`.
 */

export interface ParsedArgs {
  readonly command: string | undefined;
  readonly positional: readonly string[];
  readonly flags: Readonly<Record<string, true>>;
  readonly options: Readonly<Record<string, string>>;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, true> = {};
  const options: Record<string, string> = {};
  let command: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === undefined) continue;
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && !isKnownFlag(key)) {
        options[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      flags[tok.slice(1)] = true;
      continue;
    }
    if (command === undefined) {
      command = tok;
    } else {
      positional.push(tok);
    }
  }

  return { command, positional, flags, options };
}

const KNOWN_FLAGS = new Set([
  "help", "h",
  "version", "v",
  "json",
  "force",
  "prod-confirm",
  "no-oracles",
  "raw",
  // Iter 32 — bbta inconsistency CI-gating opt-out.
  "report-only",
  // Iter 34 — bbta inconsistency DefectLog emit. Orthogonal to --report-only.
  "emit",
  // Iter 38 — bbta schedule install render-without-side-effects.
  "dry-run",
  // Iter 45 — bbta auth bot-gated <slug> --clear (remove the bot-gated marker).
  "clear",
]);

function isKnownFlag(key: string): boolean {
  return KNOWN_FLAGS.has(key);
}

export const COMMANDS = [
  "init",
  "probe",
  "explore",
  "regress",
  "defects",
  "replay",
  "map",
  "coverage",
  "policy",
  "flows",
  "notify",
  // Iter 26: health probe — detects gotcha #2 (Interceptor TT degradation)
  // fail-fast via cheap eval canary. Standalone command AND auto-pre-flight
  // inside `bbta explore`.
  "doctor",
  // Iter 29: cross-state inconsistency oracle — reads dead-end (iter-28)
  // verdicts across all attempts in SiteMap, emits InconsistencyFinding when
  // an element has BOTH ok and n/a verdicts with enough evidence on each
  // side. Report-only at v1; iter-30+ integrates with DefectLog.
  "inconsistency",
  // Iter 38: one scheduled watch pass — doctor → auth probe → explore →
  // inconsistency(emit) → alert-on-nonzero → WatchLog append. The unit the
  // scheduler invokes.
  "watch",
  // Iter 38: scheduler registration (install/uninstall/status). launchd on
  // macOS; cross-platform impls land behind the same Scheduler interface.
  "schedule",
  // Iter 39: credential management for watch auto-login (set/status/remove).
  // Secrets live in the OS credential store (Keychain on macOS); `set`
  // collects the password via security's own hidden prompt.
  "auth",
] as const;

export type Command = typeof COMMANDS[number];

export function isCommand(s: string | undefined): s is Command {
  return s !== undefined && (COMMANDS as readonly string[]).includes(s);
}
