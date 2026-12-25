import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch, setCsrfToken } from "./api-client";

function makeAbortRejectingFetch() {
  return vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(new DOMException("The operation was aborted.", "AbortError"));
        return;
      }
      signal?.addEventListener(
        "abort",
        () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        },
        { once: true }
      );
    });
  });
}

describe("apiFetch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setCsrfToken(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("still applies timeout when caller passes its own abort signal", async () => {
    const fetchMock = makeAbortRejectingFetch();
    vi.stubGlobal("fetch", fetchMock);

    const callerController = new AbortController();
    const requestPromise = apiFetch("/cases", {
      signal: callerController.signal,
      timeoutMs: 1000,
      retries: 0,
    });
    const assertion = expect(requestPromise).rejects.toThrow("Request to /cases timed out after 1s");

    await vi.advanceTimersByTimeAsync(1000);
    await assertion;

    expect(callerController.signal.aborted).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops retrying when caller aborts during an in-flight GET request", async () => {
    const fetchMock = makeAbortRejectingFetch();
    vi.stubGlobal("fetch", fetchMock);

    const callerController = new AbortController();
    const requestPromise = apiFetch("/cases", {
      method: "GET",
      signal: callerController.signal,
      timeoutMs: 10000,
      retries: 2,
    });
    const assertion = expect(requestPromise).rejects.toThrow();

    callerController.abort();
    await vi.advanceTimersByTimeAsync(5000);
    await assertion;

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry when caller signal is already aborted before calling apiFetch", async () => {
    const fetchMock = makeAbortRejectingFetch();
    vi.stubGlobal("fetch", fetchMock);

    const callerController = new AbortController();
    callerController.abort();

    const requestPromise = apiFetch("/cases", {
      method: "GET",
      signal: callerController.signal,
      timeoutMs: 10000,
      retries: 2,
    });

    await expect(requestPromise).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries transient 502/503/504 GET responses and succeeds on subsequent 200", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const requestPromise = apiFetch("/cases", {
      method: "GET",
      retries: 2,
      timeoutMs: 5000,
    });

    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(1000);
    const response = await requestPromise;

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries transient 504 GET responses up to max attempts", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("gateway timeout", { status: 504 }))
      .mockResolvedValueOnce(new Response("gateway timeout", { status: 504 }));
    vi.stubGlobal("fetch", fetchMock);

    const requestPromise = apiFetch("/cases", {
      method: "GET",
      retries: 1,
      timeoutMs: 5000,
    });

    await vi.advanceTimersByTimeAsync(500);
    const response = await requestPromise;

    expect(response.status).toBe(504);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries transient network error on GET and succeeds on retry", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const requestPromise = apiFetch("/cases", {
      method: "GET",
      retries: 1,
      timeoutMs: 5000,
    });

    await vi.advanceTimersByTimeAsync(500);
    const response = await requestPromise;

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry POST requests on transient 503 responses", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await apiFetch("/pets", {
      method: "POST",
      retries: 2,
      timeoutMs: 5000,
    });

    expect(response.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
