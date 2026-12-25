import { useState, useEffect, useRef, useCallback } from "react";
import { useLocation } from "wouter";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Upload, AlertCircle, CheckCircle2, Info, MapPin, WifiOff, RefreshCw, Clock, LocateFixed } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { motion, AnimatePresence } from "framer-motion";
import { apiFetch, UploadInFlightError } from "@/lib/api-client";
import { useAuth } from "@/hooks/use-auth";
import { reverseGeocode } from "@/lib/geocoding";

// Maps a raw model prediction label to display info.
// The Flask model only returns { prediction, confidence } - it doesn't know
// about severity or recommendations, so we handle that mapping here on the frontend.
const DISEASE_INFO: Record<string, { severity: "Low" | "Moderate" | "Critical"; recommendation: string }> = {
  Healthy: {
    severity: "Low",
    recommendation: "No signs of disease detected. Continue regular care and monitoring.",
  },
  Dermatitis: {
    severity: "Moderate",
    recommendation: "Signs of skin inflammation detected. Consult a veterinarian for proper diagnosis and treatment options.",
  },
  ringworm: {
    severity: "Critical",
    recommendation: "Possible fungal infection detected. This is contagious to other animals and humans - isolate the animal and seek veterinary attention promptly.",
  },
  Fungal_infections: {
    severity: "Critical",
    recommendation: "Signs of a fungal infection detected. This may be contagious - isolate the animal and seek prompt veterinary attention.",
  },
  Hypersensitivity: {
    severity: "Moderate",
    recommendation: "Signs of an allergic or hypersensitivity reaction detected. A veterinarian can help identify the trigger and recommend treatment.",
  },
  demodicosis: {
    severity: "Moderate",
    recommendation: "Signs of demodectic mange detected. This isn't contagious but should be examined and treated by a veterinarian.",
  },
};

interface QueuedUpload {
  id: string;
  imageDataUrl: string;
  filename: string;
  location: string;
  latitude?: number;
  longitude?: number;
  queuedAt: string;
  ownerKey?: string;
}

const QUEUE_STORAGE_KEY = "pawcare_offline_queue";

function getOwnerKey(user: { id: number } | null): string {
  return user ? `user:${user.id}` : "guest";
}

function hasOwnerKey(entry: QueuedUpload): entry is QueuedUpload & { ownerKey: string } {
  return typeof entry.ownerKey === "string" && entry.ownerKey.length > 0;
}

function readStoredQueue(): QueuedUpload[] {
  try {
    const stored = localStorage.getItem(QUEUE_STORAGE_KEY);
    if (!stored) return [];
    const parsed = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export default function DiseaseDetection() {
  const { user, isLoading: isAuthLoading } = useAuth();
  const activeOwnerKey = isAuthLoading ? null : getOwnerKey(user);
  const [, navigate] = useLocation(); // wouter's navigation function (ignoring path, we already use "location" for GPS)
  const [image, setImage] = useState<string | null>(null);
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [location, setLocation] = useState("");
  const [locationStatus, setLocationStatus] = useState<"idle" | "detecting" | "detected" | "denied">("idle");
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [queuedUploads, setQueuedUploads] = useState<QueuedUpload[]>([]);
  const [unownedUploads, setUnownedUploads] = useState<QueuedUpload[]>([]);
  const [isSyncing, setIsSyncing] = useState(false);

  // Raw GPS coords kept for clustering and map placement
  const rawCoordsRef = useRef<{ lat: number; lng: number } | null>(null);

  // Synchronous execution lock shared across manual uploads and offline queue sync
  const isUploadInFlightRef = useRef(false);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const syncOwnerRef = useRef<string | null>(null);
  const currentOwnerKeyRef = useRef<string | null>(activeOwnerKey);
  const isAuthLoadingRef = useRef(isAuthLoading);
  const isMountedRef = useRef(true);
  const pendingSyncRef = useRef<string | null>(null);
  const isUploading = isAnalyzing || isSyncing;

  currentOwnerKeyRef.current = activeOwnerKey;
  isAuthLoadingRef.current = isAuthLoading;

  const isAbortError = (err: unknown): boolean =>
    err instanceof Error && err.name === "AbortError";

  const releaseUploadLock = (controller?: AbortController) => {
    if (controller && uploadAbortRef.current !== controller) return;
    uploadAbortRef.current = null;
    syncOwnerRef.current = null;
    isUploadInFlightRef.current = false;
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      const controller = uploadAbortRef.current;
      uploadAbortRef.current = null;
      isUploadInFlightRef.current = false;
      controller?.abort();
    };
  }, []);
  const [result, setResult] = useState<{
    disease: string;
    confidence: number;
    severity: "Low" | "Moderate" | "Critical";
    recommendation: string;
    isAmbiguous: boolean;
    secondDisease: string | null;
    secondConfidence: number | null;
  } | null>(null);
  const { toast } = useToast();

  // Function to detect location and convert GPS coordinates to a human-readable wording address
  const detectLocation = useCallback(() => {
    if (!navigator.geolocation) {
      setLocationStatus("denied");
      return;
    }

    setLocationStatus("detecting");
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        const { latitude, longitude } = position.coords;
        rawCoordsRef.current = { lat: latitude, lng: longitude };

        try {
          const wordingAddress = await reverseGeocode(latitude, longitude);
          if (wordingAddress) {
            setLocation(wordingAddress);
            setLocationStatus("detected");
          } else {
            // Do not write raw lat/lng numbers into the address box
            setLocationStatus("denied");
          }
        } catch (err) {
          console.error("Reverse geocoding failed:", err);
          setLocationStatus("denied");
        }
      },
      () => {
        setLocationStatus("denied");
      },
      { timeout: 10000, enableHighAccuracy: true }
    );
  }, []);

  // Try to auto-detect location once when the page first loads
  useEffect(() => {
    detectLocation();
  }, [detectLocation]);

  const refreshQueueViews = useCallback((ownerKey: string | null) => {
    const allItems = readStoredQueue();
    if (!isMountedRef.current) return allItems;
    setQueuedUploads(ownerKey ? allItems.filter((entry) => entry.ownerKey === ownerKey) : []);
    setUnownedUploads(allItems.filter((entry) => !hasOwnerKey(entry)));
    return allItems;
  }, []);

  // Listen for the browser going online/offline
  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      // Cleanup: remove listeners when this component unmounts, to avoid memory leaks
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  // Converts a File into a base64 string so it can be stored in localStorage (which only holds text)
  const fileToBase64 = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  };

  // Converts a stored base64 string back into a File, so it can be sent as FormData
  const base64ToFile = (dataUrl: string, filename: string): File => {
    const [header, base64Data] = dataUrl.split(",");
    const mimeMatch = header.match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : "image/jpeg";
    const binary = atob(base64Data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new File([bytes], filename, { type: mime });
  };

  const removeQueuedItemById = (id: string) => {
    const latestQueue = readStoredQueue();
    const nextQueue = latestQueue.filter((entry) => entry.id !== id);
    localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(nextQueue));
    refreshQueueViews(currentOwnerKeyRef.current);
  };

  // Attempts to upload queued items owned strictly by expectedOwnerKey
  const syncQueuedUploads = async (expectedOwnerKey: string | null = currentOwnerKeyRef.current) => {
    if (!expectedOwnerKey || isAuthLoadingRef.current || currentOwnerKeyRef.current !== expectedOwnerKey) {
      return;
    }

    if (isUploadInFlightRef.current) {
      if (syncOwnerRef.current !== expectedOwnerKey) {
        pendingSyncRef.current = expectedOwnerKey;
      }
      return;
    }

    const queue = readStoredQueue().filter((entry) => entry.ownerKey === expectedOwnerKey);
    if (queue.length === 0) return;

    const controller = new AbortController();
    isUploadInFlightRef.current = true;
    uploadAbortRef.current = controller;
    syncOwnerRef.current = expectedOwnerKey;
    pendingSyncRef.current = null;
    setIsSyncing(true);

    try {
      let successCount = 0;

      for (let i = 0; i < queue.length; i++) {
        const item = queue[i];
        if (
          controller.signal.aborted ||
          isAuthLoadingRef.current ||
          currentOwnerKeyRef.current !== expectedOwnerKey ||
          item.ownerKey !== expectedOwnerKey
        ) {
          break;
        }

        try {
          const file = base64ToFile(item.imageDataUrl, item.filename);
          const formData = new FormData();
          formData.append("image", file);
          formData.append("location", item.location);
          if (item.latitude !== undefined && item.longitude !== undefined) {
            formData.append("latitude", String(item.latitude));
            formData.append("longitude", String(item.longitude));
          }

          // /upload supports both guest and authenticated uploads.
          // apiFetch sends the httpOnly auth cookie + CSRF header automatically if logged in.
          const response = await apiFetch("/upload", {
            method: "POST",
            body: formData,
            signal: controller.signal,
          });

          if (response.status === 422) {
            // Permanent rejection (e.g. not recognized as a dog) — retrying won't ever help,
            // so remove only this rejected item from the queue.
            const data = await response.json().catch(() => null);
            removeQueuedItemById(item.id);
            if (isMountedRef.current) {
              toast({
                title: "One queued upload couldn't be processed",
                description: data?.message || "This photo wasn't recognized as a dog and won't be retried.",
                variant: "destructive",
              });
            }
            continue;
          }

          if (!response.ok) throw new Error("Sync failed for this item");
          // Remove this queued item only after its own upload succeeded.
          removeQueuedItemById(item.id);
          successCount++;
        } catch (err) {
          if (err instanceof UploadInFlightError) {
            // Another upload owns the wire lock; keep this and remaining items queued for retry.
            pendingSyncRef.current = expectedOwnerKey;
            break;
          }
          if (isAbortError(err) || controller.signal.aborted) {
            break;
          }
          console.error("Failed to sync queued upload:", err);
          // Genuine network/server failure - leave this item in localStorage to retry next time.
        }
      }

      if (isMountedRef.current && successCount > 0) {
        toast({
          title: "Synced offline uploads",
          description: `${successCount} case(s) uploaded successfully.`,
        });
      }
    } finally {
      releaseUploadLock(controller);
      if (isMountedRef.current) {
        setIsSyncing(false);
        const queuedOwner = pendingSyncRef.current;
        if (
          queuedOwner &&
          queuedOwner === currentOwnerKeyRef.current &&
          navigator.onLine &&
          !isUploadInFlightRef.current &&
          !isAuthLoadingRef.current
        ) {
          pendingSyncRef.current = null;
          void syncQueuedUploads(queuedOwner);
        }
      }
    }
  };

  // Refresh queue view on auth resolution / account switch / online change,
  // abort any sync belonging to a previous owner, and sync once for the active owner when online.
  useEffect(() => {
    if (syncOwnerRef.current !== null && syncOwnerRef.current !== activeOwnerKey) {
      pendingSyncRef.current = null;
      uploadAbortRef.current?.abort();
    }

    const allItems = refreshQueueViews(activeOwnerKey);
    if (isAuthLoading || !activeOwnerKey) {
      pendingSyncRef.current = null;
      return;
    }

    if (isOnline && navigator.onLine && allItems.some((entry) => entry.ownerKey === activeOwnerKey)) {
      void syncQueuedUploads(activeOwnerKey);
    }
  }, [isAuthLoading, activeOwnerKey, isOnline, refreshQueueViews]);

  const adoptAndUploadUnowned = () => {
    if (isAuthLoading || !activeOwnerKey || isUploadInFlightRef.current || !isOnline || !navigator.onLine) {
      return;
    }
    const latestQueue = readStoredQueue();
    const hasUnowned = latestQueue.some((entry) => !hasOwnerKey(entry));
    if (!hasUnowned) return;

    const updatedQueue = latestQueue.map((entry) =>
      hasOwnerKey(entry) ? entry : { ...entry, ownerKey: activeOwnerKey }
    );
    localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(updatedQueue));
    refreshQueueViews(activeOwnerKey);
    void syncQueuedUploads(activeOwnerKey);
  };

  const discardUnownedUploads = () => {
    if (isAuthLoading || isUploadInFlightRef.current) return;
    const latestQueue = readStoredQueue();
    const nextQueue = latestQueue.filter((entry) => hasOwnerKey(entry));
    localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(nextQueue));
    refreshQueueViews(activeOwnerKey);
  };

  const handleCancelUpload = () => {
    uploadAbortRef.current?.abort();
  };

  const handleUpload = async (e?: React.MouseEvent | React.KeyboardEvent | React.FormEvent) => {
    if (e) e.preventDefault();
    if (!imageFile || isUploadInFlightRef.current) return;

    const controller = new AbortController();
    isUploadInFlightRef.current = true;
    uploadAbortRef.current = controller;
    setIsAnalyzing(true);

    try {
      // If offline, save to the local queue instead of attempting a network request
      if (!isOnline) {
        const savingOwnerKey = currentOwnerKeyRef.current;
        if (!savingOwnerKey || isAuthLoadingRef.current) {
          if (isMountedRef.current) {
            toast({
              title: "Checking sign-in status",
              description: "Please try saving offline again in a moment.",
              variant: "destructive",
            });
          }
          return;
        }

        const dataUrl = await fileToBase64(imageFile);
        if (controller.signal.aborted) return;

        const newItem: QueuedUpload = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          imageDataUrl: dataUrl,
          filename: imageFile.name,
          location,
          latitude: rawCoordsRef.current?.lat,
          longitude: rawCoordsRef.current?.lng,
          queuedAt: new Date().toISOString(),
          ownerKey: savingOwnerKey,
        };

        const existingQueue = readStoredQueue();
        const updatedQueue = [...existingQueue, newItem];
        localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(updatedQueue));

        if (isMountedRef.current) {
          refreshQueueViews(currentOwnerKeyRef.current);
          toast({
            title: "Saved offline",
            description: "This case will upload automatically once you're back online.",
          });

          setImage(null);
          setImageFile(null);
        }
        return;
      }

      // Build the multipart form data
      const formData = new FormData();
      formData.append("image", imageFile);
      formData.append("location", location);
      if (rawCoordsRef.current) {
        formData.append("latitude", String(rawCoordsRef.current.lat));
        formData.append("longitude", String(rawCoordsRef.current.lng));
      }

      // /upload is publicly accessible for predictions. If logged in, the case is saved to the user account.
      const response = await apiFetch("/upload", {
        method: "POST",
        body: formData,
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;

      // Special case: 422 means the backend rejected the image as "not a dog"
      if (response.status === 422) {
        const errorData = await response.json();
        if (isMountedRef.current) {
          toast({
            title: "Image not recognized as a dog",
            description: errorData.message || "Please upload a clear photo of a dog.",
            variant: "destructive",
          });
        }
        return;
      }

      if (!response.ok) {
        throw new Error(`Server responded with ${response.status}`);
      }

      const data = await response.json();
      if (controller.signal.aborted || !isMountedRef.current) return;

      const info = DISEASE_INFO[data.prediction] ?? {
        severity: "Moderate" as const,
        recommendation: "Consult a veterinarian to confirm this result.",
      };

      setResult({
        disease: data.prediction,
        confidence: Math.round(data.confidence * 100),
        severity: data.is_uncertain ? "Moderate" : info.severity,
        recommendation: data.is_uncertain 
          ? "This result has low confidence. Please consult a veterinarian for an accurate diagnosis rather than relying on this AI prediction."
          : info.recommendation,
        isAmbiguous: data.is_ambiguous || false,
        secondDisease: data.second_prediction || null,
        secondConfidence: data.second_confidence ? Math.round(data.second_confidence * 100) : null,
      });

      toast({
        title: "Analysis Complete",
        description: data.case_id
          ? "AI diagnosis complete. Case recorded to your account."
          : "AI diagnosis complete.",
      });
    } catch (error) {
      if (error instanceof UploadInFlightError) {
        if (isMountedRef.current) {
          toast({
            title: "Upload Already in Progress",
            description: "Please wait for the current upload to finish, then try again.",
          });
        }
        return;
      }

      if (isAbortError(error) || controller.signal.aborted) {
        if (isMountedRef.current) {
          toast({
            title: "Upload Cancelled",
            description: "The analysis was cancelled. You can retry whenever you're ready.",
          });
        }
        return;
      }

      console.error("Prediction failed:", error);
      if (isMountedRef.current) {
        toast({
          title: "Analysis Failed",
          description: "Could not reach the AI backend. Is your Flask server running?",
          variant: "destructive",
        });
      }
    } finally {
      releaseUploadLock(controller);
      if (isMountedRef.current) {
        setIsAnalyzing(false);
        const queuedOwner = pendingSyncRef.current;
        if (
          queuedOwner &&
          queuedOwner === currentOwnerKeyRef.current &&
          navigator.onLine &&
          !isUploadInFlightRef.current &&
          !isAuthLoadingRef.current
        ) {
          pendingSyncRef.current = null;
          void syncQueuedUploads(queuedOwner);
        }
      }
    }
  };

  const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
  const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

  const validateFile = (file: File): string | null => {
    if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
      return "Unsupported file format. Please upload a JPG, PNG, or WebP image.";
    }
    if (file.size > MAX_FILE_SIZE) {
      return "File is too large (maximum 10 MB). Please choose a smaller photo.";
    }
    return null;
  };

  const handleFileSelect = (file: File) => {
    if (isUploadInFlightRef.current) return;
    const error = validateFile(file);
    if (error) {
      toast({
        title: "Invalid file",
        description: error,
        variant: "destructive",
      });
      return;
    }
    setImageFile(file);
    const reader = new FileReader();
    reader.onload = () => {
      if (isMountedRef.current && !isUploadInFlightRef.current) {
        setImage(reader.result as string);
      }
    };
    reader.readAsDataURL(file);
  };

  const onDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (isUploadInFlightRef.current) {
      e.dataTransfer.dropEffect = "none";
    }
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    if (isUploadInFlightRef.current) return;
    const file = e.dataTransfer.files[0];
    if (file) {
      handleFileSelect(file);
    }
  };

  const handleKeyDownSubmit = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.repeat || isUploadInFlightRef.current || !image || !imageFile) return;
      void handleUpload(e);
    }
  };

  return (
    <div className="container mx-auto px-4 py-8 max-w-4xl">
      <div className="mb-8 text-center">
        <h1 className="text-3xl font-bold text-primary mb-2">AI Disease Detection</h1>
        <p className="text-muted-foreground text-lg">
          Upload a clear photo of the affected area for instant preliminary analysis.
        </p>
      </div>

      {!isOnline && (
        <div className="mb-6 max-w-md mx-auto p-4 bg-amber-50 border border-amber-200 rounded-xl flex items-center gap-3">
          <WifiOff className="w-5 h-5 text-amber-600 shrink-0" />
          <p className="text-sm text-amber-800 font-medium">
            You're offline. Uploads will be saved and synced automatically when you're back online.
          </p>
        </div>
      )}

      {queuedUploads.length > 0 && (
        <div className="mb-6 max-w-md mx-auto p-4 bg-blue-50 border border-blue-200 rounded-xl flex items-center gap-3">
          {isSyncing ? (
            <RefreshCw className="w-5 h-5 text-blue-600 shrink-0 animate-spin" />
          ) : (
            <Clock className="w-5 h-5 text-blue-600 shrink-0" />
          )}
          <p className="text-sm text-blue-800 font-medium">
            {isSyncing
              ? "Syncing offline uploads..."
              : `${queuedUploads.length} case(s) waiting to sync.`}
          </p>
        </div>
      )}

      {unownedUploads.length > 0 && (
        <div className="mb-6 max-w-md mx-auto p-4 bg-amber-50 border border-amber-200 rounded-xl space-y-3">
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
            <p className="text-sm text-amber-900 font-medium">
              {unownedUploads.length} previously saved case(s) have no account owner and will not upload automatically.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              disabled={isUploading || isAuthLoading || !isOnline}
              onClick={adoptAndUploadUnowned}
            >
              {user ? `Upload as ${user.username}` : "Upload as guest"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isUploading || isAuthLoading}
              onClick={discardUnownedUploads}
            >
              Discard
            </Button>
          </div>
        </div>
      )}

      <div className="mb-6 max-w-md mx-auto">
        <div className="flex items-center justify-between mb-2">
          <label className="text-sm font-semibold flex items-center gap-1.5">
            <MapPin className="w-4 h-4 text-primary" />
            Location Address
          </label>
          <button
            type="button"
            onClick={detectLocation}
            disabled={locationStatus === "detecting" || isUploading}
            className="text-xs font-medium text-primary hover:underline flex items-center gap-1 disabled:opacity-50"
            title="Auto-detect current wording address"
          >
            <LocateFixed className={`w-3.5 h-3.5 ${locationStatus === "detecting" ? "animate-spin" : ""}`} />
            {locationStatus === "detecting" ? "Detecting..." : "Detect Address"}
          </button>
        </div>
        <Input
          placeholder={locationStatus === "detecting" ? "Detecting your street address..." : "e.g. 12 Rajiv Gandhi Street, Alapakkam, Chennai"}
          value={location}
          onChange={(e) => setLocation(e.target.value)}
          onKeyDown={handleKeyDownSubmit}
          className="h-11 rounded-xl"
          disabled={isUploading}
        />
        <p className="text-xs text-muted-foreground mt-1.5">
          {locationStatus === "detected" && "Street/area address detected automatically — edit or refine if needed."}
          {locationStatus === "denied" && "Couldn't access GPS — please enter your address manually."}
          {locationStatus === "detecting" && "Detecting wording address from GPS..."}
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
        <Card className="border-2 border-dashed border-muted-foreground/25 hover:border-primary/50 transition-colors">
          <CardContent 
            className={`p-0 ${isUploading ? "cursor-not-allowed opacity-80" : ""}`}
            aria-busy={isUploading}
            aria-disabled={isUploading}
            onDragOver={onDragOver}
            onDrop={onDrop}
          >
            <div className="aspect-square relative flex flex-col items-center justify-center p-6 text-center">
              {image ? (
                <>
                  <img 
                    src={image} 
                    alt="Preview" 
                    className="absolute inset-0 w-full h-full object-cover rounded-lg"
                  />
                  {isUploading ? (
                    <div
                      role="status"
                      aria-live="polite"
                      className="absolute inset-0 bg-black/55 flex flex-col items-center justify-center gap-3 rounded-lg text-white px-4"
                    >
                      <RefreshCw className="w-8 h-8 animate-spin" />
                      <p className="text-sm font-semibold">
                        {isSyncing ? "Syncing offline uploads..." : "Uploading and analyzing image..."}
                      </p>
                    </div>
                  ) : (
                    <div className="absolute inset-0 bg-black/40 opacity-0 hover:opacity-100 transition-opacity flex items-center justify-center rounded-lg">
                      <Button 
                        type="button"
                        variant="secondary" 
                        disabled={isUploading}
                        onClick={() => { 
                          if (!isUploadInFlightRef.current) {
                            setImage(null); 
                            setImageFile(null); 
                            setResult(null);
                          }
                        }}
                      >
                        Change Image
                      </Button>
                    </div>
                  )}
                </>
              ) : (
                <div className="space-y-4">
                  <div className="w-16 h-16 bg-primary/10 text-primary rounded-full flex items-center justify-center mx-auto">
                    <Upload className="w-8 h-8" />
                  </div>
                  <div>
                    <p className="font-semibold text-lg">Drag and drop image</p>
                    <p className="text-sm text-muted-foreground">or click to browse from your device</p>
                  </div>
                  <input 
                    type="file" 
                    accept="image/png,image/jpeg,image/webp"
                    className="absolute inset-0 opacity-0 cursor-pointer disabled:cursor-not-allowed"
                    disabled={isUploading}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (file) {
                        handleFileSelect(file);
                      }
                    }}
                  />
                </div>
              )}
            </div>
          </CardContent>
          <div className="p-4 bg-muted/30 border-t space-y-2">
            <Button 
              type="button"
              className="w-full h-12 text-base font-semibold" 
              disabled={!image || !imageFile || isUploading}
              aria-busy={isUploading}
              onClick={handleUpload}
              onKeyDown={(e) => {
                if ((e.key === "Enter" || e.key === " ") && (e.repeat || isUploadInFlightRef.current)) {
                  e.preventDefault();
                }
              }}
            >
              {isAnalyzing ? (
                <>
                  <RefreshCw className="w-4 h-4 mr-2 animate-spin" />
                  Analyzing with AI...
                </>
              ) : isSyncing ? (
                <>
                  <RefreshCw className="w-4 h-4 mr-2 animate-spin" />
                  Syncing offline uploads...
                </>
              ) : (
                "Analyze Image"
              )}
            </Button>
            {isAnalyzing && (
              <Button
                type="button"
                variant="outline"
                className="w-full"
                onClick={handleCancelUpload}
              >
                Cancel Upload
              </Button>
            )}
          </div>
        </Card>

        <div className="space-y-6">
          <AnimatePresence mode="wait">
            {!result ? (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="h-full flex flex-col items-center justify-center text-center p-8 bg-muted/10 rounded-2xl border border-border"
              >
                <div className="mb-4 p-4 bg-background rounded-full shadow-sm">
                  <Info className="w-8 h-8 text-muted-foreground" />
                </div>
                <h3 className="text-xl font-semibold mb-2">Ready for Analysis</h3>
                <p className="text-muted-foreground">
                  Upload an image of a stray animal's skin condition to see the AI diagnostic results here.
                </p>
                <div className="mt-8 w-full max-w-xs">
                  <p className="text-xs uppercase tracking-wider font-bold text-muted-foreground mb-3 text-left">Sample Placeholder</p>
                  <img 
                    src="https://images.unsplash.com/photo-1543466835-00a7907e9de1?w=400&q=80" 
                    alt="" 
                    aria-hidden="true"
                    className="w-full h-40 object-cover rounded-xl grayscale opacity-50 border"
                  />
                </div>
              </motion.div>
            ) : (
              <motion.div
                initial={{ opacity: 0, x: 20 }}
                animate={{ opacity: 1, x: 0 }}
                className="space-y-6"
              >
                <Card className="overflow-hidden border-2 border-primary/20 shadow-xl">
                  <CardHeader className="bg-primary/5 pb-4">
                    <div className="flex justify-between items-start">
                      <CardTitle className="text-2xl">Detection Result</CardTitle>
                      <Badge 
                        variant={result.severity === "Critical" ? "destructive" : result.severity === "Moderate" ? "secondary" : "default"}
                        className="px-3 py-1 text-sm font-bold uppercase tracking-wider"
                      >
                        {result.severity} Severity
                      </Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="pt-6 space-y-6">
                    <div className="flex items-center gap-4 p-4 bg-muted/30 rounded-xl">
                      <div className="flex-1">
                        <p className="text-sm font-medium text-muted-foreground uppercase tracking-tight mb-1">Detected Condition</p>
                        <p className="text-xl font-bold text-foreground">{result.disease}</p>
                      </div>
                      <div className="text-right">
                        <p className="text-sm font-medium text-muted-foreground uppercase tracking-tight mb-1">AI Confidence</p>
                        <p className="text-2xl font-black text-primary">{result.confidence}%</p>
                      </div>
                    </div>

                    {result.severity === "Critical" && (
                      <div className="p-4 bg-red-50 border-2 border-red-200 rounded-xl text-red-900 space-y-2" role="alert">
                        <div className="flex items-center gap-2 font-bold text-red-700">
                          <AlertCircle className="w-5 h-5 text-red-600" />
                          <span>Emergency Escalation Recommended</span>
                        </div>
                        <p className="text-sm leading-relaxed">
                          This condition is potentially contagious or high-severity. Immediate isolation and rescue notification is advised to prevent spread or deterioration.
                        </p>
                        <div className="pt-1 flex flex-wrap gap-2">
                          <Button size="sm" variant="destructive" onClick={() => navigate("/ngo-locator")} className="font-semibold">
                            Alert Nearby NGO
                          </Button>
                          <Button size="sm" variant="outline" onClick={() => navigate("/cases")} className="border-red-300 text-red-800 hover:bg-red-100">
                            Log Emergency Rescue Case
                          </Button>
                        </div>
                      </div>
                    )}

                    {result.isAmbiguous && result.secondDisease && (
                      <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-sm text-amber-800">
                        <strong>Note:</strong> The AI wasn't fully confident between two conditions.
                        It could also be <strong>{result.secondDisease}</strong> ({result.secondConfidence}% likelihood).
                        A clinical vet examination is required to confirm the diagnosis.
                      </div>
                    )}

                    <div className="space-y-3">
                      <div className="flex items-center gap-2 text-primary font-bold">
                        <CheckCircle2 className="w-5 h-5" />
                        <h4>Professional Recommendation</h4>
                      </div>
                      <p className="text-muted-foreground leading-relaxed bg-primary/5 p-4 rounded-xl border border-primary/10 italic">
                        "{result.recommendation}"
                      </p>
                    </div>

                    <div className="pt-4 flex gap-3">
                      <Button type="button" variant="outline" className="flex-1" disabled={isUploading} onClick={() => setResult(null)}>
                        Clear Result
                      </Button>
                      <Button className="flex-1 bg-primary hover:bg-primary/90" onClick={() => navigate("/ngo-locator")}>
                        Find Nearest NGO
                      </Button>
                    </div>
                  </CardContent>
                </Card>

                <div className="p-4 bg-amber-500/10 border border-amber-500/30 rounded-xl flex gap-3" role="note">
                  <AlertCircle className="w-6 h-6 text-amber-600 shrink-0 mt-0.5" />
                  <div className="text-xs text-muted-foreground leading-relaxed">
                    <strong className="text-foreground block mb-0.5">Clinical Disclaimer</strong>
                    PawCare AI is an automated image screening tool intended solely for community triage assistance. It is NOT a clinical diagnosis and cannot replace in-person physical evaluation by a licensed veterinarian.
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}