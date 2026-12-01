// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 38 — live WatchDeps wiring for `bbta watch <slug>`.
 *
 * Each dep wraps an existing bbta surface; nothing here invents behavior:
 *   doctorFn        → runDoctor with the same canary set as `bbta explore` preflight
 *   authProbeFn     → open baseUrl + observe + password-input signature (iter-35 diagnosis)
 *   exploreFn       → modes/explore with its own defaults (maxPages 10, budget 5m)
 *   inconsistencyFn → detectInconsistency + isDefectWorthy + emitInconsistencyDefects
 *                     (emit ALWAYS on in watch — the handoff binds nonzero --emit
 *                     findings to the alert path; same helper chain as the CLI)
 *   appendReportFn  → JSONL append to <vault>/WatchLog.jsonl (the persisted report)
 *   notifier        → notifierForPlatform() (macOS Notification Center on darwin)
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileAuthBreaker } from "../auth/breaker.ts";
import { fileBotGatedMarker } from "../auth/botGated.ts";
import { credentialStoreForPlatform } from "../auth/keychain.ts";
import { attemptLogin } from "../auth/login.ts";
import { makeAuthProbe } from "../auth/probe.ts";
import { assessLiveness } from "../auth/liveness.ts";
import { InterceptorDriver } from "../drivers/InterceptorDriver.ts";
import {
  defaultCanary,
  defaultProbeTabCanary,
  defaultTabsCanary,
  detectInterceptorBinary,
  formatReport,
  HEALTHY,
  runDoctor,
} from "../health/doctor.ts";
import { explore } from "../modes/explore.ts";
import { resolveNotifier } from "../notify/resolve.ts";
import {
  detectInconsistency,
  emitInconsistencyDefects,
  isDefectWorthy,
} from "../oracles/inconsistencyOracle.ts";
import * as siteMapAccessor from "../vault/accessors/SiteMapAccessor.ts";
import { appendArtifactLine } from "../vault/artifacts.ts";
import { resolveVaultPaths } from "../vault/paths.ts";
import type { WatchDeps, WatchLogEntry } from "./watch.ts";

// looksLikeLoginWall + the hard liveness gate now live in ../auth/liveness.ts.

export async function defaultWatchDeps(slug: string): Promise<WatchDeps> {
  const paths = resolveVaultPaths(slug);
  // iter-41: resolve the active channel set (platform banner + Slack if a
  // webhook is configured via env or the credential store). Async because the
  // stored-webhook lookup reads the OS credential store.
  const notifier = await resolveNotifier(slug);
  return {
    doctorFn: async () => {
      const interceptorPresent = await detectInterceptorBinary();
      const report = await runDoctor({
        canaryFn: defaultCanary,
        tabsCanaryFn: defaultTabsCanary,
        interceptorPresent,
        probeTabCanaryFn: defaultProbeTabCanary,
      });
      return {
        healthy: report.code === HEALTHY,
        code: report.code,
        detail: formatReport(report),
      };
    },
    // iter-39: detect-heal-alert. On a login wall, pull creds from the OS
    // store (Keychain on macOS) and attempt ONE scripted login before
    // declaring auth-expired. No creds stored → guidance names `bbta auth set`.
    authProbeFn: makeAuthProbe({
      detectWallFn: async () => {
        const sm = await siteMapAccessor.read(paths.siteMap);
        const driver = new InterceptorDriver();
        await driver.open(sm.baseUrl);
        const observation = await driver.observe();
        // Hard liveness gate (iter-44): a login wall OR a server-side 401/403 =
        // NOT live. A dead session can render an authenticated-looking DOM, so the
        // DOM wall check alone is insufficient; the network verdict catches it.
        // detectWallFn reports "not live" to the auth probe (which then attempts
        // login / alerts loudly per iter-42).
        return !assessLiveness({ domSummary: observation.domSummary, network: observation.network }).live;
      },
      credentialsFn: async () => {
        const store = credentialStoreForPlatform();
        if (store === null) return null;
        return store.get(slug);
      },
      loginFn: async (creds) => {
        const sm = await siteMapAccessor.read(paths.siteMap);
        return attemptLogin(new InterceptorDriver(), sm.baseUrl, creds);
      },
      breaker: fileAuthBreaker(paths.root),
      // iter-45: skip the futile synthetic login on a bot-gated site (marked via
      // `bbta auth bot-gated <slug>`). Read here so a human's one-time marker
      // short-circuits straight to the loud "sign in" alert every run.
      botGatedFn: async () => fileBotGatedMarker(paths.root).isBotGated(),
    }),
    exploreFn: async () => {
      const driver = new InterceptorDriver();
      const outcome = await explore({ slug, driver });
      return {
        runId: outcome.runId,
        defectsFound: outcome.defectsFound,
        pagesVisited: outcome.pagesVisited,
        statesDiscovered: outcome.statesDiscovered,
        elapsedMs: outcome.elapsedMs,
      };
    },
    inconsistencyFn: async () => {
      const sm = await siteMapAccessor.read(paths.siteMap);
      const findings = detectInconsistency(sm);
      const defectWorthy = findings.filter(isDefectWorthy).length;
      const emitted = await emitInconsistencyDefects(findings, sm, paths.defectLog);
      return { defectWorthy, emitted: emitted.length };
    },
    notifier,
    appendReportFn: async (entry) => {
      // Vault write discipline: JSONL appends route through artifacts.ts.
      await appendArtifactLine(join(paths.root, "WatchLog.jsonl"), JSON.stringify(entry));
    },
    lastEntryFn: async () => {
      // Best-effort read of the previous WatchLog line for alert-on-transition
      // suppression. Missing file / empty file / corrupt tail line all mean
      // "no previous state known" (null) — runWatch never suppresses on that.
      try {
        const raw = await readFile(join(paths.root, "WatchLog.jsonl"), "utf8");
        const lines = raw.split("\n").filter((l) => l.trim() !== "");
        const last = lines[lines.length - 1];
        if (last === undefined) return null;
        return JSON.parse(last) as WatchLogEntry;
      } catch {
        return null;
      }
    },
  };
}
