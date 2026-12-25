import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DiseaseDetection from "./DiseaseDetection";

const toastMock = vi.fn();

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: 1, username: "tester", role: "user" } }),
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

function makeQueuedItem(id: string, filename = `${id}.jpg`) {
  return {
    id,
    imageDataUrl: SAMPLE_DATA_URL,
    filename,
    location: "Chennai",
    queuedAt: "2026-12-25T10:00:00.000Z",
  };
}

function readQueue(): Array<{ id: string; filename: string }> {
  const raw = localStorage.getItem(QUEUE_STORAGE_KEY);
  return raw ? JSON.parse(raw) : [];
}

describe("DiseaseDetection uploads and offline queue", () => {
  beforeEach(() => {
    toastMock.mockReset();
    localStorage.clear();
    setOnlineStatus(true);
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

    // Rapid synchronous clicks before React finishes re-rendering disabled state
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

    // Wait a tick to ensure queue shrinkage (2 -> 1) does not trigger a duplicate sync pass
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readQueue().map((item) => item.id)).toEqual(["mount-1"]);
    expect(screen.getByText("1 case(s) waiting to sync.")).toBeInTheDocument();
    expect(errorSpy).toHaveBeenCalled();
  });
});
