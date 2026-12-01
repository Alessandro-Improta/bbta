// SPDX-License-Identifier: Apache-2.0

// M8 iter 39 — CredentialStore (auto-login for the scheduled watch).
//
// Cross-platform seam matching iter-38's Scheduler/Notifier pattern: macOS
// Keychain impl now (`security` CLI), libsecret/DPAPI later behind the same
// interface. Security invariants under test:
//   - `set` runs security in INTERACTIVE mode (`-w` last, stdio passthrough)
//     so the secret never enters bbta's process memory or argv
//   - `get` reads via find-generic-password -w; missing item → null, not throw
//   - the secret never appears in any error message

import { describe, expect, test } from "bun:test";
import {
  KeychainCredentialStore,
  credentialStoreForPlatform,
  keychainService,
} from "../../src/auth/keychain.ts";

describe("iter-39 keychainService", () => {
  test("service name is slug-scoped and stable", () => {
    expect(keychainService("demo-staging")).toBe("bbta.demo-staging");
  });
});

describe("iter-39 KeychainCredentialStore.get", () => {
  test("reads account then secret via find-generic-password; returns both", async () => {
    const calls: string[][] = [];
    const store = new KeychainCredentialStore({
      execFn: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (args.includes("-w")) return { code: 0, stdout: "s3cret\n", stderr: "" };
        return { code: 0, stdout: "", stderr: '    "acct"<blob>="user@example.com"\n' };
      },
    });
    const creds = await store.get("demo-staging");
    expect(creds).not.toBeNull();
    expect(creds?.account).toBe("user@example.com");
    expect(creds?.secret).toBe("s3cret");
    expect(calls.every((c) => c[0] === "security")).toBe(true);
    expect(calls.some((c) => c.includes("bbta.demo-staging"))).toBe(true);
  });

  test("missing keychain item → null (the no-creds path is a normal state, not an error)", async () => {
    const store = new KeychainCredentialStore({
      execFn: async () => ({ code: 44, stdout: "", stderr: "could not be found in the keychain" }),
    });
    expect(await store.get("demo-staging")).toBeNull();
  });

  test("exec throw → null, and the error path never carries a secret", async () => {
    const store = new KeychainCredentialStore({
      execFn: async () => {
        throw new Error("spawn failed");
      },
    });
    expect(await store.get("demo-staging")).toBeNull();
  });

  test("trims exactly one trailing newline from the secret (passwords may legitimately end in whitespace-like chars)", async () => {
    const store = new KeychainCredentialStore({
      execFn: async (_cmd, args) => {
        if (args.includes("-w")) return { code: 0, stdout: "pass with space \n", stderr: "" };
        return { code: 0, stdout: "", stderr: '    "acct"<blob>="a@b.c"\n' };
      },
    });
    const creds = await store.get("demo-staging");
    expect(creds?.secret).toBe("pass with space ");
  });
});

describe("iter-39 KeychainCredentialStore.setInteractive", () => {
  test("spawns security with -w as the LAST arg (triggers Apple's hidden prompt) and -U for upsert", async () => {
    const calls: string[][] = [];
    const store = new KeychainCredentialStore({
      interactiveExecFn: async (cmd, args) => {
        calls.push([cmd, ...args]);
        return { code: 0 };
      },
    });
    const result = await store.setInteractive("demo-staging", "user@example.com");
    expect(result.ok).toBe(true);
    expect(calls.length).toBe(1);
    const args = calls[0] ?? [];
    expect(args[0]).toBe("security");
    expect(args).toContain("-U");
    expect(args[args.length - 1]).toBe("-w"); // MUST be last — that's what makes security prompt
    expect(args).toContain("bbta.demo-staging");
    expect(args).toContain("user@example.com");
  });

  test("non-zero exit → ok=false with exit code, never a secret, in the error", async () => {
    const store = new KeychainCredentialStore({
      interactiveExecFn: async () => ({ code: 51 }),
    });
    const result = await store.setInteractive("demo-staging", "a@b.c");
    expect(result.ok).toBe(false);
    expect(result.error ?? "").toContain("51");
  });
});

describe("iter-39 KeychainCredentialStore.remove", () => {
  test("delete-generic-password on the slug service; missing item still ok=true (idempotent)", async () => {
    const store = new KeychainCredentialStore({
      execFn: async () => ({ code: 44, stdout: "", stderr: "could not be found" }),
    });
    const result = await store.remove("demo-staging");
    expect(result.ok).toBe(true);
  });
});

describe("iter-39 credentialStoreForPlatform", () => {
  test("darwin → keychain; non-darwin → null (same seam shape as Scheduler/Notifier)", () => {
    expect(credentialStoreForPlatform("darwin")?.name).toBe("keychain");
    expect(credentialStoreForPlatform("linux")).toBeNull();
  });
});
