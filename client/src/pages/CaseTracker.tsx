import { useState, useEffect } from "react";
import { 
  Table, 
  TableBody, 
  TableCell, 
  TableHead, 
  TableHeader, 
  TableRow 
} from "@/components/ui/table";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Search, AlertCircle, Loader2, Table as TableIcon, Map as MapIcon, Stethoscope, X } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import CaseMap from "@/components/CaseMap";
import ErrorState from "@/components/ErrorState";
import { useAuth } from "@/hooks/use-auth";
import { useToast } from "@/hooks/use-toast";
import { apiFetch, safeParseJson } from "@/lib/api-client";
import { API_URL as FLASK_API_URL } from "@/lib/config";
import { reverseGeocode, isCoordinateString } from "@/lib/geocoding";

const DISEASE_OPTIONS = ["Dermatitis", "Fungal_infections", "Healthy", "Hypersensitivity", "demodicosis", "ringworm"];

// Shape of a case as returned by Flask's /cases endpoint (matches models.py's to_dict())
interface Case {
  id: number;
  image_url: string;
  prediction: string;
  confidence: number;
  is_uncertain: boolean;
  status: string;
  location: string | null;
  latitude?: number | null;
  longitude?: number | null;
  created_at: string;
  vet_confirmed_label: string | null;
}

const getStatusColor = (status: string) => {
  switch (status) {
    case "pending": return "bg-gray-100 text-gray-600 border-gray-200";
    case "vet_confirmed": return "bg-blue-100 text-blue-600 border-blue-200";
    case "resolved": return "bg-green-100 text-green-600 border-green-200";
    default: return "bg-gray-100 text-gray-600";
  }
};

const formatStatus = (status: string) => {
  return status.replace("_", " ").replace(/\b\w/g, (c) => c.toUpperCase());
};

interface Cluster {
  disease: string;
  case_count: number;
  case_ids?: number[];
  center_lat: number;
  center_lon: number;
  location_name?: string | null;
  weighted_score?: number;
  vet_confirmed_count?: number;
  cluster_type?: "confirmed_outbreak" | "possible_cluster";
  title?: string;
  confidence_level?: "high" | "moderate" | "low";
}

function LocationCell({ location, lat, lng }: { location: string | null; lat?: number | null; lng?: number | null }) {
  const [resolved, setResolved] = useState<string | null>(null);

  useEffect(() => {
    if (location && !isCoordinateString(location)) {
      return;
    }

    let targetLat: number | null = lat ?? null;
    let targetLng: number | null = lng ?? null;

    if (location && isCoordinateString(location)) {
      const parts = location.split(",");
      targetLat = parseFloat(parts[0]);
      targetLng = parseFloat(parts[1]);
    }

    if (targetLat !== null && targetLng !== null && !isNaN(targetLat) && !isNaN(targetLng)) {
      reverseGeocode(targetLat, targetLng).then((addr) => {
        if (addr) setResolved(addr);
      });
    }
  }, [location, lat, lng]);

  const display = resolved || (location && !isCoordinateString(location) ? location : resolved || location || "—");
  return (
    <span title={display} className="truncate max-w-[220px] inline-block align-middle">
      {display}
    </span>
  );
}

function ClusterLocationText({ cluster }: { cluster: Cluster }) {
  if (cluster.location_name) {
    return <span>{cluster.location_name}</span>;
  }
  if (typeof cluster.center_lat === "number" && typeof cluster.center_lon === "number") {
    return <span>{cluster.center_lat.toFixed(2)}, {cluster.center_lon.toFixed(2)}</span>;
  }
  return <span>approximate area</span>;
}

export default function CaseTracker() {
  const { user } = useAuth();
  const { toast } = useToast();
  const [searchTerm, setSearchTerm] = useState("");
  const [cases, setCases] = useState<Case[]>([]);
  const [clusters, setClusters] = useState<Cluster[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<{ status: number | null; message: string } | null>(null);
  const [viewMode, setViewMode] = useState<"table" | "map">("table");
  const [lightboxImage, setLightboxImage] = useState<{ src: string; caseId: number } | null>(null);

  const isVerifiedVet = user?.role === "vet" && user?.is_verified;

  const fetchData = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const [casesRes, clustersRes] = await Promise.all([
        apiFetch("/cases"),
        apiFetch("/clusters"),
      ]);

      if (!casesRes.ok) {
        const body = await safeParseJson<{ error?: string; message?: string }>(casesRes);
        setError({
          status: casesRes.status,
          message:
            body?.message ||
            body?.error ||
            (casesRes.status === 401
              ? "You need to log in to view your cases."
              : casesRes.status === 403
              ? "You don't have access to these cases."
              : `The server responded with an unexpected error (${casesRes.status}).`),
        });
        return;
      }

      const casesData = await casesRes.json();
      setCases(casesData);

      if (clustersRes.ok) {
        const clustersData = await clustersRes.json();
        setClusters(clustersData);
      }
    } catch (err) {
      console.error("Failed to fetch data:", err);
      setError({
        status: null,
        message: "Could not reach the server. Check your connection and that the backend is running.",
      });
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Close the lightbox on Escape key
  useEffect(() => {
    if (!lightboxImage) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightboxImage(null);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [lightboxImage]);

  const filteredCases = cases.filter(c => 
    String(c.id).includes(searchTerm.toLowerCase()) ||
    c.prediction.toLowerCase().includes(searchTerm.toLowerCase()) ||
    c.status.toLowerCase().includes(searchTerm.toLowerCase())
  );

  // Called when a vet selects the correct disease for a case
  const handleVetReview = async (caseId: number, correctedLabel: string) => {
    try {
      const response = await apiFetch(`/cases/${caseId}/status`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          status: "vet_confirmed",
          vet_confirmed_label: correctedLabel,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        toast({
          title: "Could not save review",
          description: errorData.error || "Something went wrong.",
          variant: "destructive",
        });
        return;
      }

      const updatedCase = await response.json();
      setCases((prev) => prev.map((c) => (c.id === caseId ? updatedCase : c)));
      toast({ title: "Review saved", description: "Diagnosis confirmed successfully." });
    } catch (err) {
      console.error("Failed to submit vet review:", err);
    }
  };

  if (error) {
    return (
      <ErrorState
        code={error.status ? `${error.status} Error` : "Network Error"}
        title={
          error.status === 401
            ? "Login Required"
            : error.status === 403
            ? "Access Denied"
            : error.status
            ? "Something Went Wrong"
            : "Connection Problem"
        }
        message={error.message}
        onRetry={fetchData}
      />
    );
  }

  return (
    <div className="container mx-auto px-4 py-8 max-w-6xl space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold text-primary mb-1">Rescue Case Tracker</h1>
          <p className="text-muted-foreground">Monitor real-time rescue and recovery operations.</p>
        </div>
        <div className="flex gap-2 w-full md:w-auto">
          <div className="relative flex-1 md:w-80">
            <Search className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" />
            <Input 
              placeholder="Search by ID, disease or status..." 
              className="pl-10 h-11 rounded-xl"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
            />
          </div>
          <Button
            variant={viewMode === "table" ? "default" : "outline"}
            size="icon"
            className="h-11 w-11 rounded-xl shrink-0"
            onClick={() => setViewMode("table")}
          >
            <TableIcon className="w-4 h-4" />
          </Button>
          <Button
            variant={viewMode === "map" ? "default" : "outline"}
            size="icon"
            className="h-11 w-11 rounded-xl shrink-0"
            onClick={() => setViewMode("map")}
          >
            <MapIcon className="w-4 h-4" />
          </Button>
        </div>
      </div>

      {clusters.length > 0 && (
        <div className="space-y-2">
          {clusters.map((cluster, idx) => {
            const isConfirmed =
              cluster.cluster_type === "confirmed_outbreak" ||
              (cluster.cluster_type === undefined && (cluster.vet_confirmed_count ?? 0) >= 2);
            return (
              <div
                key={idx}
                className={`p-4 rounded-xl flex items-center justify-between gap-3 border ${
                  isConfirmed ? "bg-red-50 border-red-200" : "bg-amber-50 border-amber-200"
                }`}
              >
                <div className="flex items-center gap-3">
                  <span className="text-xl">{isConfirmed ? "🚨" : "⚠️"}</span>
                  <p className={`text-sm font-medium ${isConfirmed ? "text-red-800" : "text-amber-900"}`}>
                    {isConfirmed ? (
                      <>
                        <strong>Confirmed {cluster.disease} Outbreak</strong> — {cluster.case_count} cases ({cluster.vet_confirmed_count} vet-confirmed) reported near <ClusterLocationText cluster={cluster} />
                      </>
                    ) : (
                      <>
                        <strong>Possible {cluster.disease} Cluster{(cluster.vet_confirmed_count ?? 0) > 0 ? "" : " (Unverified)"}</strong> —{" "}
                        {(cluster.vet_confirmed_count ?? 0) > 0
                          ? `${cluster.case_count} cases (${cluster.vet_confirmed_count} vet-confirmed)`
                          : `${cluster.case_count} AI predictions`}{" "}
                        near <ClusterLocationText cluster={cluster} />
                      </>
                    )}
                  </p>
                </div>
                <span className={`text-xs font-semibold px-2 py-1 rounded ${
                  isConfirmed ? "bg-red-100 text-red-700" : "bg-amber-100 text-amber-800"
                }`}>
                  {isConfirmed ? "Vet Verified" : "AI Evidence"}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {viewMode === "map" ? (
        <CaseMap cases={filteredCases} clusters={clusters} />
      ) : (
      <Card className="border-none shadow-xl shadow-black/5 overflow-hidden rounded-2xl">
        <CardContent className="p-0">
          <Table>
            <TableHeader className="bg-muted/50">
              <TableRow>
                <TableHead className="font-bold py-4">Case ID</TableHead>
                <TableHead className="font-bold">Photo</TableHead>
                <TableHead className="font-bold">Detected Condition</TableHead>
                <TableHead className="font-bold">AI Confidence</TableHead>
                <TableHead className="font-bold">Location</TableHead>
                <TableHead className="font-bold">Status</TableHead>
                <TableHead className="font-bold">Date</TableHead>
                <TableHead className="font-bold">Vet Review</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading ? (
                <TableRow>
                  <TableCell colSpan={8} className="h-40 text-center text-muted-foreground">
                    <div className="flex flex-col items-center gap-2">
                      <Loader2 className="w-8 h-8 animate-spin opacity-40" />
                      <p>Loading cases...</p>
                    </div>
                  </TableCell>
                </TableRow>
              ) : filteredCases.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={8} className="h-40 text-center text-muted-foreground">
                    <div className="flex flex-col items-center gap-2">
                      <AlertCircle className="w-8 h-8 opacity-20" />
                      <p>No rescue cases found matching your search.</p>
                    </div>
                  </TableCell>
                </TableRow>
              ) : (
                filteredCases.map((c) => (
                  <TableRow key={c.id} className="hover:bg-muted/30 transition-colors">
                    <TableCell className="font-medium py-4">RC-{String(c.id).padStart(3, "0")}</TableCell>
                    <TableCell>
                      <img
                        src={`${FLASK_API_URL}${c.image_url || `/cases/${c.id}/image`}`}
                        alt={`Case ${c.id} photo`}
                        className="w-12 h-12 rounded-lg object-cover border border-border hover:opacity-80 transition-opacity cursor-pointer"
                        loading="lazy"
                        title="Click to view full-size photo"
                        onClick={() =>
                          setLightboxImage({
                            src: `${FLASK_API_URL}${c.image_url || `/cases/${c.id}/image`}`,
                            caseId: c.id,
                          })
                        }
                      />
                    </TableCell>
                    <TableCell>
                      {c.prediction}
                      {c.is_uncertain && (
                        <span className="ml-2 text-xs text-amber-600 font-semibold">(Uncertain)</span>
                      )}
                    </TableCell>
                    <TableCell>{Math.round(c.confidence * 100)}%</TableCell>
                    <TableCell className="text-muted-foreground text-sm">
                      <LocationCell location={c.location} lat={c.latitude} lng={c.longitude} />
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline" className={`font-semibold px-3 py-1 ${getStatusColor(c.status)}`}>
                        {formatStatus(c.status)}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {new Date(c.created_at).toLocaleDateString()}
                    </TableCell>
                    <TableCell>
                      {c.vet_confirmed_label ? (
                        <div className="flex items-center gap-1.5 text-sm">
                          <Stethoscope className="w-3.5 h-3.5 text-green-600" />
                          <span className={c.vet_confirmed_label === c.prediction ? "text-green-700" : "text-orange-700 font-medium"}>
                            {c.vet_confirmed_label}
                          </span>
                        </div>
                      ) : isVerifiedVet ? (
                        <Select onValueChange={(value) => handleVetReview(c.id, value)}>
                          <SelectTrigger className="h-9 w-[160px] text-xs">
                            <SelectValue placeholder="Confirm diagnosis" />
                          </SelectTrigger>
                          <SelectContent>
                            {DISEASE_OPTIONS.map((disease) => (
                              <SelectItem key={disease} value={disease}>
                                {disease}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : (
                        <span className="text-xs text-muted-foreground italic">
                          {user ? "Vet review only" : "Log in as a vet to review"}
                        </span>
                      )}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      )}

      {lightboxImage && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          onClick={() => setLightboxImage(null)}
        >
          <button
            onClick={() => setLightboxImage(null)}
            className="absolute top-6 right-6 w-10 h-10 flex items-center justify-center rounded-full bg-white/10 hover:bg-white/20 text-white transition-colors"
            aria-label="Close"
          >
            <X className="w-6 h-6" />
          </button>
          <img
            src={lightboxImage.src}
            alt={`Case ${lightboxImage.caseId} full photo`}
            className="max-w-full max-h-[85vh] rounded-xl object-contain shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
}