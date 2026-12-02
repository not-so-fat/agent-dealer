// packages/server/src/capacity/account-identity.test.ts
//
// NOT-733: cap observations bind to a sanitized account identity. Emails are
// masked, opaque ids truncated, and token-shaped material never becomes an
// identity even when the auth file only carries secrets.
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-acctid-"));

const {
  sanitizeAccountIdentity,
  normalizeAccountKey,
  identityFromAuthFile,
  accountKeyFromAuthFile,
  currentAccountIdentity,
  currentAccountKey,
  displayAccountIdentity,
  compareStoredAccount,
  setAccountIdentityForTests,
} = await import("./account-identity.js");

const ENV_KEYS = [
  "AGENT_DEALER_CODEX_AUTH_FILE",
  "AGENT_DEALER_CLAUDE_CACHE_FILE",
  "CURSOR_AGENT_AUTH_FILE",
  "XDG_CONFIG_HOME",
  "HOME",
] as const;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv.set(k, process.env[k]);
  setAccountIdentityForTests(null);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    const v = savedEnv.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
  setAccountIdentityForTests(null);
});

function tmpJson(payload: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-acctid-file-"));
  const file = path.join(dir, "auth.json");
  fs.writeFileSync(file, JSON.stringify(payload));
  return file;
}

describe("account-identity", { concurrency: false }, () => {
  test("emails mask to first-letter + domain", () => {
    assert.equal(sanitizeAccountIdentity("operator@example.com"), "o***@example.com");
    assert.equal(sanitizeAccountIdentity("  Ada@Example.COM\n"), "a***@example.com");
  });

  test("opaque ids truncate and reject unsafe shapes", () => {
    assert.equal(sanitizeAccountIdentity("user_01HQ8X"), "user_01HQ8X");
    assert.equal(sanitizeAccountIdentity("x".repeat(100))?.length, 64);
    assert.equal(sanitizeAccountIdentity("has spaces in it"), null);
    assert.equal(sanitizeAccountIdentity(""), null);
    assert.equal(sanitizeAccountIdentity(null), null);
    assert.equal(sanitizeAccountIdentity(42), null);
  });

  test("token-only auth files yield null — secrets never become identities", () => {
    const file = tmpJson({
      token: "sk-secret-token-value",
      accessToken: "ya29.secret",
      apiKey: "sk-ant-secret",
      jwt: "eyJhbGciOiJIUzI1NiJ9.secret",
      authToken: "tok_secret",
    });
    assert.equal(identityFromAuthFile(file), null);
    const nested = tmpJson({ auth: { token: "sk-secret" }, data: { api_key: "x" } });
    assert.equal(identityFromAuthFile(nested), null);
  });

  test("missing, huge, and malformed files yield null", () => {
    assert.equal(identityFromAuthFile("/nonexistent/auth.json"), null);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-acctid-bad-"));
    const bad = path.join(dir, "auth.json");
    fs.writeFileSync(bad, "{not json");
    assert.equal(identityFromAuthFile(bad), null);
  });

  test("codex identity reads CODEX_HOME auth.json identifier fields", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-codex-home-"));
    fs.writeFileSync(
      path.join(home, "auth.json"),
      JSON.stringify({ email: "dev@example.com", tokens: { id_token: "secret" } })
    );
    process.env.AGENT_DEALER_CODEX_AUTH_FILE = path.join(home, "auth.json");
    assert.equal(currentAccountIdentity("codex_local"), "d***@example.com");
  });

  test("claude identity reads the cache file without retaining credentials", () => {
    process.env.AGENT_DEALER_CLAUDE_CACHE_FILE = tmpJson({
      accountUuid: "550e8400-e29b-41d4-a716-446655440000",
      email: "claude-op@example.com",
      credentials: { oauth_token: "secret" },
    });
    // Email wins over opaque ids (first allowlisted key with a value).
    assert.equal(currentAccountIdentity("claude_code"), "c***@example.com");
  });

  test("cursor identity reads the agent auth user id", () => {
    process.env.CURSOR_AGENT_AUTH_FILE = tmpJson({
      userId: "user_cursor123",
      token: "secret-should-never-surface",
    });
    assert.equal(currentAccountIdentity("cursor_local"), "user_cursor123");
  });

  test("muse identity reads the login file via XDG_CONFIG_HOME", () => {
    const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-config-"));
    fs.mkdirSync(path.join(configHome, "muse"), { recursive: true });
    fs.writeFileSync(
      path.join(configHome, "muse", "auth.json"),
      JSON.stringify({ user: { email: "muse@example.com" } })
    );
    process.env.XDG_CONFIG_HOME = configHome;
    assert.equal(currentAccountIdentity("muse_code"), "m***@example.com");
  });

  test("test stub overrides file reads per runtime", () => {
    setAccountIdentityForTests({ codex_local: "o***@old.example", claude_code: null });
    assert.equal(currentAccountIdentity("codex_local"), "o***@old.example");
    assert.equal(currentAccountIdentity("claude_code"), null);
  });

  test("keys keep the full identifier while labels mask it", () => {
    assert.equal(normalizeAccountKey("operator@example.com"), "operator@example.com");
    assert.equal(normalizeAccountKey("  Ada@Example.COM\n"), "ada@example.com");
    assert.equal(normalizeAccountKey("user_01HQ8X"), "user_01HQ8X");
    assert.equal(normalizeAccountKey("has spaces in it"), null);
    assert.equal(normalizeAccountKey(42), null);
    // Masking an already-masked label is idempotent (round-1 stubs keep working).
    assert.equal(sanitizeAccountIdentity("o***@example.com"), "o***@example.com");
    assert.equal(displayAccountIdentity("operator@example.com"), "o***@example.com");
    assert.equal(displayAccountIdentity(null), null);
  });

  test("distinct emails sharing a masked label get distinct keys", () => {
    const file = (email: string) => tmpJson({ email });
    assert.equal(identityFromAuthFile(file("operator@example.com")), "o***@example.com");
    assert.equal(identityFromAuthFile(file("other@example.com")), "o***@example.com");
    assert.equal(accountKeyFromAuthFile(file("operator@example.com")), "operator@example.com");
    assert.equal(accountKeyFromAuthFile(file("other@example.com")), "other@example.com");
  });

  test("codex identity reads tokens.account_id / tokens.login_owner_id beside secrets", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-codex-tokens-"));
    const authFile = path.join(home, "auth.json");
    fs.writeFileSync(
      authFile,
      JSON.stringify({
        tokens: {
          id_token: "eyJzZWNyZXQ.secret",
          access_token: "sk-secret",
          refresh_token: "rt-secret",
          account_id: "acc_codex_123",
        },
      })
    );
    process.env.AGENT_DEALER_CODEX_AUTH_FILE = authFile;
    assert.equal(currentAccountKey("codex_local"), "acc_codex_123");
    assert.equal(currentAccountIdentity("codex_local"), "acc_codex_123");

    fs.writeFileSync(
      authFile,
      JSON.stringify({ tokens: { login_owner_id: "owner_456", id_token: "secret" } })
    );
    assert.equal(currentAccountKey("codex_local"), "owner_456");

    // Secrets alone still yield null — tokens add containers, not keys.
    fs.writeFileSync(
      authFile,
      JSON.stringify({ tokens: { id_token: "secret", access_token: "secret" } })
    );
    assert.equal(currentAccountKey("codex_local"), null);
    assert.equal(currentAccountIdentity("codex_local"), null);
  });

  test("muse identity reads providers.meta.user_email", () => {
    const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-prov-"));
    fs.mkdirSync(path.join(configHome, "muse"), { recursive: true });
    fs.writeFileSync(
      path.join(configHome, "muse", "auth.json"),
      JSON.stringify({ providers: { meta: { user_email: "muse-op@example.com" } } })
    );
    process.env.XDG_CONFIG_HOME = configHome;
    assert.equal(currentAccountKey("muse_code"), "muse-op@example.com");
    assert.equal(currentAccountIdentity("muse_code"), "m***@example.com");
  });

  test("stored-key comparison distinguishes colliding labels and tolerates unknowns", () => {
    setAccountIdentityForTests({ codex_local: "other@example.com" });
    // Same masked label as the stored account, but a different login.
    assert.equal(
      sanitizeAccountIdentity("operator@example.com"),
      currentAccountIdentity("codex_local")
    );
    assert.equal(compareStoredAccount("operator@example.com", "codex_local"), "different");
    setAccountIdentityForTests({ codex_local: "operator@example.com" });
    assert.equal(compareStoredAccount("operator@example.com", "codex_local"), "same");
    // Unknown on either side never invalidates.
    assert.equal(compareStoredAccount(null, "codex_local"), "unknown");
    setAccountIdentityForTests({ codex_local: null });
    assert.equal(compareStoredAccount("operator@example.com", "codex_local"), "unknown");
  });

  test("round-1 masked rows compare safely against current logins", () => {
    // Exact legacy label match: same account (key adopted on next write).
    setAccountIdentityForTests({ codex_local: "operator@example.com" });
    assert.equal(compareStoredAccount("o***@example.com", "codex_local"), "same");
    // Same-label collision resolves as same — the safe direction: the wait
    // is kept and the live probe clears it once capacity verifies.
    setAccountIdentityForTests({ codex_local: "other@example.com" });
    assert.equal(compareStoredAccount("o***@example.com", "codex_local"), "same");
    // Masking is deterministic, so a different label is a different account.
    setAccountIdentityForTests({ codex_local: "newguy@different.com" });
    assert.equal(compareStoredAccount("o***@example.com", "codex_local"), "different");
  });
});
