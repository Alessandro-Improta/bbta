// SPDX-License-Identifier: Apache-2.0

import type { BrowserDriver, Snapshot } from "../drivers/BrowserDriver.ts";
import { InterceptorNavigationError } from "../drivers/InterceptorDriver.ts";
import { resolveVaultPaths } from "../vault/paths.ts";
import { ensureRunDir, newRunId } from "../vault/artifacts.ts";
import * as siteMap from "../vault/accessors/SiteMapAccessor.ts";
import * as actionPolicyAccessor from "../vault/accessors/ActionPolicyAccessor.ts";
import * as runAccessor from "../vault/accessors/RunAccessor.ts";
import { hashState, normalizeUrl } from "./stateHash.ts";
import { runOracles, detectNavigationErrors } from "../oracles/index.ts";
import type { Defect } from "../oracles/index.ts";
import { detectVanishedSelectors, vanishedAnomaliesToDefects } from "../oracles/vanishedSelectors.ts";
import { detectDomShapeDrift, shapeDriftAnomaliesToDefects } from "../oracles/domShapeDrift.ts";
import { buildReplay, writeReplay } from "../replay/replay.ts";
import { extractInteractiveElements, elementIdentifier, mergeTestIds, mergeHiddenInteractives, type DiscoveredElement } from "../coverage/elementDiscovery.ts";
import { queryTestIds, queryHiddenInteractives } from "../drivers/selectorResolver.ts";
import { buildStubAttempt, exerciseElement, planExercise, valueForTextbox, type ExerciseAttempt } from "./exercise.ts";
import { join } from "node:path";
import { VAULT_SCHEMA_VERSION, type AppSlug, type RunSummary, type StateHash } from "../core/types.ts";

export type StopReason = "budget-exhausted" | "max-pages-reached" | "queue-empty" | "saturation";

export interface ExploreOpts {
  readonly slug: AppSlug;
  readonly home?: string;
  readonly driver: BrowserDriver;
  readonly maxPages?: number;
  readonly budgetMs?: number;
  readonly startUrl?: string;
  /**
   * When true (default M8 iter 12+), Explore exercises filtered interactive
   * elements via opaque-ref `driver.act()` after snapshot. Set false to fall
   * back to iter-11 discovery-only behavior — useful for harness regression
   * tests that need a known-static state graph.
   */
  readonly exercise?: boolean;
}

export interface ExploreOutcome {
  readonly runId: string;
  readonly runDir: string;
  readonly pagesVisited: number;
  readonly statesDiscovered: number;
  readonly novelStateRate: number;
  readonly defectsFound: number;
  /**
   * Interactive elements discovered across all pages visited this run,
   * deduplicated by elementIdentifier(). M8 iter 11+; pre-M8 callers
   * (none in-tree at iter 11 land) saw this as undefined.
   */
  readonly interactiveElementsDiscovered: number;
  /**
   * Distinct interactive elements whose exercise attempt outcome === 'ok'
   * this run, deduped by elementIdentifier(). M8 iter 12+. NOTE (Advisor
   * caveat 3): attempted-exercise, not observed-effect.
   */
  readonly interactiveElementsExercised: number;
  readonly stopReason: StopReason;
  readonly elapsedMs: number;
}

interface QueueItem {
  readonly url: string;
  readonly depth: number;
}

/**
 * BFS link-crawler. Reads the app's baseUrl from SiteMap and crawls outward,
 * staying within the same origin. Per page: opens, snapshots, runs oracles,
 * dedup-keyed defects written to DefectLog, new same-origin links queued.
 *
 * Stop conditions (any matches → halt): maxPages, budgetMs, empty queue.
 *
 * M4 scope: link-following only. Form-filling and act()-driven exploration
 * arrive at M5 when test-data infrastructure is in place.
 */
export async function explore(opts: ExploreOpts): Promise<ExploreOutcome> {
  const paths = resolveVaultPaths(opts.slug, opts.home ? { home: opts.home } : undefined);
  const runId = newRunId("explore");
  const runDir = await ensureRunDir(paths, runId);

  const map = await siteMap.read(paths.siteMap);
  // ISC-462 — pristine baseline for the selector-vanished oracle. structuredClone
  // is REQUIRED: newStates below is a shallow copy of map.states and revisited
  // states are mutated in place (mergeStateRecord), so without the clone `map`
  // would be aliased to the current observation and the vanish diff always empty.
  const baselineSnapshot = structuredClone(map);
  const policy = await actionPolicyAccessor.read(paths.actionPolicy);

  const startUrl = opts.startUrl ?? map.baseUrl;
  const baseOrigin = new URL(startUrl).origin;
  const maxPages = opts.maxPages ?? 10;
  const budgetMs = opts.budgetMs ?? 5 * 60_000;
  const startedAt = Date.now();

  const queue: QueueItem[] = [{ url: startUrl, depth: 0 }];
  const queuedSet: Set<string> = new Set([normalizeUrl(startUrl)]);
  const newStates: Record<string, unknown> = { ...(map.states as Record<string, unknown>) };
  const priorStateCount = Object.keys(newStates).length;
  // ISC-462 — state-hashes actually OBSERVED this run. The written SiteMap accumulates
  // (old hashes are never dropped), so it can't be used as "current" for vanish detection;
  // only this run's observations can. A URL absent from this set was not re-observed.
  const visitedThisRun = new Set<string>();

  let pagesVisited = 0;
  let defectsFound = 0;
  let stopReason: StopReason = "queue-empty";
  // M8 iter 11: cross-page dedup of discovered interactive elements. Keys are
  // canonical identifiers from elementIdentifier(). Elements appearing on
  // multiple pages count once for the run-level total.
  const interactiveElementIds: Set<string> = new Set();
  // M8 iter 12: cross-page dedup of SUCCESSFULLY exercised interactive
  // elements (outcome === 'ok'). Same keying as discovery so exerciseRatio
  // is meaningful.
  const exercisedElementIds: Set<string> = new Set();
  // Whether to run the iter-12 exercise loop. Default on; flip off for
  // discovery-only regression scenarios.
  const exerciseEnabled = opts.exercise ?? true;
  let exerciseSeq = 0;

  while (queue.length > 0) {
    if (pagesVisited >= maxPages) { stopReason = "max-pages-reached"; break; }
    if (Date.now() - startedAt >= budgetMs) { stopReason = "budget-exhausted"; break; }

    const item = queue.shift();
    if (item === undefined) break;
    const stepCorrelationId = `${runId}-step-${pagesVisited + 1}`;

    let snapshot: Snapshot | null = null;
    const stepDefects: Defect[] = [];

    try {
      await opts.driver.installCapture(stepCorrelationId);
      await opts.driver.open(item.url, { timeoutMs: 8000, reuseTab: true });
      await opts.driver.installCapture(stepCorrelationId);
      const screenshotPath = join(runDir, `step-${String(pagesVisited + 1).padStart(3, "0")}.png`);
      snapshot = await opts.driver.snapshot(screenshotPath);
      const events = await opts.driver.readCapturedEvents();

      const replayPath = join(runDir, `step-${String(pagesVisited + 1).padStart(3, "0")}.replay.v1.json`);
      const replay = buildReplay({
        kind: "explore-step",
        runId,
        driver: opts.driver.name,
        url: snapshot.url || item.url,
        correlationId: stepCorrelationId,
        startedAt: new Date(startedAt).toISOString(),
        completedAt: new Date().toISOString(),
        snapshot,
        events,
      });
      await writeReplay(replayPath, replay);

      const found = await runOracles(
        { runId, snapshot, events, replayPath },
        paths.defectLog,
      );
      stepDefects.push(...found);
    } catch (err) {
      if (err instanceof InterceptorNavigationError) {
        // Navigation oracle: open failed because the page didn't load (Chrome error page).
        const navDefects = detectNavigationErrors({
          runId,
          url: item.url,
          message: err.message,
        });
        for (const d of navDefects) {
          await (await import("../vault/accessors/DefectLogAccessor.ts")).appendDefect(
            paths.defectLog,
            d as unknown as Record<string, unknown>,
          );
          stepDefects.push(d);
        }
      } else {
        throw err;
      }
    }

    defectsFound += stepDefects.length;
    pagesVisited += 1;

    if (snapshot !== null) {
      const stateHash = hashState(snapshot.url || item.url, snapshot.domSummary);
      visitedThisRun.add(stateHash);
      // Iter 19: discovery = tree-line parse (extractInteractiveElements) +
      // separate eval-bridge query for [data-testid] (queryTestIds). Merge
      // via (role, label) key with conservative ambiguous-merge guard.
      // queryTestIds never throws — returns [] on CSP-block / eval failure,
      // so on those apps the testid path silently inactive (Advisor F1).
      const treeElements = extractInteractiveElements(snapshot.domSummary);
      const testidEntries = await queryTestIds(opts.driver);
      // Iter 23: visibility-aware discovery supplement. Interceptor's inspect
      // tree skips CSS-hidden elements (display:none / visibility:hidden /
      // opacity:0 / aria-hidden); queryHiddenInteractives is a sibling eval-
      // bridge query (iter-19 testid precedent) that supplements with the
      // missing ones. Merged AFTER mergeTestIds so the iter-19 testid path
      // operates only on the visible-tree subset (correct keying boundary
      // because Interceptor's tree-line role/label inference doesn't apply
      // to hidden elements that never appeared in the tree).
      // queryHiddenInteractives never throws — returns [] on eval failure,
      // matching the queryTestIds discipline.
      const visibleMerged = mergeTestIds(treeElements, testidEntries);
      const hiddenEntries = await queryHiddenInteractives(opts.driver);
      const elements = mergeHiddenInteractives(visibleMerged, hiddenEntries);
      for (const el of elements) interactiveElementIds.add(elementIdentifier(el));

      // M8 iter 12: exercise loop. Plan order: fills before clicks (Advisor
      // pre-BUILD caveat 1); abort on URL change (Advisor pre-BUILD caveat 1).
      // Filter-rejected and unsupported-kind elements are recorded as
      // attempts so the SiteMap state entry shows the full picture.
      const attempts: ExerciseAttempt[] = [];
      if (exerciseEnabled) {
        const planned = planExercise(elements, policy);
        const plannedIds = new Set(planned.map(elementIdentifier));
        // Record filterRejected for elements that would have been
        // exerciseable but were denied by policy.
        for (const el of elements) {
          if (el.kind !== "button" && el.kind !== "textbox") continue;
          if (plannedIds.has(elementIdentifier(el))) continue;
          // Iter 25: routed through buildStubAttempt — see exercise.ts for the
          // canonical writer. Replaces the inline 6-cursor stub that was
          // silently missing mutation cursors (iter-18.2), visibility/
          // hiddenReason (iter-23), and network cursors (iter-24).
          attempts.push(buildStubAttempt({ element: el, outcome: "filterRejected", runId }));
        }
        // Record unsupportedKind for link/combobox (informational; link
        // exercise lands in BFS, combobox at iter 14+).
        // Iter 25: routed through buildStubAttempt.
        for (const el of elements) {
          if (el.kind === "button" || el.kind === "textbox") continue;
          attempts.push(buildStubAttempt({ element: el, outcome: "unsupportedKind", runId }));
        }
        let aborted = false;
        for (const el of planned) {
          if (aborted) {
            // Iter 25: routed through buildStubAttempt.
            attempts.push(buildStubAttempt({ element: el, outcome: "navigationAbort", runId }));
            continue;
          }
          const value = el.kind === "textbox" ? valueForTextbox(el, runId, exerciseSeq) : undefined;
          exerciseSeq += 1;
          const attempt = await exerciseElement(opts.driver, el, value, runId);
          attempts.push(attempt);
          if (attempt.outcome === "ok") {
            exercisedElementIds.add(attempt.elementId);
            if (attempt.newUrl !== undefined && attempt.newUrl !== (snapshot.url || item.url)) {
              aborted = true;
            }
          }
        }
      }

      // Iter 21: SPA post-act re-discovery. Gated narrowly on
      // enterDispatched===true (iter-20 textbox Enter-commit primitive)
      // triggering a state mutation without URL change → state-hash stays
      // anchored to entry-time → original discovery misses new elements
      // (e.g. TodoMVC destroy buttons that materialize after addItem
      // reducer fires). Re-snapshot, re-extract, diff, exercise NEW ones
      // only. One level deep — re-discovered elements' acts do NOT
      // trigger another re-discovery (iter-22 entry obligation: generalize
      // to every act + handle nested re-discovery; ALSO handle stale-ref
      // risk where iter-22 may re-exercise entry-time elements after a
      // re-discovery pass and the underlying DOM node has been replaced
      // by React's reconciler — that's iter-22+ work, not iter-21).
      // Settle = exercise.ts DEFAULT_SETTLE_DELAY_MS (200ms; reused single
      // tuning knob). Async/networked mutations beyond synchronous +
      // commit-phase are explicitly OUT OF SCOPE for iter-21 (ISC-34.5);
      // network-idle settle obligation lands at iter-15+ across the system.
      let reDiscoveredElements: DiscoveredElement[] = [];
      if (exerciseEnabled) {
        const triggerIndex = attempts.findIndex((a) => a.enterDispatched === true);
        if (triggerIndex >= 0) {
          const trigger = attempts[triggerIndex]!;
          const reStartedAt = new Date().toISOString();
          await new Promise((r) => setTimeout(r, 200));
          let reEndedAt = reStartedAt;
          let newCount = 0;
          let aborted = false;
          for (const a of attempts) {
            if (a.outcome === "ok" && a.newUrl !== undefined && a.newUrl !== (snapshot.url || item.url)) {
              aborted = true; break;
            }
          }
          if (!aborted) {
            try {
              const reObs = await opts.driver.observe();
              const reTreeElements = extractInteractiveElements(reObs.domSummary);
              const newReTreeElements = reTreeElements.filter(
                (el) => !interactiveElementIds.has(elementIdentifier(el)),
              );
              // R2 fix: filter testid entries to those whose role+label
              // matches a NEW element's (kind, label) key. Avoids the
              // ambiguous-merge guard misfiring on entries that point at
              // entry-time elements which are NOT in newReTreeElements.
              let enrichedNewElements: DiscoveredElement[] = newReTreeElements;
              if (newReTreeElements.length > 0) {
                const reTestids = await queryTestIds(opts.driver);
                const newKeys = new Set<string>();
                for (const el of newReTreeElements) newKeys.add(`${el.kind}::${el.label ?? ""}`);
                const filteredTestids = reTestids.filter((e) => {
                  let k: string | null = null;
                  if (e.role === "button") k = "button";
                  else if (e.role === "textbox") k = "textbox";
                  else if (e.role === "select") k = "combobox";
                  if (k === null) return false;
                  return newKeys.has(`${k}::${e.label ?? ""}`);
                });
                enrichedNewElements = mergeTestIds(newReTreeElements, filteredTestids);
              }
              // Iter 23: visibility-aware discovery at re-discovery time.
              // After Enter on the new-todo input, TodoMVC mounts a todo row
              // whose destroy button is `display:none` until hover — exactly
              // the iter-21 chain-validation blind-spot finding. The hidden
              // query catches them here AND filters to NEW ones (not seen
              // entry-time) before appending.
              const reHidden = await queryHiddenInteractives(opts.driver);
              const newHidden = reHidden.filter((h) => {
                const id = `${h.kind}::${h.label ?? (h.testid ?? "")}`;
                return !interactiveElementIds.has(id);
              });
              if (newHidden.length > 0) {
                enrichedNewElements = mergeHiddenInteractives(enrichedNewElements, newHidden);
              }
              for (const el of enrichedNewElements) interactiveElementIds.add(elementIdentifier(el));
              reDiscoveredElements = enrichedNewElements;
              newCount = enrichedNewElements.length;
              // Exercise newly-discovered elements (one level deep —
              // ISC-34.6 anti: any further enterDispatched on these
              // attempts does NOT trigger nested re-discovery; the gate
              // here checks the original `attempts` array's enterDispatched
              // entries, not the re-discovered ones).
              const reAborted = aborted;
              const newPlanned = planExercise(enrichedNewElements, policy);
              for (const el of newPlanned) {
                if (reAborted) break;
                const value = el.kind === "textbox" ? valueForTextbox(el, runId, exerciseSeq) : undefined;
                exerciseSeq += 1;
                const reAttempt = await exerciseElement(opts.driver, el, value, runId);
                attempts.push(reAttempt);
                if (reAttempt.outcome === "ok") {
                  exercisedElementIds.add(reAttempt.elementId);
                }
              }
            } catch (_) {
              // Re-discovery failure (CSP-blocked eval, driver hiccup,
              // etc.) leaves the triggering attempt with reDiscovery
              // timestamps but newElementsCount=0. Fail-honest per
              // queryTestIds's "never throws" contract; re-snapshot
              // failures are rare but possible and shouldn't blow up the
              // exercise loop.
              newCount = 0;
            }
          }
          reEndedAt = new Date().toISOString();
          // Mutate the triggering attempt in place to attach iter-21
          // instrumentation. attempts[] is a local array of attempt
          // objects; the object reference is shared with the iteration
          // variable used later by addStateToMap, so this update lands
          // in the persisted state record via serializeExerciseAttempt.
          const updated: ExerciseAttempt = {
            ...trigger,
            reDiscoveryStartedAt: reStartedAt,
            reDiscoveryEndedAt: reEndedAt,
            newElementsCount: newCount,
          };
          attempts[triggerIndex] = updated;
        }
      }

      // Pass merged elements (entry-time + iter-21 re-discovered) into the
      // state record so SiteMap.interactiveElements reflects the full set.
      const allElements =
        reDiscoveredElements.length > 0 ? [...elements, ...reDiscoveredElements] : elements;
      addStateToMap(newStates, stateHash, snapshot, item.url, allElements, attempts);

      const links = extractLinks(snapshot.domSummary, snapshot.url || item.url);
      for (const link of links) {
        const normalized = normalizeUrl(link);
        if (queuedSet.has(normalized)) continue;
        if (!isSameOrigin(link, baseOrigin)) continue;
        if (isDeniedByPolicy(link, policy)) continue;
        queuedSet.add(normalized);
        queue.push({ url: link, depth: item.depth + 1 });
      }
    }
  }

  const elapsedMs = Date.now() - startedAt;
  const statesDiscovered = Object.keys(newStates).length;
  const novelDelta = statesDiscovered - priorStateCount;
  const novelStateRate = pagesVisited > 0 ? novelDelta / pagesVisited : 0;

  await siteMap.write(paths.siteMap, {
    version: VAULT_SCHEMA_VERSION,
    appSlug: map.appSlug,
    baseUrl: map.baseUrl,
    states: newStates,
  });

  // ISC-462 — selector-vanished drift oracle. Compare the pristine pre-run baseline
  // against what this run re-observed. Replace-on-revisit merge means a re-observed
  // state that lost an element shows the loss, while non-revisited states carry
  // their baseline elements forward unchanged → no false positive from partial exploration.
  const currentRunStates: Record<string, unknown> = {};
  for (const h of visitedThisRun) {
    const observed = newStates[h];
    if (observed !== undefined) currentRunStates[h] = observed;
  }
  const vanished = detectVanishedSelectors(baselineSnapshot, {
    version: VAULT_SCHEMA_VERSION,
    appSlug: map.appSlug,
    baseUrl: map.baseUrl,
    states: currentRunStates,
  });
  if (vanished.length > 0) {
    const { appendDefect } = await import("../vault/accessors/DefectLogAccessor.ts");
    const vanishedDefects = vanishedAnomaliesToDefects(vanished, runId);
    for (const d of vanishedDefects) {
      await appendDefect(paths.defectLog, d as unknown as Record<string, unknown>);
    }
    defectsFound += vanishedDefects.length;
  }

  // ISC-472 — DOM-shape drift oracle (iter-48). Reuses the SAME pristine baseline
  // and this-run observations as the selector-vanished oracle above: aggregate
  // per-kind interactive-element count deviation beyond the hybrid tolerance
  // (catches the unnamed/dynamic churn selector-vanished's identity-diff excludes).
  // Low-severity, non-gating anomaly; the false-positive floor is survived by the
  // tolerance + per-kind evidence payload, exactly as iter-47.
  const shapeDrift = detectDomShapeDrift(baselineSnapshot, {
    version: VAULT_SCHEMA_VERSION,
    appSlug: map.appSlug,
    baseUrl: map.baseUrl,
    states: currentRunStates,
  });
  if (shapeDrift.length > 0) {
    const { appendDefect } = await import("../vault/accessors/DefectLogAccessor.ts");
    const shapeDefects = shapeDriftAnomaliesToDefects(shapeDrift, runId);
    for (const d of shapeDefects) {
      await appendDefect(paths.defectLog, d as unknown as Record<string, unknown>);
    }
    defectsFound += shapeDefects.length;
  }

  const completedAtIso = new Date().toISOString();
  const startedAtIso = new Date(startedAt).toISOString();
  const summary: RunSummary = {
    version: VAULT_SCHEMA_VERSION,
    runId,
    mode: "explore",
    appSlug: opts.slug,
    startedAt: startedAtIso,
    completedAt: completedAtIso,
    elapsedMs,
    pagesVisited,
    statesDiscovered,
    priorStateCount,
    novelDelta,
    novelStateRate,
    defectsFound,
    interactiveElementsDiscovered: interactiveElementIds.size,
    interactiveElementsExercised: exercisedElementIds.size,
    stopReason,
  };
  await runAccessor.write(runDir, summary);

  return {
    runId,
    runDir,
    pagesVisited,
    statesDiscovered,
    novelStateRate,
    defectsFound,
    interactiveElementsDiscovered: interactiveElementIds.size,
    interactiveElementsExercised: exercisedElementIds.size,
    stopReason,
    elapsedMs,
  };
}

/**
 * Iter 20: canonical serializer for ExerciseAttempt → SiteMap-compatible
 * plain object. Extracted from the inline map in addStateToMap so the
 * round-trip property test (iter-20 D10, Advisor Q2 pushback) can assert
 * every known optional field round-trips through serialize without silent
 * strip. The iter-17/18.2 silent-strip bug went undetected for THREE iters;
 * this function is the canonical write-path and the round-trip test is the
 * canonical safety net for future field additions.
 *
 * Discipline for future iters adding optional fields to ExerciseAttempt:
 * extend this serializer in the same commit, and the round-trip test will
 * automatically catch a forgotten extension.
 */
export function serializeExerciseAttempt(a: ExerciseAttempt): Record<string, unknown> {
  const out: Record<string, unknown> = {
    elementId: a.elementId,
    kind: a.kind,
    outcome: a.outcome,
    attemptStartedAt: a.attemptStartedAt,
    attemptEndedAt: a.attemptEndedAt,
    errorCursorBefore: a.errorCursorBefore,
    errorCursorAfter: a.errorCursorAfter,
    warningCursorBefore: a.warningCursorBefore,
    warningCursorAfter: a.warningCursorAfter,
    uncaughtCursorBefore: a.uncaughtCursorBefore,
    uncaughtCursorAfter: a.uncaughtCursorAfter,
    oracleResults: a.oracleResults.map((r) => {
      const item: Record<string, unknown> = { oracle: r.oracle, verdict: r.verdict };
      if (r.observation !== undefined) item["observation"] = r.observation;
      // Iter 28: persist structured meta so iter-29's cross-state inconsistency
      // oracle can read dead-end signal history per element across SiteMap states.
      // Field is opaque-pass-through to the serializer — each oracle owns its
      // meta schema (per OracleResult.meta JSDoc in exercise.ts).
      if (r.meta !== undefined) item["meta"] = r.meta;
      return item;
    }),
  };
  if (a.valueUsed !== undefined) out["valueUsed"] = a.valueUsed;
  if (a.newUrl !== undefined) out["newUrl"] = a.newUrl;
  if (a.error !== undefined) out["error"] = a.error;
  if (a.runId !== undefined) out["runId"] = a.runId;
  // Iter 19 PERSISTENCE FIX: iter-17 added selectorProvenance and
  // iter-18.2 added mutationCursorBefore/After to ExerciseAttempt, but
  // the serializer was never updated — both fields lived in-memory only
  // and got stripped on SiteMap write. Discovered by iter-19's tight
  // bar-b assertion on selectorProvenance. Fixed here at the ingestion
  // point per Algorithm doctrine (one fix = three bugs disappear).
  if (a.selectorProvenance !== undefined) out["selectorProvenance"] = a.selectorProvenance;
  if (a.mutationCursorBefore !== undefined) out["mutationCursorBefore"] = a.mutationCursorBefore;
  if (a.mutationCursorAfter !== undefined) out["mutationCursorAfter"] = a.mutationCursorAfter;
  if (a.testidAttempt !== undefined) out["testidAttempt"] = a.testidAttempt;
  // Iter 20: enterDispatched persistence — applies iter-19 "persist at
  // ingestion" doctrine in the same iter that adds the field. The
  // round-trip test (D10) closes the class for all future field additions.
  if (a.enterDispatched !== undefined) out["enterDispatched"] = a.enterDispatched;
  // Iter 21 instrumentation: re-discovery timing + new-element count.
  // Present only on the attempt that triggered re-discovery (the textbox
  // attempt with enterDispatched=true that ran inside an enterDispatch-
  // gated re-discovery block). All three fields are populated together
  // by explore.ts when re-discovery runs, or absent together when it
  // didn't. Future iters extending re-discovery to other gates (per-
  // button-act etc.) populate the same fields.
  if (a.reDiscoveryStartedAt !== undefined) out["reDiscoveryStartedAt"] = a.reDiscoveryStartedAt;
  if (a.reDiscoveryEndedAt !== undefined) out["reDiscoveryEndedAt"] = a.reDiscoveryEndedAt;
  if (a.newElementsCount !== undefined) out["newElementsCount"] = a.newElementsCount;
  // Iter 22: intermediate mutation cursor for sub-attempt slicing.
  if (a.mutationCursorAfterType !== undefined) out["mutationCursorAfterType"] = a.mutationCursorAfterType;
  // Iter 24: network-error cursors. Both 4xx and 5xx persist independently so
  // downstream coverage / drift consumers can distinguish client-error class
  // from server-error class without losing provenance. iter-25+ may refine
  // (per-status-code) but the iter-24 grain is the class binary.
  if (a.network4xxCursorBefore !== undefined) out["network4xxCursorBefore"] = a.network4xxCursorBefore;
  if (a.network4xxCursorAfter !== undefined) out["network4xxCursorAfter"] = a.network4xxCursorAfter;
  if (a.network5xxCursorBefore !== undefined) out["network5xxCursorBefore"] = a.network5xxCursorBefore;
  if (a.network5xxCursorAfter !== undefined) out["network5xxCursorAfter"] = a.network5xxCursorAfter;
  // Iter 31: 2xx and 3xx cursors — same shape as 4xx/5xx; dead-end oracle's
  // positive-signal OR reads delta > 0 to classify the click as wired.
  if (a.network2xxCursorBefore !== undefined) out["network2xxCursorBefore"] = a.network2xxCursorBefore;
  if (a.network2xxCursorAfter !== undefined) out["network2xxCursorAfter"] = a.network2xxCursorAfter;
  if (a.network3xxCursorBefore !== undefined) out["network3xxCursorBefore"] = a.network3xxCursorBefore;
  if (a.network3xxCursorAfter !== undefined) out["network3xxCursorAfter"] = a.network3xxCursorAfter;
  // Iter 23: visibility-aware discovery provenance. Both fields land together
  // (set by the exerciseElement short-circuit), but the serializer guards them
  // individually so future iters can add a refined hiddenReason without a
  // visibility cleanup hot-path.
  if (a.visibility !== undefined) out["visibility"] = a.visibility;
  if (a.hiddenReason !== undefined) out["hiddenReason"] = a.hiddenReason;
  return out;
}

/**
 * Iter 33 — append-on-merge for cross-run exercised history.
 *
 * Pre-iter-33 behaviour: revisiting a known state OVERWROTE `exercised[]`
 * with the latest run's attempts, dropping all prior history. iter-29's
 * inconsistency oracle is designed to read CROSS-RUN history (verdictSequence
 * across attempts grouped by elementId + stateHash), so the overwrite made
 * the inconsistency substrate unusable in practice — no matter how many
 * `bbta explore` runs accumulated, the SiteMap held only the latest run's
 * worth of data.
 *
 * iter-33 closes that gap: exercised becomes append-only. Each explore visit
 * to a known state appends the new attempts to the existing list, preserving
 * the full temporal history. The inconsistency oracle's threshold gate
 * (≥3 ok AND ≥3 n/a per bucket) plus its (attemptStartedAt, runId) sort
 * already handle the resulting growth correctly — iter-29 was designed for
 * this shape from the start.
 *
 * Unbounded-growth note: the array grows linearly with explore count. For
 * v1 this is acceptable — each attempt is small (~500B serialized), and the
 * inconsistency / coverage / regression consumers handle large arrays via
 * Set-dedup on read. A bounded-window variant ("keep last N attempts per
 * elementId") is iter-34+ work if it bites in the wild; deferred per
 * "don't solve hypothetical problems" doctrine.
 *
 * Backcompat: pre-iter-33 SiteMaps with single-run exercised arrays read
 * fine — the next explore appends to them rather than overwrites, so the
 * existing data is preserved AND the new data accumulates. No migration
 * needed.
 */
export function mergeExercisedAppend(
  existingExercised: unknown,
  newAttempts: ReadonlyArray<Record<string, unknown>>,
): Record<string, unknown>[] {
  const prior = Array.isArray(existingExercised)
    ? (existingExercised as Record<string, unknown>[])
    : [];
  return [...prior, ...newAttempts];
}

function addStateToMap(
  states: Record<string, unknown>,
  stateHash: StateHash,
  snapshot: Snapshot,
  requestedUrl: string,
  interactiveElements: readonly DiscoveredElement[],
  exerciseAttempts: readonly ExerciseAttempt[],
): void {
  const existing = states[stateHash] as { transitions?: unknown[] } | undefined;
  const now = new Date().toISOString();
  // Always refresh interactiveElements on revisit — discovery is a fresh
  // observation, and the latest snapshot of the page is the canonical record
  // for what's currently on-page.
  //
  // Iter 33 — exercised[] is now append-only (see mergeExercisedAppend above);
  // iter-29's inconsistency oracle requires cross-run history to function.
  const serializedElements = interactiveElements.map((el) => {
    const entry: Record<string, unknown> = {
      ref: el.ref,
      kind: el.kind,
      label: el.label,
      attributes: el.attributes,
    };
    // Iter 23: surface visibility provenance on the persisted-element snapshot
    // so SiteMap consumers (coverage reports, drift oracle, downstream BFS)
    // can distinguish hidden-supplement entries from tree-discovered entries
    // without re-querying. Same "additive optional + guard" pattern used on
    // the exercised[] side.
    if (el.visibility !== undefined) entry["visibility"] = el.visibility;
    if (el.hiddenReason !== undefined) entry["hiddenReason"] = el.hiddenReason;
    return entry;
  });
  const serializedAttempts = exerciseAttempts.map(serializeExerciseAttempt);
  if (existing !== undefined) {
    (existing as Record<string, unknown>)["lastSeen"] = now;
    (existing as Record<string, unknown>)["interactiveElements"] = serializedElements;
    (existing as Record<string, unknown>)["exercised"] = mergeExercisedAppend(
      (existing as Record<string, unknown>)["exercised"],
      serializedAttempts,
    );
    return;
  }
  const entry: Record<string, unknown> = {
    url: snapshot.url || requestedUrl,
    discoveredAt: now,
    lastSeen: now,
    transitions: [],
    interactiveElements: serializedElements,
    exercised: serializedAttempts,
  };
  if (snapshot.title !== null) entry["title"] = snapshot.title;
  states[stateHash] = entry;
}

/**
 * Extract hrefs from Interceptor's tree summary format. Tree lines look like:
 *   [e1] link "Learn more" href="https://iana.org/domains/example"
 *   [e3] link "About" href="/about"
 * We pull every quoted href and resolve relative URLs against the current page URL.
 */
export function extractLinks(domSummary: string, currentUrl: string): string[] {
  const out: string[] = [];
  const re = /href="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(domSummary)) !== null) {
    const href = m[1];
    if (href === undefined || href.length === 0) continue;
    if (href.startsWith("javascript:") || href.startsWith("mailto:") || href.startsWith("tel:") || href.startsWith("#")) continue;
    try {
      const abs = new URL(href, currentUrl).toString();
      out.push(abs);
    } catch {
      // skip malformed
    }
  }
  return out;
}

function isSameOrigin(url: string, baseOrigin: string): boolean {
  try {
    return new URL(url).origin === baseOrigin;
  } catch {
    return false;
  }
}

interface ActionPolicyShape {
  readonly denyKeywordPatterns: readonly string[];
  readonly denyOverrides?: ReadonlyArray<{ selector: string }>;
}

function isDeniedByPolicy(url: string, policy: ActionPolicyShape): boolean {
  // M4 minimal enforcement: deny links whose visible URL matches deny keyword patterns
  // (e.g. URL contains "delete", "remove"). Element-level policy checks come at M5+
  // when act()-driven exploration uses selectors on real elements.
  const lower = url.toLowerCase();
  for (const pattern of policy.denyKeywordPatterns) {
    if (lower.includes(pattern.toLowerCase())) return true;
  }
  return false;
}
