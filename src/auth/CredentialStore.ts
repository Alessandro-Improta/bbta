// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 39 — CredentialStore adapter surface (auto-login for the watch).
 *
 * Same cross-platform seam shape as iter-38's Scheduler/Notifier: macOS
 * Keychain impl now; libsecret (Linux) / DPAPI (Windows) land behind this
 * interface later. Security contract every impl must honor:
 *   - secrets are stored by the OS credential service, never on bbta's disk
 *   - `setInteractive` collects the secret via the OS's own hidden prompt —
 *     the secret never enters bbta's process memory, argv, or env
 *   - no method ever throws with a secret in the message; `get` returns null
 *     for missing/unreadable items (no-creds is a state, not an error)
 */

export interface Credentials {
  readonly account: string;
  readonly secret: string;
}

export interface CredentialOpResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface CredentialStore {
  readonly name: string;
  /** null when no item exists or the store is unreadable — callers treat both as "no creds". */
  get(slug: string): Promise<Credentials | null>;
  /**
   * Store credentials for a slug, collecting the secret via the platform's
   * own interactive hidden prompt (TTY required). The account is a parameter
   * because it isn't secret; the secret never transits bbta.
   */
  setInteractive(slug: string, account: string): Promise<CredentialOpResult>;
  /** Idempotent — removing a non-existent item is ok. */
  remove(slug: string): Promise<CredentialOpResult>;
}
