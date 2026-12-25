import { act, renderHook, waitFor } from "@testing-library/react";
import { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCsrfToken, setCsrfToken } from "@/lib/api-client";
import { queryClient } from "@/lib/queryClient";
import { AuthProvider, useAuth } from "./use-auth";

const mockUser = {
  id: 1,
  username: "alice",
  email: "alice@example.com",
  role: "user" as const,
  license_number: null,
  clinic_name: null,
  clinic_address: null,
  is_verified: true,
  csrf_token: "initial-csrf-token",
};

function wrapper({ children }: { children: ReactNode }) {
  return <AuthProvider>{children}</AuthProvider>;
}

describe("useAuth logout", () => {
  beforeEach(() => {
    setCsrfToken(null);
    queryClient.clear();
    document.cookie = "csrf_access_token=; max-age=0; path=/";
  });

  afterEach(() => {
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("clears user, CSRF token, and query cache even when logout network call fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(mockUser), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockRejectedValueOnce(new TypeError("Network failure"));
    vi.stubGlobal("fetch", fetchMock);

    queryClient.setQueryData(["cases"], [{ id: 42 }]);
    expect(queryClient.getQueryData(["cases"])).toEqual([{ id: 42 }]);

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(result.current.user?.username).toBe("alice");
    expect(getCsrfToken()).toBe("initial-csrf-token");
    expect(sessionStorage.getItem("pawcare_csrf_token")).toBe("initial-csrf-token");

    await act(async () => {
      await result.current.logout();
    });

    expect(result.current.user).toBeNull();
    expect(getCsrfToken()).toBeNull();
    expect(sessionStorage.getItem("pawcare_csrf_token")).toBeNull();
    expect(queryClient.getQueryData(["cases"])).toBeUndefined();
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);

    const logoutCall = fetchMock.mock.calls[1];
    expect(logoutCall[0]).toBe("/api/auth/logout");
    expect((logoutCall[1]?.headers as Headers).get("X-CSRF-TOKEN")).toBe("initial-csrf-token");
    expect(errorSpy).toHaveBeenCalled();
  });

  it("clears user, CSRF token, and query cache even when logout returns 500", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(mockUser), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Server error" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    queryClient.setQueryData(["ngos"], [{ id: 7 }]);

    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.user?.username).toBe("alice");
    });

    await act(async () => {
      await result.current.logout();
    });

    expect(result.current.user).toBeNull();
    expect(getCsrfToken()).toBeNull();
    expect(sessionStorage.getItem("pawcare_csrf_token")).toBeNull();
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
  });
});
