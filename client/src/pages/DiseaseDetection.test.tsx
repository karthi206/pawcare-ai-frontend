import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DiseaseDetection from "./DiseaseDetection";

const toastMock = vi.fn();

type MockUser = { id: number; username: string; role: "user" | "vet" | "admin" } | null;

let authState: { user: MockUser; isLoading: boolean } = {
  user: { id: 1, username: "tester", role: "user" },
  isLoading: false,
};

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => authState,
}));

vi.mock("wouter", () => ({
  useLocation: () => ["/detect", vi.fn()],
}));

vi.mock("@/lib/geocoding", () => ({
  reverseGeocode: vi.fn().mockResolvedValue(null),
}));

const QUEUE_STORAGE_KEY = "pawcare_offline_queue";
const SAMPLE_DATA_URL =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=";

function setOnlineStatus(online: boolean) {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value: online,
  });
}

function makeQueuedItem(id: string, options?: { filename?: string; ownerKey?: string | null }) {
  const item: Record<string, unknown> = {
    id,
    imageDataUrl: SAMPLE_DATA_URL,
    filename: options?.filename ?? `${id}.jpg`,
    location: "Chennai",
    queuedAt: "2026-12-25T10:00:00.000Z",
  };
  if (options?.ownerKey === undefined) {
    item.ownerKey = "user:1";
  } else if (options.ownerKey !== null) {
    item.ownerKey = options.ownerKey;
  }
  return item;
}

function readQueue(): Array<{ id: string; filename: string; ownerKey?: string }> {
  const raw = localStorage.getItem(QUEUE_STORAGE_KEY);
  return raw ? JSON.parse(raw) : [];
}

function uploadedFilenames(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls.map((call) => {
    const body = call[1]?.body as FormData | undefined;
    const file = body?.get("image") as File | null;
    return file?.name ?? "";
  });
}

describe("DiseaseDetection uploads and offline queue", () => {
  beforeEach(() => {
    toastMock.mockReset();
    localStorage.clear();
    setOnlineStatus(true);
    authState = {
      user: { id: 1, username: "tester", role: "user" },
      isLoading: false,
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends only one upload request when Analyze Image is clicked rapidly", async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(<DiseaseDetection />);
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "dog.jpg", {
      type: "image/jpeg",
    });

    fireEvent.change(fileInput, { target: { files: [file] } });

    const button = await screen.findByRole("button", { name: "Analyze Image" });
    await waitFor(() => {
      expect(button).toBeEnabled();
    });

    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      resolveFetch(
        new Response(
          JSON.stringify({ prediction: "Healthy", confidence: 0.95, case_id: 1 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
    });

    expect(await screen.findByText("Detection Result")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps failed queued items and removes only succeeded items during sync", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    setOnlineStatus(false);
    localStorage.setItem(
      QUEUE_STORAGE_KEY,
      JSON.stringify([makeQueuedItem("item-1"), makeQueuedItem("item-2")])
    );

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("server error", { status: 500 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ prediction: "Healthy", confidence: 0.9 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    render(<DiseaseDetection />);
    expect(await screen.findByText("2 case(s) waiting to sync.")).toBeInTheDocument();

    act(() => {
      setOnlineStatus(true);
      window.dispatchEvent(new Event("online"));
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(readQueue().map((item) => item.id)).toEqual(["item-1"]);
    });

    expect(await screen.findByText("1 case(s) waiting to sync.")).toBeInTheDocument();
    expect(errorSpy).toHaveBeenCalled();
  });

  it("keeps all queued items when sync encounters network errors", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    setOnlineStatus(false);
    localStorage.setItem(
      QUEUE_STORAGE_KEY,
      JSON.stringify([makeQueuedItem("item-a"), makeQueuedItem("item-b")])
    );

    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Offline"));
    vi.stubGlobal("fetch", fetchMock);

    render(<DiseaseDetection />);
    expect(await screen.findByText("2 case(s) waiting to sync.")).toBeInTheDocument();

    act(() => {
      setOnlineStatus(true);
      window.dispatchEvent(new Event("online"));
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    expect(readQueue().map((item) => item.id)).toEqual(["item-a", "item-b"]);
    expect(screen.getByText("2 case(s) waiting to sync.")).toBeInTheDocument();
    expect(errorSpy).toHaveBeenCalled();
  });

  it("alerts the user instead of silently dropping a 422-rejected item and still syncs others", async () => {
    setOnlineStatus(false);
    localStorage.setItem(
      QUEUE_STORAGE_KEY,
      JSON.stringify([makeQueuedItem("not-dog"), makeQueuedItem("valid-dog")])
    );

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Not recognized as a dog." }), {
          status: 422,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ prediction: "Dermatitis", confidence: 0.88 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    render(<DiseaseDetection />);
    expect(await screen.findByText("2 case(s) waiting to sync.")).toBeInTheDocument();

    act(() => {
      setOnlineStatus(true);
      window.dispatchEvent(new Event("online"));
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(readQueue()).toEqual([]);
    });

    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "One queued upload couldn't be processed",
        description: "Not recognized as a dog.",
        variant: "destructive",
      })
    );
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Synced offline uploads",
        description: "1 case(s) uploaded successfully.",
      })
    );
  });

  it("syncs saved queued uploads on mount when already online without sending any item twice", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    setOnlineStatus(true);
    localStorage.setItem(
      QUEUE_STORAGE_KEY,
      JSON.stringify([makeQueuedItem("mount-1"), makeQueuedItem("mount-2")])
    );

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("server error", { status: 500 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ prediction: "Healthy", confidence: 0.92 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    render(<DiseaseDetection />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(readQueue().map((item) => item.id)).toEqual(["mount-1"]);
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readQueue().map((item) => item.id)).toEqual(["mount-1"]);
    expect(screen.getByText("1 case(s) waiting to sync.")).toBeInTheDocument();
    expect(errorSpy).toHaveBeenCalled();
  });

  it("does not sync until auth loading completes", async () => {
    authState = { user: null, isLoading: true };
    localStorage.setItem(
      QUEUE_STORAGE_KEY,
      JSON.stringify([makeQueuedItem("alice-item", { ownerKey: "user:1" })])
    );

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ prediction: "Healthy", confidence: 0.91 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(<DiseaseDetection />);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readQueue().map((item) => item.id)).toEqual(["alice-item"]);

    authState = { user: { id: 1, username: "alice", role: "user" }, isLoading: false };
    rerender(<DiseaseDetection />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(readQueue()).toEqual([]);
    });
    expect(uploadedFilenames(fetchMock)).toEqual(["alice-item.jpg"]);
  });

  it("syncs only the active user's queued items and leaves other accounts and guest items untouched", async () => {
    localStorage.setItem(
      QUEUE_STORAGE_KEY,
      JSON.stringify([
        makeQueuedItem("user1-case", { ownerKey: "user:1" }),
        makeQueuedItem("user2-case", { ownerKey: "user:2" }),
        makeQueuedItem("guest-case", { ownerKey: "guest" }),
      ])
    );

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ prediction: "Healthy", confidence: 0.9 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<DiseaseDetection />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(readQueue().map((item) => item.id)).toEqual(["user2-case", "guest-case"]);
    });

    expect(uploadedFilenames(fetchMock)).toEqual(["user1-case.jpg"]);
  });

  it("aborts and preserves previous user's items on account switch while syncing only the new user's items", async () => {
    localStorage.setItem(
      QUEUE_STORAGE_KEY,
      JSON.stringify([
        makeQueuedItem("u1-first", { ownerKey: "user:1" }),
        makeQueuedItem("u1-second", { ownerKey: "user:1" }),
        makeQueuedItem("u2-only", { ownerKey: "user:2" }),
      ])
    );

    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const file = (init?.body as FormData | undefined)?.get("image") as File | null;
      if (file?.name === "u1-first.jpg") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true }
          );
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ prediction: "Healthy", confidence: 0.9 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(<DiseaseDetection />);

    await waitFor(() => {
      expect(uploadedFilenames(fetchMock)).toEqual(["u1-first.jpg"]);
    });

    authState = { user: { id: 2, username: "bob", role: "user" }, isLoading: false };
    rerender(<DiseaseDetection />);

    await waitFor(() => {
      expect(uploadedFilenames(fetchMock)).toContain("u2-only.jpg");
      expect(readQueue().map((item) => item.id)).toEqual(["u1-first", "u1-second"]);
    });

    expect(uploadedFilenames(fetchMock)).not.toContain("u1-second.jpg");
  });

  it("does not delete or send a logged-out user's queued cases after switching to guest", async () => {
    setOnlineStatus(false);
    localStorage.setItem(
      QUEUE_STORAGE_KEY,
      JSON.stringify([makeQueuedItem("u1-private", { ownerKey: "user:1" })])
    );

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(<DiseaseDetection />);
    expect(await screen.findByText("1 case(s) waiting to sync.")).toBeInTheDocument();

    authState = { user: null, isLoading: false };
    rerender(<DiseaseDetection />);

    act(() => {
      setOnlineStatus(true);
      window.dispatchEvent(new Event("online"));
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(readQueue().map((item) => item.id)).toEqual(["u1-private"]);
    expect(screen.queryByText("1 case(s) waiting to sync.")).not.toBeInTheDocument();
  });

  it("tags newly queued offline uploads with the active owner identity", async () => {
    setOnlineStatus(false);
    authState = { user: { id: 7, username: "seven", role: "user" }, isLoading: false };

    const { container, rerender } = render(<DiseaseDetection />);
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const userFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "user-dog.jpg", {
      type: "image/jpeg",
    });

    fireEvent.change(fileInput, { target: { files: [userFile] } });
    const firstButton = await screen.findByRole("button", { name: "Analyze Image" });
    await waitFor(() => {
      expect(firstButton).toBeEnabled();
    });
    fireEvent.click(firstButton);

    await waitFor(() => {
      expect(readQueue()).toHaveLength(1);
    });
    expect(readQueue()[0]).toMatchObject({ filename: "user-dog.jpg", ownerKey: "user:7" });

    authState = { user: null, isLoading: false };
    rerender(<DiseaseDetection />);

    const guestFileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const guestFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "guest-dog.jpg", {
      type: "image/jpeg",
    });
    fireEvent.change(guestFileInput, { target: { files: [guestFile] } });
    const secondButton = await screen.findByRole("button", { name: "Analyze Image" });
    await waitFor(() => {
      expect(secondButton).toBeEnabled();
    });
    fireEvent.click(secondButton);

    await waitFor(() => {
      expect(readQueue()).toHaveLength(2);
    });
    expect(readQueue()[1]).toMatchObject({ filename: "guest-dog.jpg", ownerKey: "guest" });
  });

  it("keeps legacy unowned queued items unsent until the user chooses to upload or discard", async () => {
    localStorage.setItem(
      QUEUE_STORAGE_KEY,
      JSON.stringify([
        makeQueuedItem("legacy-item", { ownerKey: null }),
        makeQueuedItem("other-user-item", { ownerKey: "user:2" }),
      ])
    );

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ prediction: "Healthy", confidence: 0.9 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const { unmount } = render(<DiseaseDetection />);
    expect(
      await screen.findByText(/1 previously saved case\(s\) have no account owner/i)
    ).toBeInTheDocument();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readQueue().map((item) => item.id)).toEqual(["legacy-item", "other-user-item"]);

    // Choice 1: user chooses to upload unowned item under current account
    fireEvent.click(screen.getByRole("button", { name: "Upload as tester" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(readQueue().map((item) => item.id)).toEqual(["other-user-item"]);
    });
    expect(uploadedFilenames(fetchMock)).toEqual(["legacy-item.jpg"]);

    unmount();

    // Choice 2: user chooses to discard unowned item without affecting other users' items
    localStorage.setItem(
      QUEUE_STORAGE_KEY,
      JSON.stringify([
        makeQueuedItem("legacy-discard", { ownerKey: null }),
        makeQueuedItem("user2-keep", { ownerKey: "user:2" }),
      ])
    );
    fetchMock.mockClear();

    render(<DiseaseDetection />);
    expect(
      await screen.findByText(/1 previously saved case\(s\) have no account owner/i)
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));

    await waitFor(() => {
      expect(readQueue().map((item) => item.id)).toEqual(["user2-keep"]);
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
