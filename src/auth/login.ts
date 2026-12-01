// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 39 — attemptLogin: one scripted pass at the login wall.
 *
 * Heuristic targets the iter-35-documented target-site login shape (email
 * textbox + password input + "Sign In" button) but stays generic: account =
 * first non-password textbox (prefer type=email / email-ish label), secret =
 * the password-typed element, submit = button labeled like sign-in (fallback:
 * Enter on the password field — iter-20 dispatchKey primitive).
 *
 * Policy guarantees:
 *   - never acts unless a password element is present (no arbitrary-form fills)
 *   - exactly ONE attempt per call — retry policy belongs to the caller
 *     (one watch pass = one attempt; cadence is the retry loop)
 *   - the secret never appears in any returned reason string
 *
 * Known ceiling (iter-15 record): isTrusted-gated handlers may ignore
 * synthetic fill/click. If staging's form is gated, the attempt fails honestly
 * (wall still present) and the watch alerts — same outcome as no-creds, plus
 * diagnostic signal in the reason.
 */

import { asRef } from "../drivers/BrowserDriver.ts";
import { extractInteractiveElements, type DiscoveredElement } from "../coverage/elementDiscovery.ts";
import type { Credentials } from "./CredentialStore.ts";

/** The minimal driver slice attemptLogin needs — keeps fakes trivial. */
export interface LoginDriver {
  open(url: string): Promise<{ url: string; title: string | null }>;
  observe(): Promise<{ domSummary: string }>;
  act(ref: ReturnType<typeof asRef>, value?: string): Promise<unknown>;
  dispatchKey(ref: ReturnType<typeof asRef>, key: string): Promise<unknown>;
}

export interface LoginElements {
  readonly accountRef: string;
  readonly passwordRef: string;
  /** null when no sign-in-ish button exists — caller falls back to Enter. */
  readonly submitRef: string | null;
}

export interface LoginResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface LoginOpts {
  /** Injected settle between submit and re-observe (default 2s real sleep). */
  readonly settleFn?: () => Promise<void>;
}

const SUBMIT_LABEL_RE = /sign[ -]?in|log[ -]?in|submit|continue/i;
const ACCOUNT_LABEL_RE = /e-?mail|user/i;

function isPassword(el: DiscoveredElement): boolean {
  return (el.attributes["type"] ?? "").toLowerCase() === "password";
}

export function pickLoginElements(els: readonly DiscoveredElement[]): LoginElements | null {
  const password = els.find(isPassword);
  if (password === undefined) return null;

  const textboxes = els.filter((el) => el.kind === "textbox" && !isPassword(el));
  // Prefer an email-typed or email/user-labeled textbox; fall back to the first.
  const account =
    textboxes.find((el) => (el.attributes["type"] ?? "").toLowerCase() === "email") ??
    textboxes.find((el) => ACCOUNT_LABEL_RE.test(el.label ?? "")) ??
    textboxes[0];
  if (account === undefined) return null;

  const submit = els.find((el) => el.kind === "button" && SUBMIT_LABEL_RE.test(el.label ?? ""));
  return { accountRef: account.ref, passwordRef: password.ref, submitRef: submit?.ref ?? null };
}

const defaultSettle = (): Promise<void> => new Promise((r) => setTimeout(r, 2000));

export async function attemptLogin(
  driver: LoginDriver,
  baseUrl: string,
  creds: Credentials,
  opts?: LoginOpts,
): Promise<LoginResult> {
  const settle = opts?.settleFn ?? defaultSettle;
  try {
    await driver.open(baseUrl);
    const before = await driver.observe();
    const els = extractInteractiveElements(before.domSummary);
    const picked = pickLoginElements(els);
    if (picked === null) {
      return { ok: false, reason: "no login form on entry state — nothing to fill" };
    }

    await driver.act(asRef(picked.accountRef), creds.account);
    await driver.act(asRef(picked.passwordRef), creds.secret);
    if (picked.submitRef !== null) {
      await driver.act(asRef(picked.submitRef));
    } else {
      await driver.dispatchKey(asRef(picked.passwordRef), "Enter");
    }

    await settle();
    const after = await driver.observe();
    const wallAfter = pickLoginElements(extractInteractiveElements(after.domSummary)) !== null;
    if (wallAfter) {
      return { ok: false, reason: "login wall still present after submit (wrong credentials, or isTrusted-gated form)" };
    }
    return { ok: true };
  } catch (err) {
    // Secret-redaction guarantee: only the error's own message surfaces, and
    // the secret is never interpolated into anything attemptLogin constructs.
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `login attempt errored: ${msg}` };
  }
}
