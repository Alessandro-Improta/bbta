// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 39 — macOS Keychain CredentialStore via the `security` CLI.
 *
 * Live-verified mechanics (2026-06-02):
 *   - `security add-generic-password -U -a <acct> -s <svc> -w` with -w as the
 *     LAST argument prompts interactively with hidden input ("Use of the -p or
 *     -w options is insecure. Specify -w as the last option to be prompted." —
 *     security's own help). stdio passthrough → the secret goes keyboard →
 *     Keychain without entering bbta's memory or argv.
 *   - `security find-generic-password -s <svc> -w` prints the secret to stdout.
 *   - `security find-generic-password -s <svc>` prints attributes (incl.
 *     "acct"<blob>="...") to STDERR, not stdout.
 *   - missing item → exit 44, "could not be found in the keychain".
 */

import { spawn } from "node:child_process";
import type { CredentialOpResult, Credentials, CredentialStore } from "./CredentialStore.ts";

export type KeychainExecFn = (
  cmd: string,
  args: readonly string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** stdio-passthrough exec for the interactive set path (security prompts on the user's TTY). */
export type KeychainInteractiveExecFn = (
  cmd: string,
  args: readonly string[],
) => Promise<{ code: number }>;

export function keychainService(slug: string): string {
  return `bbta.${slug}`;
}

const defaultExec: KeychainExecFn = (cmd, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args as string[], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });

const defaultInteractiveExec: KeychainInteractiveExecFn = (cmd, args) =>
  new Promise((resolve, reject) => {
    // stdio inherit: security's hidden password prompt talks to the user's
    // terminal directly. bbta never sees the secret.
    const child = spawn(cmd, args as string[], { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1 }));
  });

export interface KeychainCredentialStoreOpts {
  readonly execFn?: KeychainExecFn;
  readonly interactiveExecFn?: KeychainInteractiveExecFn;
}

export class KeychainCredentialStore implements CredentialStore {
  readonly name = "keychain";
  private readonly exec: KeychainExecFn;
  private readonly interactiveExec: KeychainInteractiveExecFn;

  constructor(opts?: KeychainCredentialStoreOpts) {
    this.exec = opts?.execFn ?? defaultExec;
    this.interactiveExec = opts?.interactiveExecFn ?? defaultInteractiveExec;
  }

  async get(slug: string): Promise<Credentials | null> {
    try {
      const service = keychainService(slug);
      // Attribute read first (acct lands on stderr), then the secret.
      const attrs = await this.exec("security", ["find-generic-password", "-s", service]);
      if (attrs.code !== 0) return null;
      const acctMatch = /"acct"<blob>="([^"]*)"/.exec(attrs.stderr + attrs.stdout);
      const account = acctMatch?.[1];
      if (account === undefined || account === "") return null;
      const secretRes = await this.exec("security", ["find-generic-password", "-s", service, "-w"]);
      if (secretRes.code !== 0) return null;
      // Trim exactly the one trailing newline `security -w` appends — a
      // password legitimately ending in whitespace must survive.
      const secret = secretRes.stdout.replace(/\n$/, "");
      if (secret === "") return null;
      return { account, secret };
    } catch {
      // Keychain locked / spawn failure → "no creds known". Never throw a
      // path that could carry secret material into logs.
      return null;
    }
  }

  async setInteractive(slug: string, account: string): Promise<CredentialOpResult> {
    try {
      // -w MUST be last: that is what makes `security` prompt with hidden
      // input instead of expecting the password in argv (visible in ps).
      const result = await this.interactiveExec("security", [
        "add-generic-password",
        "-U",
        "-a",
        account,
        "-s",
        keychainService(slug),
        "-w",
      ]);
      if (result.code !== 0) {
        return { ok: false, error: `security add-generic-password exit ${result.code}` };
      }
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    }
  }

  async remove(slug: string): Promise<CredentialOpResult> {
    try {
      const result = await this.exec("security", ["delete-generic-password", "-s", keychainService(slug)]);
      // Exit 44 = not found → idempotent ok.
      if (result.code !== 0 && !result.stderr.includes("could not be found")) {
        return { ok: false, error: `security delete-generic-password exit ${result.code}` };
      }
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    }
  }
}

/** Platform factory — same seam shape as schedulerForPlatform/notifierForPlatform. */
export function credentialStoreForPlatform(platform: NodeJS.Platform = process.platform): CredentialStore | null {
  if (platform === "darwin") return new KeychainCredentialStore();
  return null;
}
