// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import { buildCaptureScript, type CapturePayload } from "./captureScript.ts";
import type {
  ActResult,
  BrowserDriver,
  CapturedEvent,
  CapturedEvents,
  NavigateOptions,
  NetworkEntry,
  Observation,
  Ref,
  Snapshot,
} from "./BrowserDriver.ts";

/**
 * BrowserDriver implementation backed by the `interceptor` CLI
 * (/opt/homebrew/bin/interceptor at the time of writing). Shells out per call;
 * the daemon + Chrome are persistent across calls.
 *
 * Failure modes documented at M2:
 * - Interceptor daemon down → every call rejects with the CLI's stderr.
 * - CSP-strict pages may block eval → readCapturedEvents returns empty events
 *   with installedAt=0; the consumer surfaces this honestly.
 */
/**
 * Build the `interceptor act` argument vector.
 *
 * CRITICAL (iter-39, live-confirmed 2026-06-03): interceptor's `act` parser
 * joins EVERY token after <ref> into the typed value — `act e1 "PROBE" --json`
 * types "PROBE --json", and `act e1 --json "PROBE"` types "--json PROBE". So
 * when a value is present it MUST be the final argument with NO flag after the
 * ref; `act` emits parseable JSON on stdout even without `--json`. For the
 * no-value (click) case there is no value positional for `--json` to leak
 * into, so it is retained for navigation detection.
 *
 * This bug corrupted the iter-39 auto-login fill (username became
 * "user@example.com --json"). Guarded by test/drivers/iter-39-act-args.test.ts.
 */
export function buildActArgs(ref: string, value?: string): string[] {
  return value !== undefined ? ["act", ref, value] : ["act", ref, "--json"];
}

/**
 * Distinguishable error thrown when Chrome cannot render the current page for
 * a screenshot (e.g. native HTTP error page, blocked frame). `probe` and
 * other orchestrators may downgrade this to a missing screenshotPath rather
 * than failing the whole run.
 */
export class InterceptorScreenshotUnavailable extends Error {
  override readonly name = "InterceptorScreenshotUnavailable";
}

/**
 * Distinguishable error thrown when the page failed to load — Chrome is
 * showing a native error page. This IS the navigation-status signal at M4
 * (M3 limitation). Consumers (Explore) catch this and emit a navigation-error
 * defect rather than failing the whole run.
 */
export class InterceptorNavigationError extends Error {
  override readonly name = "InterceptorNavigationError";
  readonly url: string;
  constructor(message: string, url: string) {
    super(message);
    this.url = url;
  }
}

export class InterceptorDriver implements BrowserDriver {
  readonly name = "interceptor";

  constructor(private readonly cliPath: string = "interceptor") {}

  async open(url: string, opts?: NavigateOptions): Promise<{ url: string; title: string | null }> {
    const args = ["open", url, "--json", "--tree-only"];
    if (opts?.timeoutMs !== undefined) {
      args.push("--timeout", String(opts.timeoutMs));
    }
    if (opts?.reuseTab) {
      args.push("--reuse");
    }
    const result = await this.runJson(args);
    // Navigation oracle: open returns {success: false, error: "...error page..."}
    // when Chrome can't render the response (HTTP 4xx/5xx without HTML body,
    // SSL failures, ERR_NAME_NOT_RESOLVED, etc.). Distinguishable error so
    // Explore can convert it to a navigation-error defect.
    if (result["success"] === false) {
      const err = typeof result["error"] === "string" ? (result["error"] as string) : "open failed";
      throw new InterceptorNavigationError(err, url);
    }
    const data = unwrapData(result);
    const title = typeof data["title"] === "string" ? (data["title"] as string) : null;
    const finalUrl = typeof data["url"] === "string" ? (data["url"] as string) : url;
    return { url: finalUrl, title };
  }

  async installCapture(correlationId?: string): Promise<void> {
    const script = buildCaptureScript({
      install: true,
      correlationId: correlationId ?? null,
    });
    // M7 fix: route through this.eval() so the script runs in page context
    // (--main). Before M7 this used raw runText(['eval', script]) which is
    // isolated-world by default; the listener couldn't see page console.error
    // calls and bookkeeping.installedAt stayed at the 1970 sentinel on every
    // real run. Closes the silent CSP block that existed from M2 through M6.
    await this.eval(script, "main");
  }

  async readCapturedEvents(): Promise<CapturedEvents> {
    const script = buildCaptureScript({ install: false });
    // M7 fix: same as installCapture — read must run in the same world the
    // capture was installed in.
    const raw = await this.eval(script, "main");
    const inner = extractEvalReturn(raw);
    if (inner === null) {
      return emptyEvents();
    }
    try {
      const payload = JSON.parse(inner) as CapturePayload;
      return normalizeEvents(payload);
    } catch {
      return emptyEvents();
    }
  }

  async screenshot(savePath: string): Promise<string> {
    let result: Record<string, unknown>;
    try {
      result = await this.runJson([
        "screenshot",
        "--save",
        "--format",
        "png",
        "--target-max-long-edge",
        "1568",
      ]);
    } catch (err) {
      // Chrome native error pages (404, 500, blocked frames) can't be DOM-rendered.
      // This is a real condition we want to record, not a hard failure.
      const msg = err instanceof Error ? err.message : String(err);
      throw new InterceptorScreenshotUnavailable(`Screenshot unavailable: ${msg.slice(0, 200)}`);
    }
    const data = unwrapData(result);
    const filePath = typeof data["filePath"] === "string"
      ? (data["filePath"] as string)
      : typeof result["filePath"] === "string"
        ? (result["filePath"] as string)
        : null;
    if (filePath === null) {
      throw new InterceptorScreenshotUnavailable("Screenshot --save did not return filePath");
    }
    await Bun.write(savePath, Bun.file(filePath));
    // Clean up Interceptor's default-saved copy (it writes to cwd by default).
    try {
      await Bun.file(filePath).delete();
    } catch {
      // Best-effort cleanup; not fatal if the source isn't deletable.
    }
    return savePath;
  }

  async snapshot(screenshotPath: string): Promise<Snapshot> {
    // Two Interceptor calls — state gives url+title, inspect gives tree+text+netLog.
    const [stateResp, inspectResp] = await Promise.all([
      this.runJson(["state", "--json"]),
      this.runJson(["inspect", "--json"]),
    ]);

    // Screenshot may fail on Chrome native error pages; downgrade rather than
    // fail the whole snapshot. screenshotPath becomes null in that case.
    let screenshotSaved: string | null = null;
    try {
      screenshotSaved = await this.screenshot(screenshotPath);
    } catch (err) {
      if (!(err instanceof InterceptorScreenshotUnavailable)) throw err;
      screenshotSaved = null;
    }

    const stateData = unwrapData(stateResp);
    const inspectData = unwrapData(inspectResp);

    const url = pickString(stateData, "url") ?? "";
    const title = pickString(stateData, "title");
    const tree = pickString(inspectData, "tree") ?? extractTreeAsString(inspectData["tree"]);
    const text = pickString(inspectData, "text") ?? "";
    const network = extractNetwork(inspectData["netLog"] ?? inspectData["network"] ?? inspectData["net"]);

    return {
      url,
      title,
      capturedAt: new Date().toISOString(),
      domSummary: tree.slice(0, 8000),
      textSummary: text.slice(0, 2000),
      network,
      screenshotPath: screenshotSaved,
    };
  }

  async act(ref: Ref, value?: string): Promise<ActResult> {
    const args = buildActArgs(ref as string, value);
    if (value !== undefined) {
      // Value-fill path (iter-39): interceptor's `act` absorbs ANY flag after
      // <ref> into the typed value, so `--json` cannot be passed alongside a
      // value without corrupting it. Without `--json`, `act` may not emit the
      // JSON envelope — but a type-fill's success is its exit code, and a fill
      // never navigates, so `newUrl` is irrelevant here. Run tolerantly: exit
      // 0 = filled; opportunistically parse a url if the output happens to be
      // JSON, otherwise return {}.
      const out = await this.runText(args);
      const data = tryParseJsonObject(out);
      const newUrl = data !== null && typeof data["url"] === "string" ? (data["url"] as string) : undefined;
      return newUrl !== undefined ? { newUrl } : {};
    }
    // Click path (no value): no value positional for `--json` to leak into, so
    // it is retained for strict navigation detection.
    const result = await this.runJson(args);
    const data = unwrapData(result);
    const newUrl = typeof data["url"] === "string" ? (data["url"] as string) : undefined;
    return newUrl !== undefined ? { newUrl } : {};
  }

  async dispatchKey(ref: Ref, key: string): Promise<ActResult> {
    // Iter 20: wraps Interceptor's `act <ref> --keys "<key>"` verb. Separate
    // from `act(ref, value)` because key-event dispatch is a different
    // platform-level operation than character-by-character type-fill.
    const args = ["act", ref as string, "--keys", key, "--json"];
    const result = await this.runJson(args);
    const data = unwrapData(result);
    const newUrl = typeof data["url"] === "string" ? (data["url"] as string) : undefined;
    return newUrl !== undefined ? { newUrl } : {};
  }

  async observe(): Promise<Observation> {
    const [stateResp, inspectResp] = await Promise.all([
      this.runJson(["state", "--json"]),
      this.runJson(["inspect", "--json"]),
    ]);
    const stateData = unwrapData(stateResp);
    const inspectData = unwrapData(inspectResp);
    const url = pickString(stateData, "url") ?? "";
    const title = pickString(stateData, "title");
    const tree = pickString(inspectData, "tree") ?? extractTreeAsString(inspectData["tree"]);
    const text = pickString(inspectData, "text") ?? "";
    const network = extractNetwork(inspectData["netLog"] ?? inspectData["network"] ?? inspectData["net"]);
    return {
      url,
      title,
      capturedAt: new Date().toISOString(),
      domSummary: tree.slice(0, 8000),
      textSummary: text.slice(0, 2000),
      network,
    };
  }

  async eval(script: string, world: "main" | "isolated" = "main"): Promise<string> {
    // M6: default to page context (`--main`) so actBySelector can mutate the
    // DOM. Interceptor's default isolated-world mode blocks eval even when no
    // CSP header is present.
    //
    // Failure classes (BrowserDriver.eval doc): trusted-events-required apps,
    // strict-CSP (nonce-required) apps, sandboxed iframes. M8+ CDP path is
    // mandatory for those, not optional.
    const args = world === "main" ? ["eval", script, "--main"] : ["eval", script];
    return this.runText(args);
  }

  async close(): Promise<void> {
    // No-op for Interceptor — daemon + tab persistence is managed externally.
  }

  private runJson(args: readonly string[]): Promise<Record<string, unknown>> {
    return this.runProcess(args, true) as Promise<Record<string, unknown>>;
  }

  private runText(args: readonly string[]): Promise<string> {
    return this.runProcess(args, false) as Promise<string>;
  }

  private runProcess(args: readonly string[], parseJson: boolean): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const proc = spawn(this.cliPath, args as string[], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      proc.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      proc.on("error", (err) => reject(new Error(`InterceptorDriver spawn failed: ${err.message}`)));
      proc.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`interceptor ${args.join(" ")} exited ${code}: ${stderr.trim()}`));
          return;
        }
        if (!parseJson) {
          resolve(stdout);
          return;
        }
        try {
          resolve(JSON.parse(stdout) as Record<string, unknown>);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          reject(new Error(`interceptor ${args.join(" ")} returned non-JSON: ${msg}\nstdout: ${stdout.slice(0, 200)}`));
        }
      });
    });
  }
}

function emptyEvents(): CapturedEvents {
  return {
    bookkeeping: { installedAt: "1970-01-01T00:00:00.000Z", correlationId: null, errorCount: 0, warningCount: 0, uncaughtCount: 0, mutationCount: 0, network4xxCount: 0, network5xxCount: 0, network2xxCount: 0, network3xxCount: 0 },
    errors: [],
    warnings: [],
    uncaught: [],
  };
}

function normalizeEvents(payload: CapturePayload): CapturedEvents {
  const toEvent = (raw: { ts: number; correlationId: string | null; message: string; stack?: string }): CapturedEvent => {
    const base: { ts: number; correlationId: string | null; message: string; stack?: string } = {
      ts: raw.ts,
      correlationId: raw.correlationId,
      message: raw.message,
    };
    if (raw.stack !== undefined) base.stack = raw.stack;
    return base as CapturedEvent;
  };
  return {
    bookkeeping: {
      installedAt: new Date(payload.installedAt).toISOString(),
      correlationId: payload.correlationId,
      errorCount: payload.errors.length,
      warningCount: payload.warnings.length,
      uncaughtCount: payload.uncaught.length,
      mutationCount: payload.mutationCount ?? 0,
      network4xxCount: payload.network4xxCount ?? 0,
      network5xxCount: payload.network5xxCount ?? 0,
      network2xxCount: payload.network2xxCount ?? 0,
      network3xxCount: payload.network3xxCount ?? 0,
    },
    errors: payload.errors.map(toEvent),
    warnings: payload.warnings.map(toEvent),
    uncaught: payload.uncaught.map(toEvent),
  };
}

function pickString(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key];
  return typeof v === "string" ? v : null;
}

/**
 * Interceptor wraps successful responses as `{success: true, data: {...}}`.
 * Some commands (older or simpler) return the data directly. This unwrap is
 * tolerant of both.
 */
function unwrapData(resp: Record<string, unknown>): Record<string, unknown> {
  if (resp["success"] === true && typeof resp["data"] === "object" && resp["data"] !== null) {
    return resp["data"] as Record<string, unknown>;
  }
  return resp;
}

/**
 * Best-effort: extract the first balanced top-level JSON object from mixed
 * stdout (interceptor may prefix request-id lines or emit a human tree).
 * Returns the unwrapped data envelope, or null when no JSON object is present.
 * Used by the value-fill `act` path where `--json` cannot be passed (iter-39).
 */
function tryParseJsonObject(out: string): Record<string, unknown> | null {
  const start = out.indexOf("{");
  if (start === -1) return null;
  // Walk to the matching close brace from the first '{' so trailing tree text
  // after the JSON doesn't defeat the parse.
  let depth = 0;
  for (let i = start; i < out.length; i++) {
    const ch = out[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return unwrapData(JSON.parse(out.slice(start, i + 1)) as Record<string, unknown>);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function extractTreeAsString(treeMaybe: unknown): string {
  if (typeof treeMaybe === "string") return treeMaybe;
  if (treeMaybe === null || treeMaybe === undefined) return "";
  try {
    return JSON.stringify(treeMaybe);
  } catch {
    return String(treeMaybe);
  }
}

function extractNetwork(net: unknown): readonly NetworkEntry[] {
  if (!Array.isArray(net)) return [];
  return net.map((entry): NetworkEntry => {
    const e = (entry ?? {}) as Record<string, unknown>;
    const result: { url: string; method: string; status?: number; startedAt?: string; durationMs?: number; initiator?: string } = {
      url: typeof e["url"] === "string" ? (e["url"] as string) : "",
      method: typeof e["method"] === "string" ? (e["method"] as string) : "GET",
    };
    if (typeof e["status"] === "number") result.status = e["status"] as number;
    if (typeof e["startedAt"] === "string") result.startedAt = e["startedAt"] as string;
    if (typeof e["durationMs"] === "number") result.durationMs = e["durationMs"] as number;
    if (typeof e["initiator"] === "string") result.initiator = e["initiator"] as string;
    return result as NetworkEntry;
  });
}

/**
 * `interceptor eval` returns either a raw value or a JSON wrapper. We pass our
 * IIFE script which returns a JSON.stringify(...) result, so we look for the
 * inner JSON string. The wrapper format may evolve — this helper isolates the
 * parsing.
 */
function extractEvalReturn(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === "string") return parsed;
    if (parsed !== null && typeof parsed === "object") {
      const r = (parsed as Record<string, unknown>)["result"];
      if (typeof r === "string") return r;
    }
  } catch {
    // not JSON; might be a raw string from a less-structured CLI mode.
  }
  return trimmed;
}
