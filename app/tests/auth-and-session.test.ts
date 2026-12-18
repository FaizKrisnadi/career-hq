import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Env } from "@/lib/env";
import { createMockD1, type MockD1 } from "./helpers/mock-d1";

let currentEnv: Env;

vi.mock("@/lib/env", () => ({
  getEnv: () => currentEnv,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
}));

vi.mock("next/navigation", () => ({
  redirect: () => {
    throw new Error("redirect");
  },
}));

import { timingSafeEqualBytes, timingSafeEqualStrings } from "@/lib/crypto";
import { checkEngineAuth } from "@/lib/auth";
import {
  extractCookieValue,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  verifySessionToken,
} from "@/lib/session";
import { POST as loginPost } from "@/app/api/login/route";
import { POST as logoutPost } from "@/app/api/logout/route";

describe("crypto timing-safe comparisons", () => {
  it("compares byte arrays and strings accurately regardless of length", async () => {
    expect(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
    expect(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
    expect(timingSafeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);

    expect(await timingSafeEqualStrings("secret-value", "secret-value")).toBe(true);
    expect(await timingSafeEqualStrings("secret-value", "secret-valuX")).toBe(false);
    expect(await timingSafeEqualStrings("short", "much-longer-secret")).toBe(false);
  });

  it("delegates to crypto.subtle.timingSafeEqual when present in Workers runtime", () => {
    const subtle = crypto.subtle as SubtleCrypto & {
      timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean;
    };
    const spy = vi.fn(() => true);
    const original = subtle.timingSafeEqual;
    subtle.timingSafeEqual = spy;
    try {
      const a = new Uint8Array(32).fill(7);
      const b = new Uint8Array(32).fill(7);
      expect(timingSafeEqualBytes(a, b)).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      if (original === undefined) delete subtle.timingSafeEqual;
      else subtle.timingSafeEqual = original;
    }
  });
});

describe("engine auth vs dashboard UI auth separation & revocable sessions", () => {
  let mock: MockD1;

  beforeEach(() => {
    mock = createMockD1();
    currentEnv = {
      DB: mock.d1,
      DOCS: {} as R2Bucket,
      ENGINE_API_KEY: "engine-master-key-123",
      DASHBOARD_PASSWORD: "ui-dashboard-password-456",
      SESSION_SECRET: "dedicated-hmac-session-secret-789",
      ASSETS: {} as Fetcher,
      IMAGES: {},
    };
  });

  afterEach(() => {
    mock.close();
  });

  it("checkEngineAuth accepts ENGINE_API_KEY and rejects DASHBOARD_PASSWORD", async () => {
    const okReq = new Request("https://hq.test/api/engine/tasks", {
      headers: { Authorization: "Bearer engine-master-key-123" },
    });
    expect(await checkEngineAuth(okReq)).toBeNull();

    const wrongReq = new Request("https://hq.test/api/engine/tasks", {
      headers: { Authorization: "Bearer ui-dashboard-password-456" },
    });
    const denied = await checkEngineAuth(wrongReq);
    expect(denied?.status).toBe(401);
  });

  it("login fails closed (503) when DASHBOARD_PASSWORD or SESSION_SECRET is unset", async () => {
    currentEnv.DASHBOARD_PASSWORD = undefined;
    const res1 = await loginPost(
      new Request("https://hq.test/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "engine-master-key-123" }),
      }),
    );
    expect(res1.status).toBe(503);

    currentEnv.DASHBOARD_PASSWORD = "ui-dashboard-password-456";
    currentEnv.SESSION_SECRET = undefined;
    const res2 = await loginPost(
      new Request("https://hq.test/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "ui-dashboard-password-456" }),
      }),
    );
    expect(res2.status).toBe(503);
  });

  it("login rejects ENGINE_API_KEY, issues random signed sessions, and logout revokes server-side", async () => {
    // ENGINE_API_KEY cannot log into the UI
    const badRes = await loginPost(
      new Request("https://hq.test/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "cf-connecting-ip": "1.2.3.4" },
        body: JSON.stringify({ key: "engine-master-key-123" }),
      }),
    );
    expect(badRes.status).toBe(401);

    // Valid DASHBOARD_PASSWORD succeeds twice and produces distinct random tokens
    const login = async () =>
      loginPost(
        new Request("https://hq.test/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json", "cf-connecting-ip": "1.2.3.4" },
          body: JSON.stringify({ key: "ui-dashboard-password-456" }),
        }),
      );

    const res1 = await login();
    const res2 = await login();
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    const cookie1 = res1.headers.get("set-cookie") ?? "";
    const cookie2 = res2.headers.get("set-cookie") ?? "";
    expect(cookie1).toContain("HttpOnly");
    expect(cookie1).toContain("Secure");
    expect(cookie1).toContain("SameSite=Lax");

    const token1 = extractCookieValue(cookie1.split(";")[0], SESSION_COOKIE);
    const token2 = extractCookieValue(cookie2.split(";")[0], SESSION_COOKIE);
    expect(token1).toBeTruthy();
    expect(token2).toBeTruthy();
    expect(token1).not.toBe(token2);

    // Token1 validates before logout, fails when tampered, fails after expiration
    expect(await verifySessionToken(token1)).toBe(true);
    expect(await verifySessionToken(`${token1}tampered`)).toBe(false);
    const futureSec = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS + 10;
    expect(await verifySessionToken(token1, futureSec)).toBe(false);

    // Logout with token1 revokes token1 in D1 without revoking token2
    const logoutRes = await logoutPost(
      new Request("https://hq.test/api/logout", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE}=${token1}` },
      }),
    );
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");

    // Replaying stolen token1 is now rejected server-side!
    expect(await verifySessionToken(token1)).toBe(false);
    // Independent session token2 remains valid
    expect(await verifySessionToken(token2)).toBe(true);
  });

  it("rate-limits repeated failed login attempts from the same IP with 429", async () => {
    const attempt = (ip: string, key: string) =>
      loginPost(
        new Request("https://hq.test/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
          body: JSON.stringify({ key }),
        }),
      );

    for (let i = 0; i < 4; i++) {
      expect((await attempt("9.8.7.6", "wrong-key")).status).toBe(401);
    }
    // 5th failure locks the IP and returns 429 with Retry-After
    const fifth = await attempt("9.8.7.6", "wrong-key");
    expect(fifth.status).toBe(429);
    expect(Number(fifth.headers.get("retry-after"))).toBeGreaterThan(0);

    // Even the right password is blocked while locked out
    expect((await attempt("9.8.7.6", "ui-dashboard-password-456")).status).toBe(429);

    // A different IP can still log in cleanly
    expect((await attempt("5.5.5.5", "ui-dashboard-password-456")).status).toBe(200);
  });
});
