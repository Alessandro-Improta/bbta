#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs, isCommand } from "../src/cli/argparse.ts";
import { initVault } from "../src/vault/init.ts";
import { slugify } from "../src/vault/paths.ts";
import { probe } from "../src/drivers/probe.ts";
import { InterceptorDriver } from "../src/drivers/InterceptorDriver.ts";
import { listDefects, listDefectsGrouped } from "../src/oracles/index.ts";
import { explore } from "../src/modes/explore.ts";
import { regress } from "../src/modes/regress.ts";
import { computeCoverage } from "../src/coverage/coverage.ts";
import { resolveVaultPaths } from "../src/vault/paths.ts";
import * as siteMap from "../src/vault/accessors/SiteMapAccessor.ts";
import { detectInconsistency, emitInconsistencyDefects, isDefectWorthy } from "../src/oracles/inconsistencyOracle.ts";
import {
  runDoctor,
  detectInterceptorBinary,
  defaultCanary,
  defaultTabsCanary,
  defaultProbeTabCanary,
  formatReport,
  HEALTHY as DOCTOR_HEALTHY,
} from "../src/health/doctor.ts";
import { runWatch, WATCH_EXIT_CODES, type WatchLogEntry } from "../src/schedule/watch.ts";
import { defaultWatchDeps } from "../src/schedule/defaults.ts";
import { schedulerForPlatform, type ScheduleSpec } from "../src/schedule/Scheduler.ts";
import { credentialStoreForPlatform } from "../src/auth/keychain.ts";
import { fileAuthBreaker } from "../src/auth/breaker.ts";
import { fileBotGatedMarker } from "../src/auth/botGated.ts";
import { deriveAuthProbeStatus, formatAuthProbeStatus } from "../src/auth/sessionStatus.ts";
import { resolveSlackWebhook } from "../src/notify/resolve.ts";
import { slackCredentialSlug } from "../src/notify/slack.ts";

const VERSION = "0.0.0-m8-iter34";

/** Best-effort read of every WatchLog entry (append order = chronological). Corrupt/missing → []. */
async function readWatchLogEntries(root: string): Promise<WatchLogEntry[]> {
  try {
    const raw = await readFile(join(root, "WatchLog.jsonl"), "utf8");
    return raw
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => {
        try {
          return JSON.parse(l) as WatchLogEntry;
        } catch {
          return null;
        }
      })
      .filter((e): e is WatchLogEntry => e !== null);
  } catch {
    return [];
  }
}

function help(): void {
  const lines: readonly string[] = [
    `bbta v${VERSION} — black-box UX testing agent (M7: + Bar A part 1: plant-detect-replay)`,
    ``,
    `Usage:`,
    `  bbta init     <app-name> <base-url>       Initialize a new app vault`,
    `  bbta probe    <url> --vault <slug>        Probe one URL; run oracles; report defects`,
    `  bbta explore  <slug>                      BFS-crawl the app; run oracles per step`,
    `  bbta regress  <slug>                      Re-run all approved flows; detect drift + defects`,
    `  bbta replay   <defect-id-prefix>          Open the URL where a defect fired`,
    `  bbta coverage <slug>                      States-visited + novel-rate trend + saturation`,
    `  bbta map      <slug>                      Render the discovered SiteMap as ASCII`,
    `  bbta defects  <slug>                      List defects (grouped by default; --raw for ungrouped)`,
    `  bbta policy   <slug>                      Manage ActionPolicy (M8)`,
    `  bbta flows    <slug>                      Manage flows (M10)`,
    `  bbta notify   <set-slack|status|remove> <slug>  Active reporting: Slack incoming-webhook (env BBTA_SLACK_WEBHOOK overrides; iter 41)`,
    `  bbta doctor                               Pre-flight health probe: catches gotcha #2 full + partial degradation`,
    `  bbta inconsistency <slug>                 Cross-state inconsistency oracle (iter 29; iter 32 adds CI-gating exit codes)`,
    `  bbta watch    <slug>                      One scheduled pass: doctor → auth probe → explore → inconsistency(emit) → alert (iter 38)`,
    `  bbta schedule <install|uninstall|status> <slug>  Manage the periodic watch job (launchd; --at HH:MM, default 03:00)`,
    `  bbta auth     <set|status|remove|bot-gated> <slug>  Watch auto-login creds (Keychain; iter 39) + bot-gated marker (skip futile synthetic login, iter 45; --clear to remove)`,
    ``,
    `Flags: --help, --version, --json, --force, --prod-confirm, --report-only, --emit (iter-34: write inconsistency defects),`,
    `       --vault <slug>, --timeout <ms>, --no-oracles, --max-pages <N>, --budget <Nm|Ns>, --raw,`,
    `       --drift-threshold <N>, --no-doctor (skip pre-flight on bbta explore)`,
    ``,
    `Status: M7 — Bar A part 1 acceptance harness lives at test/bar-a/barA.test.ts`,
    `        — plant-detect-replay loop verified end-to-end on the in-repo example app`,
    `        — captureScript now runs in page-context (--main); console-error oracle fires`,
  ];
  console.log(lines.join("\n"));
}

const parsed = parseArgs(Bun.argv.slice(2));

if (parsed.flags["version"] || parsed.flags["v"]) {
  console.log(VERSION);
  process.exit(0);
}
if (parsed.flags["help"] || parsed.flags["h"] || parsed.command === "help" || parsed.command === undefined) {
  help();
  process.exit(0);
}

const cmd = parsed.command;

if (!isCommand(cmd)) {
  console.error(`bbta: unknown command '${cmd}'. Run 'bbta --help'.`);
  process.exit(2);
}

if (cmd === "init") {
  const [appName, baseUrl] = parsed.positional;
  if (appName === undefined || baseUrl === undefined) {
    console.error(`bbta init: usage: bbta init <app-name> <base-url>`);
    process.exit(2);
  }
  const slug = slugify(appName);
  const force = parsed.flags["force"] === true;
  try {
    const result = await initVault({ slug, baseUrl, force });
    if (parsed.flags["json"]) {
      console.log(JSON.stringify({ ok: true, slug, paths: result.paths }, null, 2));
    } else {
      console.log(`✓ Created vault at ${result.paths.root}`);
      console.log(`  slug: ${slug}`);
      console.log(`  baseUrl: ${baseUrl}`);
    }
    process.exit(0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.flags["json"]) {
      console.error(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(`bbta init: ${msg}`);
    }
    process.exit(1);
  }
}

if (cmd === "probe") {
  const [url] = parsed.positional;
  const slug = parsed.options["vault"];
  if (url === undefined || slug === undefined) {
    console.error(`bbta probe: usage: bbta probe <url> --vault <slug>`);
    process.exit(2);
  }
  const timeoutOpt = parsed.options["timeout"];
  const timeoutMs = timeoutOpt !== undefined ? Number(timeoutOpt) : undefined;
  const oraclesEnabled = parsed.flags["no-oracles"] !== true;
  try {
    const driver = new InterceptorDriver();
    const probeArgs: {
      url: string;
      slug: string;
      driver: InterceptorDriver;
      timeoutMs?: number;
      runOracles: boolean;
    } = { url, slug, driver, runOracles: oraclesEnabled };
    if (timeoutMs !== undefined) probeArgs.timeoutMs = timeoutMs;
    const outcome = await probe(probeArgs);
    if (!parsed.flags["json"]) {
      // M3 limitation banner per Advisor: navigation responses are not in net log.
      // The agent will not flag a 404/500 on the URL you probed — only on XHR/fetch from the page.
      console.error("note: navigation response status is not checked (Interceptor net log captures fetch/XHR only) — known M3 limitation, M4 will address");
    }
    if (parsed.flags["json"]) {
      console.log(JSON.stringify({ ok: true, ...outcome }, null, 2));
    } else {
      console.log(`✓ Probed ${url}`);
      console.log(`  runId:        ${outcome.runId}`);
      console.log(`  artifact:     ${outcome.replayPath}`);
      console.log(`  console:      ${outcome.errorCount} error(s), ${outcome.warningCount} warning(s), ${outcome.uncaughtCount} uncaught`);
      console.log(`  defects:      ${outcome.defectCount}${oraclesEnabled ? "" : " (oracles disabled)"}`);
      if (outcome.screenshotPath !== null) {
        console.log(`  screenshot:   ${outcome.screenshotPath}`);
      }
    }
    process.exit(outcome.defectCount > 0 ? 1 : 0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.flags["json"]) {
      console.error(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(`bbta probe: ${msg}`);
    }
    process.exit(2);
  }
}

if (cmd === "defects") {
  const [slug] = parsed.positional;
  if (slug === undefined) {
    console.error(`bbta defects: usage: bbta defects <slug>`);
    process.exit(2);
  }
  const raw = parsed.flags["raw"] === true;
  try {
    if (raw) {
      const defects = await listDefects({ slug });
      if (parsed.flags["json"]) {
        console.log(JSON.stringify({ ok: true, count: defects.length, defects }, null, 2));
      } else if (defects.length === 0) {
        console.log(`No defects for '${slug}'.`);
      } else {
        console.log(`${defects.length} raw defect(s) for '${slug}' (newest first):`);
        for (const d of defects) {
          console.log(`  [${d.severity.padEnd(8)}] ${d.oracle.padEnd(18)} ${d.id.slice(-12)}  ${d.timestamp}  ${d.url}`);
          console.log(`    id: ${d.id}`);
        }
      }
    } else {
      const groups = await listDefectsGrouped({ slug });
      if (parsed.flags["json"]) {
        console.log(JSON.stringify({ ok: true, count: groups.length, groups }, null, 2));
      } else if (groups.length === 0) {
        console.log(`No defects for '${slug}'.`);
      } else {
        console.log(`${groups.length} unique defect(s) for '${slug}' (most-recent first):`);
        for (const g of groups) {
          const count = g.occurrenceCount === 1 ? "1 occurrence" : `${g.occurrenceCount} occurrences`;
          const idPrefix = g.representative.id.slice(-12);
          console.log(`  [${g.severity.padEnd(8)}] ${g.oracle.padEnd(18)} ${idPrefix.padEnd(14)} ${count.padEnd(16)} ${g.lastSeen}`);
          const repMessage = g.representative.message ?? "(no message)";
          console.log(`    ${repMessage}`);
          if (g.occurrenceCount > 1) {
            const sample = g.occurrences.slice(0, 3).map((o) => o.url).join(", ");
            const more = g.occurrences.length > 3 ? `, +${g.occurrences.length - 3} more` : "";
            console.log(`    seen on: ${sample}${more}`);
          }
        }
      }
    }
    process.exit(0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.flags["json"]) {
      console.error(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(`bbta defects: ${msg}`);
    }
    process.exit(2);
  }
}

if (cmd === "doctor") {
  // Pre-flight gotcha #2 detection.
  //   - iter-26 eval canary catches full degradation (all evals time out)
  //   - iter-27 tabs canary catches partial degradation (no managed tab for
  //     `interceptor open --reuse` to navigate, so captureScript hangs)
  // Both canaries run unconditionally; combined exit code drives CI branching.
  // iter-37: probe-tab fallback is default-on so an unmanaged focused tab no
  // longer false-flags a healthy extension as degraded. `--no-probe-tab`
  // opts out (no temporary tab created; unmanaged focus reported unverified).
  const interceptorPresent = await detectInterceptorBinary();
  const report = await runDoctor({
    canaryFn: defaultCanary,
    tabsCanaryFn: defaultTabsCanary,
    interceptorPresent,
    ...(parsed.flags["no-probe-tab"] === true ? {} : { probeTabCanaryFn: defaultProbeTabCanary }),
  });
  if (parsed.flags["json"]) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }
  process.exit(report.code);
}

if (cmd === "explore") {
  const [slug] = parsed.positional;
  if (slug === undefined) {
    console.error(`bbta explore: usage: bbta explore <slug> [--max-pages N] [--budget Nm|Ns] [--no-doctor]`);
    process.exit(2);
  }
  // Auto-pre-flight via doctor. Catches gotcha #2 in ~3s instead of letting
  // explore burn 15s on a hung captureScript install. Both canaries fire:
  //   - eval canary (iter-26): full degradation
  //   - tabs canary (iter-27): partial degradation (no managed tab for --reuse)
  // Opt-out via `--no-doctor` for offline-mock testing.
  // iter-37: probe-tab fallback default-on (see doctor command); without it a
  // scheduled off-hours explore (iter-38 consumer) would false-fail whenever
  // the user's last-focused tab isn't managed — which is the common case.
  if (parsed.flags["no-doctor"] !== true) {
    const interceptorPresent = await detectInterceptorBinary();
    const report = await runDoctor({
      canaryFn: defaultCanary,
      tabsCanaryFn: defaultTabsCanary,
      interceptorPresent,
      ...(parsed.flags["no-probe-tab"] === true ? {} : { probeTabCanaryFn: defaultProbeTabCanary }),
    });
    if (report.code !== DOCTOR_HEALTHY) {
      if (parsed.flags["json"]) {
        console.error(JSON.stringify({ ok: false, error: "pre-flight doctor failed", doctor: report }, null, 2));
      } else {
        console.error(formatReport(report));
        console.error("");
        console.error("bbta explore aborted — fix the issue above and re-run, or pass --no-doctor to bypass.");
      }
      process.exit(report.code);
    }
  }
  const maxPagesOpt = parsed.options["max-pages"];
  const budgetOpt = parsed.options["budget"];
  const maxPages = maxPagesOpt !== undefined ? Number(maxPagesOpt) : undefined;
  const budgetMs = parseBudget(budgetOpt);
  // Iter 19+: surface the existing `exercise` toggle on the CLI. Default is
  // exercise-on; `--no-exercise` flips it for strict read-only stress tests.
  const exerciseEnabled = parsed.flags["no-exercise"] !== true;
  try {
    const driver = new InterceptorDriver();
    const exploreArgs: {
      slug: string;
      driver: InterceptorDriver;
      maxPages?: number;
      budgetMs?: number;
      exercise?: boolean;
    } = { slug, driver, exercise: exerciseEnabled };
    if (maxPages !== undefined) exploreArgs.maxPages = maxPages;
    if (budgetMs !== undefined) exploreArgs.budgetMs = budgetMs;
    const outcome = await explore(exploreArgs);
    if (parsed.flags["json"]) {
      console.log(JSON.stringify({ ok: true, ...outcome }, null, 2));
    } else {
      console.log(`✓ Explored '${slug}'`);
      console.log(`  runId:        ${outcome.runId}`);
      console.log(`  pages:        ${outcome.pagesVisited}`);
      console.log(`  states:       ${outcome.statesDiscovered} (novel-rate ${outcome.novelStateRate.toFixed(2)})`);
      console.log(`  defects:      ${outcome.defectsFound}`);
      console.log(`  stop-reason:  ${outcome.stopReason}`);
      console.log(`  elapsed:      ${outcome.elapsedMs}ms`);
    }
    process.exit(outcome.defectsFound > 0 ? 1 : 0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.flags["json"]) {
      console.error(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(`bbta explore: ${msg}`);
    }
    process.exit(2);
  }
}

if (cmd === "map") {
  const [slug] = parsed.positional;
  if (slug === undefined) {
    console.error(`bbta map: usage: bbta map <slug>`);
    process.exit(2);
  }
  try {
    const paths = resolveVaultPaths(slug);
    const map = await siteMap.read(paths.siteMap);
    const states = map.states as Record<string, { url?: string; title?: string; discoveredAt?: string; lastSeen?: string }>;
    const entries = Object.entries(states);
    if (parsed.flags["json"]) {
      console.log(JSON.stringify({ ok: true, count: entries.length, states }, null, 2));
    } else if (entries.length === 0) {
      console.log(`SiteMap for '${slug}' is empty. Run 'bbta explore ${slug}' first.`);
    } else {
      console.log(`SiteMap for '${slug}' — ${entries.length} state(s):`);
      for (const [hash, info] of entries) {
        const title = info.title ?? "(no title)";
        console.log(`  ${hash}  ${info.url ?? "(no url)"}`);
        console.log(`    ${title}`);
      }
    }
    process.exit(0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.flags["json"]) {
      console.error(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(`bbta map: ${msg}`);
    }
    process.exit(2);
  }
}

if (cmd === "regress") {
  const [slug] = parsed.positional;
  if (slug === undefined) {
    console.error(`bbta regress: usage: bbta regress <slug> [--budget Nm|Ns] [--drift-threshold N]`);
    process.exit(2);
  }
  const budgetMs = parseBudget(parsed.options["budget"]);
  const driftOpt = parsed.options["drift-threshold"];
  const driftThreshold = driftOpt !== undefined ? Number(driftOpt) : undefined;
  try {
    const driver = new InterceptorDriver();
    const regressArgs: {
      slug: string;
      driver: InterceptorDriver;
      budgetMs?: number;
      driftThreshold?: number;
    } = { slug, driver };
    if (budgetMs !== undefined) regressArgs.budgetMs = budgetMs;
    if (driftThreshold !== undefined) regressArgs.driftThreshold = driftThreshold;
    const outcome = await regress(regressArgs);
    if (parsed.flags["json"]) {
      console.log(JSON.stringify({ ok: true, ...outcome }, null, 2));
    } else {
      console.log(`✓ Regressed '${slug}'`);
      console.log(`  runId:        ${outcome.runId}`);
      console.log(`  flows:        ${outcome.flowsRun}`);
      console.log(`  steps:        ${outcome.stepsExecuted}`);
      console.log(`  defects:      ${outcome.defectsFound}`);
      console.log(`  stop-reason:  ${outcome.stopReason}`);
      console.log(`  elapsed:      ${outcome.elapsedMs}ms`);
      if (outcome.flowRecords.length > 0) {
        console.log(`  per-flow:`);
        for (const r of outcome.flowRecords) {
          const ratio = r.durationRatio !== undefined ? ` (ratio ${r.durationRatio.toFixed(2)}×)` : "";
          console.log(`    ${r.flowId.padEnd(20)} ${r.outcome.padEnd(12)} ${r.durationMs}ms${ratio}  defects=${r.defectsFound}`);
        }
      }
    }
    process.exit(outcome.defectsFound > 0 ? 1 : 0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.flags["json"]) {
      console.error(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(`bbta regress: ${msg}`);
    }
    process.exit(2);
  }
}

if (cmd === "replay") {
  const [defectIdPrefix] = parsed.positional;
  const slugOpt = parsed.options["vault"];
  if (defectIdPrefix === undefined || slugOpt === undefined) {
    console.error(`bbta replay: usage: bbta replay <defect-id-prefix> --vault <slug>`);
    process.exit(2);
  }
  try {
    const all = await listDefects({ slug: slugOpt });
    const matches = all.filter((d) => d.id.includes(defectIdPrefix));
    if (matches.length === 0) {
      console.error(`bbta replay: no defect matches '${defectIdPrefix}' for '${slugOpt}'.`);
      process.exit(2);
    }
    if (matches.length > 1) {
      console.error(`bbta replay: '${defectIdPrefix}' is ambiguous — ${matches.length} matches:`);
      for (const m of matches) console.error(`  ${m.id}  (${m.oracle}, ${m.url})`);
      process.exit(2);
    }
    const defect = matches[0];
    if (defect === undefined) {
      console.error(`bbta replay: internal error — match disappeared.`);
      process.exit(2);
    }
    let openUrl = defect.url;
    const replayPath = defect.evidence?.replay;
    if (replayPath !== undefined) {
      try {
        const raw = await readFile(replayPath, "utf8");
        const parsedReplay = JSON.parse(raw) as { url?: string };
        if (typeof parsedReplay.url === "string" && parsedReplay.url.length > 0) {
          openUrl = parsedReplay.url;
        }
      } catch {
        // Fall back to defect.url silently.
      }
    }
    if (parsed.flags["json"]) {
      console.log(JSON.stringify({ ok: true, defectId: defect.id, url: openUrl, replayPath: replayPath ?? null }, null, 2));
      process.exit(0);
    }
    console.log(`Replaying defect ${defect.id}`);
    console.log(`  oracle:    ${defect.oracle}`);
    console.log(`  message:   ${defect.message ?? "(no message)"}`);
    console.log(`  url:       ${openUrl}`);
    if (replayPath !== undefined) console.log(`  artifact:  ${replayPath}`);
    console.log(`  opening in interceptor…`);
    const exitCode: number = await new Promise((resolve) => {
      const proc = spawn("interceptor", ["open", openUrl, "--reuse"], { stdio: "inherit" });
      proc.on("error", (err) => {
        console.error(`bbta replay: failed to spawn interceptor: ${err.message}`);
        console.error(`  fallback: run manually: interceptor open ${openUrl}`);
        resolve(2);
      });
      proc.on("close", (code) => resolve(code ?? 0));
    });
    process.exit(exitCode);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.flags["json"]) {
      console.error(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(`bbta replay: ${msg}`);
    }
    process.exit(2);
  }
}

if (cmd === "inconsistency") {
  // Iter 29: cross-state inconsistency oracle. Reads dead-end (iter-28) verdicts
  // across all attempts in the SiteMap, groups by (elementId, stateHash), emits
  // findings when both ok and n/a verdicts are present with each side >= the
  // conservative threshold (default 3, per D-Q7 Iteration 2 lock). REPORT-ONLY
  // in v1 — no DefectLog write; CLI surfaces findings for human review.
  const [slug] = parsed.positional;
  if (slug === undefined) {
    console.error(`bbta inconsistency: usage: bbta inconsistency <slug> [--min N]`);
    process.exit(2);
  }
  try {
    const paths = resolveVaultPaths(slug);
    const sm = await siteMap.read(paths.siteMap);
    const minOpt = parsed.options["min"];
    const min = minOpt !== undefined ? Number(minOpt) : undefined;
    const findings = detectInconsistency(sm, min !== undefined ? { minObservationsPerSide: min } : undefined);
    // Iter 32 — exit-code policy on (pattern, currentState). Defect-worthy =
    // regression OR (intermittent && currentState='n/a'). `--report-only`
    // opts back into iter-29's exit-0-always behaviour for human inspection
    // workflows; CI workflows omit the flag for non-zero gating.
    const defectWorthyCount = findings.filter(isDefectWorthy).length;
    const reportOnly = parsed.flags["report-only"] === true;
    // Iter 34 — orthogonal --emit flag. Off by default (preserves iter-29
    // REPORT-ONLY semantics). When set, writes defect-worthy findings to
    // DefectLog via emitInconsistencyDefects (gates internally on
    // isDefectWorthy — SAME helper as the exit-code policy above so the two
    // surfaces stay locked in lockstep). `--emit` and `--report-only` are
    // orthogonal: emit controls writes; report-only controls exit code. Both
    // set = CI-observe mode (write defects, exit 0). Per iter-33 entry
    // obligation #1 + iter-34 design lock.
    const emit = parsed.flags["emit"] === true;
    let emittedCount = 0;
    let emittedDefectIds: readonly string[] = [];
    if (emit) {
      const emitted = await emitInconsistencyDefects(findings, sm, paths.defectLog);
      emittedCount = emitted.length;
      emittedDefectIds = emitted.map((d) => d.id);
    }
    const exitCode = reportOnly ? 0 : (defectWorthyCount > 0 ? 1 : 0);
    if (parsed.flags["json"]) {
      console.log(JSON.stringify({
        ok: true,
        count: findings.length,
        defectWorthyCount,
        reportOnly,
        emit,
        emittedCount,
        emittedDefectIds,
        findings,
      }, null, 2));
    } else if (findings.length === 0) {
      console.log(`No inconsistencies found for '${slug}' (minObservationsPerSide=${min ?? 3}).`);
    } else {
      console.log(`Inconsistency findings for '${slug}' (minObservationsPerSide=${findings[0]?.minObservationsPerSideUsed ?? min ?? 3}):`);
      for (const f of findings) {
        // Iter 32 — surface the defect-worthy flag inline so a human scanning
        // the report sees at-a-glance which findings would CI-gate.
        const worthyMark = isDefectWorthy(f) ? " [defect-worthy]" : "";
        console.log(`  ${f.elementId} on state ${f.stateHash}${worthyMark}`);
        // Iter 30 — pattern label + currentState surfaced for triage. Pattern
        // routes the kind of attention this finding needs; currentState says
        // whether it's currently broken. iter-31+ DefectLog gating consumes
        // both fields without re-derivation.
        console.log(`    pattern=${f.pattern}  currentState=${f.currentState}  kind=${f.kind}  ok=${f.okCount}  n/a=${f.naCount}`);
        console.log(`    sequence: ${f.verdictSequence.join(" → ")}`);
        console.log(`    first=${f.firstSeen}  last=${f.lastSeen}`);
      }
      // Iter 32 — defect-worthy count separated from total. iter-33 DefectLog
      // will use isDefectWorthy() as the same gating function for auto-defect
      // routing; this CLI output shape is the human-facing preview.
      console.log(`\nTotal: ${findings.length} finding(s); ${defectWorthyCount} defect-worthy (regression OR intermittent+currentState='n/a'). ${reportOnly ? "Exit 0 forced by --report-only (CI-gating disabled)." : (defectWorthyCount > 0 ? "Exit 1 (CI-gating fired)." : "Exit 0 (no defect-worthy findings).")}`);
      if (emit) {
        console.log(`Emitted ${emittedCount} defect(s) to ${paths.defectLog} (iter-34 --emit).`);
      }
    }
    process.exit(exitCode);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.flags["json"]) {
      console.error(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(`bbta inconsistency: ${msg}`);
    }
    process.exit(2);
  }
}

if (cmd === "watch") {
  // Iter 38: the scheduled unit (handoff #1). One pass: doctor preflight →
  // auth-expiry probe (iter-35 login-wall signature) → explore → inconsistency
  // with emit ALWAYS on → alert-on-non-ok via the platform notifier →
  // WatchLog.jsonl append on EVERY outcome. Exit codes are watch-specific so
  // the launchd log distinguishes app-broken (1) / session-expired (3) /
  // tooling-degraded (4) at a glance. See src/schedule/watch.ts.
  const [slug] = parsed.positional;
  if (slug === undefined) {
    console.error(`bbta watch: usage: bbta watch <slug> [--json]`);
    process.exit(2);
  }
  try {
    const result = await runWatch(slug, await defaultWatchDeps(slug));
    if (parsed.flags["json"]) {
      console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    } else {
      console.log(`watch '${slug}': ${result.kind}`);
      console.log(`  detail:   ${result.detail}`);
      console.log(`  findings: ${result.findingsTotal}`);
      console.log(`  alerted:  ${result.alerted}${result.notifyError !== undefined ? ` (notify error: ${result.notifyError})` : ""}`);
      console.log(`  elapsed:  ${result.elapsedMs}ms`);
    }
    process.exit(WATCH_EXIT_CODES[result.kind]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.flags["json"]) {
      console.error(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(`bbta watch: ${msg}`);
    }
    process.exit(2);
  }
}

if (cmd === "schedule") {
  // Iter 38: scheduler registration behind the cross-platform Scheduler
  // interface (launchd on darwin; cron/systemd land as future impls without
  // touching this command surface). `--dry-run` renders the job definition
  // with zero side effects — no plist write, no launchctl call.
  const [sub, slug] = parsed.positional;
  const usage = `bbta schedule: usage: bbta schedule <install|uninstall|status> <slug> [--at HH:MM] [--dry-run] [--json]`;
  if (sub === undefined || slug === undefined || (sub !== "install" && sub !== "uninstall" && sub !== "status")) {
    console.error(usage);
    process.exit(2);
  }
  const scheduler = schedulerForPlatform();
  if (scheduler === null) {
    console.error(`bbta schedule: unsupported platform '${process.platform}' — launchd (darwin) is the only Scheduler impl so far; add one in src/schedule/ behind the Scheduler interface.`);
    process.exit(2);
  }
  try {
    if (sub === "install") {
      const at = parsed.options["at"] ?? "03:00";
      const m = /^(\d{1,2}):(\d{2})$/.exec(at);
      const hour = m !== null ? Number(m[1]) : NaN;
      const minute = m !== null ? Number(m[2]) : NaN;
      if (m === null || hour > 23 || minute > 59) {
        console.error(`bbta schedule: invalid --at '${at}' — expected HH:MM (00:00..23:59)`);
        process.exit(2);
      }
      const paths = resolveVaultPaths(slug);
      const spec: ScheduleSpec = {
        slug,
        hour,
        minute,
        bunPath: process.execPath,
        bbtaBinPath: import.meta.path,
        logDir: join(paths.root, "logs"),
      };
      if (parsed.flags["dry-run"]) {
        console.log(scheduler.renderJob(spec));
        process.exit(0);
      }
      // launchd creates log FILES but not directories — missing logDir makes
      // the job die silently at fire time. Create it at install.
      await mkdir(spec.logDir, { recursive: true });
      const result = await scheduler.install(spec);
      if (parsed.flags["json"]) {
        console.log(JSON.stringify({ ok: result.ok, plistPath: result.plistPath ?? null, error: result.error ?? null }, null, 2));
      } else if (result.ok) {
        console.log(`✓ Installed ${scheduler.name} job for '${slug}' at ${at} daily`);
        console.log(`  plist: ${result.plistPath}`);
        console.log(`  logs:  ${spec.logDir}/watch.{out,err}.log`);
      } else {
        console.error(`bbta schedule: install failed — ${result.error}`);
      }
      process.exit(result.ok ? 0 : 1);
    }
    if (sub === "uninstall") {
      const result = await scheduler.uninstall(slug);
      if (parsed.flags["json"]) {
        console.log(JSON.stringify({ ok: result.ok, error: result.error ?? null }, null, 2));
      } else if (result.ok) {
        console.log(`✓ Uninstalled ${scheduler.name} job for '${slug}'`);
      } else {
        console.error(`bbta schedule: uninstall failed — ${result.error}`);
      }
      process.exit(result.ok ? 0 : 1);
    }
    // status — a query, not an assertion: exit 0 regardless of state.
    const s = await scheduler.status(slug);
    if (parsed.flags["json"]) {
      console.log(JSON.stringify({ ok: true, installed: s.installed, loaded: s.loaded, detail: s.detail }, null, 2));
    } else {
      console.log(`schedule status for '${slug}': ${s.detail}`);
    }
    process.exit(0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.flags["json"]) {
      console.error(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(`bbta schedule: ${msg}`);
    }
    process.exit(2);
  }
}

if (cmd === "auth") {
  // Iter 39: watch auto-login credentials. The secret NEVER transits bbta:
  // `set` spawns `security add-generic-password ... -w` (LAST arg) with
  // inherited stdio, so Apple's own hidden prompt collects the password
  // keyboard→Keychain. status/remove are non-interactive.
  const [sub, slug] = parsed.positional;
  const usage = `bbta auth: usage: bbta auth <set|status|remove|bot-gated> <slug> [--account <email>] [--clear] [--json]`;
  if (
    sub === undefined ||
    slug === undefined ||
    (sub !== "set" && sub !== "status" && sub !== "remove" && sub !== "bot-gated")
  ) {
    console.error(usage);
    process.exit(2);
  }

  // Iter 45: the bot-gated marker is a per-site vault file (BotGated.json), NOT a
  // credential — it works on any platform and never touches stored login creds,
  // so it's handled BEFORE the darwin-only credential-store resolution below.
  if (sub === "bot-gated") {
    try {
      const marker = fileBotGatedMarker(resolveVaultPaths(slug).root);
      if (parsed.flags["clear"]) {
        await marker.clear();
        console.log(`✓ Cleared the bot-gated marker for '${slug}' — the watch will resume attempting synthetic auto-login.`);
      } else {
        await marker.set();
        console.log(
          `✓ Marked '${slug}' bot-gated. The watch will SKIP synthetic auto-login (it can't beat the ` +
            `site's anti-bot challenge) and alert you to sign in manually instead. ` +
            `Clear with \`bbta auth bot-gated ${slug} --clear\`.`,
        );
      }
      process.exit(0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`bbta auth bot-gated: ${msg}`);
      process.exit(2);
    }
  }

  const store = credentialStoreForPlatform();
  if (store === null) {
    console.error(`bbta auth: unsupported platform '${process.platform}' — Keychain (darwin) is the only CredentialStore impl so far; add one in src/auth/ behind the CredentialStore interface.`);
    process.exit(2);
  }
  try {
    if (sub === "set") {
      const account = parsed.options["account"];
      if (account === undefined) {
        console.error(`bbta auth set: --account <email> is required (the account name is not secret; the password is prompted hidden)`);
        process.exit(2);
      }
      console.log(`Storing watch auto-login credentials for '${slug}' (service bbta.${slug}, account ${account}).`);
      console.log(`The password prompt below comes from macOS \`security\` — input is hidden and goes straight to Keychain.`);
      const result = await store.setInteractive(slug, account);
      if (!result.ok) {
        console.error(`bbta auth set: ${result.error}`);
        process.exit(1);
      }
      // New/updated credentials re-arm the auto-login circuit-breaker.
      await fileAuthBreaker(resolveVaultPaths(slug).root).reset();
      console.log(`✓ Stored. The scheduled watch will now auto-login when it hits the staging login wall.`);
      process.exit(0);
    }
    if (sub === "status") {
      const root = resolveVaultPaths(slug).root;
      const creds = await store.get(slug);
      const botGated = await fileBotGatedMarker(root).isBotGated();
      // iter-46: honest auth-freshness, derived from the EXISTING WatchLog. No
      // new session storage — the persistent Interceptor profile is the session
      // store (reuse works for free); this only reports when the probe last passed.
      const authProbe = deriveAuthProbeStatus(await readWatchLogEntries(root), Date.now());
      if (parsed.flags["json"]) {
        // Account is not secret; the secret itself is never printed anywhere.
        console.log(
          JSON.stringify(
            { ok: true, configured: creds !== null, account: creds?.account ?? null, botGated, authProbe },
            null,
            2,
          ),
        );
      } else if (creds === null) {
        console.log(`auth status for '${slug}': NOT configured — run \`bbta auth set ${slug} --account <email>\``);
      } else {
        console.log(`auth status for '${slug}': configured (account ${creds.account}, secret in Keychain service bbta.${slug})`);
      }
      if (!parsed.flags["json"]) {
        if (botGated) {
          console.log(`  bot-gated: YES — synthetic auto-login is skipped; sign in manually. Clear with \`bbta auth bot-gated ${slug} --clear\`.`);
        }
        console.log(`  ${formatAuthProbeStatus(authProbe)}`);
      }
      process.exit(0);
    }
    // remove
    const result = await store.remove(slug);
    if (!result.ok) {
      console.error(`bbta auth remove: ${result.error}`);
      process.exit(1);
    }
    await fileAuthBreaker(resolveVaultPaths(slug).root).reset();
    console.log(`✓ Removed credentials for '${slug}' (if any existed).`);
    process.exit(0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`bbta auth: ${msg}`);
    process.exit(2);
  }
}

if (cmd === "notify") {
  // Iter 41: active-reporting channel config. `set-slack` stores the incoming
  // webhook in the OS credential store via the hidden prompt (the webhook is a
  // secret — anyone with it can post). `status` reports configured/source
  // without ever echoing the URL. BBTA_SLACK_WEBHOOK env overrides the stored
  // value at watch time (headless/CI). Compose model: Slack fires ALONGSIDE
  // the platform banner — see src/notify/resolve.ts.
  const [sub, slug] = parsed.positional;
  const usage = `bbta notify: usage: bbta notify <set-slack|status|remove> <slug> [--json]`;
  if (sub === undefined || slug === undefined || (sub !== "set-slack" && sub !== "status" && sub !== "remove")) {
    console.error(usage);
    process.exit(2);
  }
  const store = credentialStoreForPlatform();
  try {
    if (sub === "set-slack") {
      if (store === null) {
        console.error(`bbta notify: no credential store on platform '${process.platform}'. Use the BBTA_SLACK_WEBHOOK env var instead (headless/CI path).`);
        process.exit(2);
      }
      console.log(`Storing Slack incoming-webhook for '${slug}' (credential service bbta.${slackCredentialSlug(slug)}).`);
      console.log(`Paste your webhook URL at the hidden prompt below (input is hidden and goes straight to the credential store).`);
      console.log(`Create one at https://api.slack.com/messaging/webhooks — it looks like https://hooks.slack.com/services/...`);
      const result = await store.setInteractive(slackCredentialSlug(slug), "webhook");
      if (!result.ok) {
        console.error(`bbta notify set-slack: ${result.error}`);
        process.exit(1);
      }
      console.log(`✓ Stored. The watch will now also post findings to Slack for '${slug}'.`);
      process.exit(0);
    }
    if (sub === "status") {
      const resolved = await resolveSlackWebhook(slug, process.env, store);
      const configured = resolved !== undefined;
      const source = resolved?.source ?? "none";
      if (parsed.flags["json"]) {
        // Never echo the webhook itself — only whether it's configured and from where.
        console.log(JSON.stringify({ ok: true, configured, source }, null, 2));
      } else if (!configured) {
        console.log(`notify status for '${slug}': Slack NOT configured — run \`bbta notify set-slack ${slug}\` or set BBTA_SLACK_WEBHOOK`);
      } else {
        console.log(`notify status for '${slug}': Slack configured (source: ${source}) — webhook held ${source === "env" ? "in BBTA_SLACK_WEBHOOK" : "in the credential store"}, not shown`);
      }
      process.exit(0);
    }
    // remove
    if (store === null) {
      console.error(`bbta notify: no credential store on platform '${process.platform}'.`);
      process.exit(2);
    }
    const result = await store.remove(slackCredentialSlug(slug));
    if (!result.ok) {
      console.error(`bbta notify remove: ${result.error}`);
      process.exit(1);
    }
    console.log(`✓ Removed stored Slack webhook for '${slug}' (if any). Note: BBTA_SLACK_WEBHOOK env still overrides if set.`);
    process.exit(0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`bbta notify: ${msg}`);
    process.exit(2);
  }
}

if (cmd === "coverage") {
  const [slug] = parsed.positional;
  if (slug === undefined) {
    console.error(`bbta coverage: usage: bbta coverage <slug>`);
    process.exit(2);
  }
  try {
    const report = await computeCoverage({ slug });
    if (parsed.flags["json"]) {
      console.log(JSON.stringify({ ok: true, ...report }, null, 2));
    } else {
      const ratioPct = (report.exerciseRatio * 100).toFixed(1);
      const meaningfulPct = (report.meaningfulExerciseRatio * 100).toFixed(1);
      console.log(`Coverage for '${slug}':`);
      console.log(`  states known:                  ${report.statesKnown}`);
      console.log(`  total runs:                    ${report.totalRuns} (explore=${report.exploreRuns} regress=${report.regressRuns} probe=${report.probeRuns})`);
      console.log(`  total defects:                 ${report.totalDefects}`);
      console.log(`  saturation:                    ${report.saturation}`);
      console.log(`  interactive elements (deduped): ${report.interactiveElementsDiscovered}`);
      console.log(`  exercised (attempted-ok):       ${report.interactiveElementsExercised} / ${report.interactiveElementsDiscovered}  (${ratioPct}%)`);
      // Iter 18.2 — ISC-112.2 — closes iter-14 caveat-3 deferral. Button-only
      // by design; textbox / link / combobox not counted (oracle scoped).
      console.log(`  meaningful (button + DOM effect): ${report.meaningfulExerciseButtonsWithEffect} / ${report.meaningfulExerciseButtons}  (${meaningfulPct}%)`);
      if (report.perPage.length > 0) {
        console.log(`  per-page breakdown:`);
        for (const page of report.perPage) {
          const kinds = `link=${page.byKind.link} textbox=${page.byKind.textbox} button=${page.byKind.button} combobox=${page.byKind.combobox}`;
          const pageRatioPct = (page.ratio * 100).toFixed(0);
          console.log(`    ${page.url}  total=${page.total}  exercised=${page.exercised} (${pageRatioPct}%)  ${kinds}`);
        }
      }
      if (report.novelRateHistory.length > 0) {
        console.log(`  novel-rate trend (last ${Math.min(5, report.novelRateHistory.length)} Explore runs):`);
        const last = report.novelRateHistory.slice(-5);
        for (const h of last) {
          console.log(`    ${h.completedAt}  novel=${h.novelDelta}/${h.pagesVisited}  rate=${h.novelStateRate.toFixed(2)}`);
        }
      }
      for (const note of report.notes) {
        console.log(`  note: ${note}`);
      }
    }
    process.exit(0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.flags["json"]) {
      console.error(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(`bbta coverage: ${msg}`);
    }
    process.exit(2);
  }
}

function parseBudget(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const m = raw.match(/^(\d+)(m|s|ms)?$/);
  if (m === null) return undefined;
  const n = Number(m[1]);
  const unit = m[2] ?? "ms";
  if (unit === "m") return n * 60_000;
  if (unit === "s") return n * 1_000;
  return n;
}

console.error(`bbta: '${cmd}' is not implemented yet.`);
process.exit(2);
