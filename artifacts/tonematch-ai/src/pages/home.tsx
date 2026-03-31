import { useState, useRef, useCallback } from "react";
import { useAnalyzeTone } from "@workspace/api-client-react";
import {
  Upload, Sparkles, AlertCircle, RefreshCw,
  Shirt, Scissors, Palette, Brush, Ban, Sun,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import type { AnalyzeToneResult } from "@workspace/api-client-react";

declare global {
  interface Window { FaceMesh: any; }
}

// ─── MediaPipe landmark indices for skin regions ──────────────────────────────
//
// We sample from 5 independent regions to get a robust average:
//   • Left cheek    (MediaPipe right-side of the face)
//   • Right cheek   (MediaPipe left-side of the face)
//   • Forehead      (upper-centre landmarks)
//   • Nose bridge   (avoids tip, which is often oilier/redder)
//   • Chin / jaw    (lower face skin)
//
// Multiple points per region → median filter removes specular highlights and shadows.
const SKIN_REGIONS: Record<string, number[]> = {
  leftCheek:  [234, 227, 116, 123, 147, 213],
  rightCheek: [454, 447, 345, 352, 376, 433],
  forehead:   [10, 151, 9, 8, 107, 336],
  noseBridge: [6, 197, 195, 5],
  chin:       [152, 377, 400, 148, 176],
};

// ─── Pixel-level helpers ──────────────────────────────────────────────────────

function sampleRegion(
  data: Uint8ClampedArray,
  imgW: number,
  imgH: number,
  cx: number,
  cy: number,
  radius = 8,
): Array<[number, number, number]> {
  const pixels: Array<[number, number, number]> = [];
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      // Only sample within a circle
      if (dx * dx + dy * dy > radius * radius) continue;
      const px = cx + dx;
      const py = cy + dy;
      if (px < 0 || px >= imgW || py < 0 || py >= imgH) continue;
      const i = (py * imgW + px) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];

      // Convert to HSV to filter shadows and highlights
      const rn = r / 255, gn = g / 255, bn = b / 255;
      const max = Math.max(rn, gn, bn);
      const min = Math.min(rn, gn, bn);
      const v = max;
      const s = max === 0 ? 0 : (max - min) / max;

      // Reject pixels that are too dark (shadow), too bright (specular), or desaturated
      if (v < 0.20) continue;   // shadow
      if (v > 0.96) continue;   // overexposed
      if (s < 0.04) continue;   // near-grey — not skin

      pixels.push([r, g, b]);
    }
  }
  return pixels;
}

// Median over an array of numbers
function median(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Normalise brightness: scale each pixel so its luminance ≈ target,
// preserving the R:G:B ratios (removes lighting cast without shifting hue).
function normaliseBrightness(pixels: Array<[number, number, number]>, targetL = 160): Array<[number, number, number]> {
  return pixels.map(([r, g, b]) => {
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (lum === 0) return [r, g, b];
    const scale = targetL / lum;
    return [
      Math.min(255, Math.round(r * scale)),
      Math.min(255, Math.round(g * scale)),
      Math.min(255, Math.round(b * scale)),
    ] as [number, number, number];
  });
}

// ─── Main sampling function ───────────────────────────────────────────────────

function extractSkinRgb(
  landmarks: Array<{ x: number; y: number; z: number }>,
  data: Uint8ClampedArray,
  imgW: number,
  imgH: number,
): { r: number; g: number; b: number } | null {
  let allPixels: Array<[number, number, number]> = [];

  for (const [, pointIndices] of Object.entries(SKIN_REGIONS)) {
    for (const idx of pointIndices) {
      const lm = landmarks[idx];
      if (!lm) continue;
      const cx = Math.round(lm.x * imgW);
      const cy = Math.round(lm.y * imgH);
      const pixels = sampleRegion(data, imgW, imgH, cx, cy, 8);
      allPixels = allPixels.concat(pixels);
    }
  }

  if (allPixels.length < 10) return null;

  // Normalise brightness across all sampled pixels to reduce lighting bias
  const normalised = normaliseBrightness(allPixels, 160);

  // Take the median of each channel — robust to outlier pixels
  const r = median(normalised.map(p => p[0]));
  const g = median(normalised.map(p => p[1]));
  const b = median(normalised.map(p => p[2]));

  return { r: Math.round(r), g: Math.round(g), b: Math.round(b) };
}

// ─── Undertone badge style helpers ───────────────────────────────────────────

const undertoneConfig: Record<
  "warm" | "cool" | "neutral",
  { label: string; bg: string; text: string; dot: string; tagline: string }
> = {
  warm: {
    label: "Warm",
    tagline: "Golden · Peachy · Yellow-based",
    bg: "bg-amber-100",
    text: "text-amber-800",
    dot: "#C2714F",
  },
  cool: {
    label: "Cool",
    tagline: "Pink · Rosy · Blue-based",
    bg: "bg-blue-100",
    text: "text-blue-800",
    dot: "#4169E1",
  },
  neutral: {
    label: "Neutral",
    tagline: "Balanced · Versatile · Muted-toned",
    bg: "bg-stone-100",
    text: "text-stone-700",
    dot: "#8C8680",
  },
};

// ─── Component ────────────────────────────────────────────────────────────────

export default function Home() {
  const [imageSrc, setImageSrc] = useState<string | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [statusText, setStatusText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<AnalyzeToneResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const analyzeToneMutation = useAnalyzeTone({
    mutation: {
      onSuccess: (data) => { setResults(data); setStatus("success"); },
      onError:   (err: any) => { setError(err?.error ?? "Failed to analyze skin tone"); setStatus("error"); },
    },
  });

  const processImage = useCallback(async (imgUrl: string) => {
    setImageSrc(imgUrl);
    setStatus("loading");
    setError(null);
    setResults(null);

    const img = new Image();
    img.crossOrigin = "anonymous";

    img.onload = async () => {
      try {
        setStatusText("Loading FaceMesh model…");
        if (!window.FaceMesh) throw new Error("FaceMesh library not loaded. Check your internet connection.");

        const faceMesh = new window.FaceMesh({
          locateFile: (file: string) =>
            `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh/${file}`,
        });

        faceMesh.setOptions({
          maxNumFaces: 1,
          refineLandmarks: true,
          minDetectionConfidence: 0.5,
          minTrackingConfidence: 0.5,
        });

        faceMesh.onResults((faceResults: any) => {
          if (!faceResults.multiFaceLandmarks?.length) {
            setError("No face detected. Try a well-lit, front-facing photo with no heavy make-up.");
            setStatus("error");
            return;
          }

          const landmarks = faceResults.multiFaceLandmarks[0];

          // Draw image to a hidden canvas to read pixel data
          const canvas = document.createElement("canvas");
          canvas.width  = img.width;
          canvas.height = img.height;
          const ctx = canvas.getContext("2d");
          if (!ctx) { setError("Canvas context unavailable."); setStatus("error"); return; }
          ctx.drawImage(img, 0, 0, img.width, img.height);
          const { data } = ctx.getImageData(0, 0, img.width, img.height);

          const rgb = extractSkinRgb(landmarks, data, img.width, img.height);
          if (!rgb) {
            setError("Could not sample enough skin pixels — please try a clearer photo.");
            setStatus("error");
            return;
          }

          setStatusText("Classifying undertone…");
          analyzeToneMutation.mutate({ data: rgb });
        });

        setStatusText("Detecting face landmarks…");
        await faceMesh.send({ image: img });
      } catch (err: any) {
        setError(err.message ?? "An unexpected error occurred.");
        setStatus("error");
      }
    };

    img.onerror = () => {
      setError("Could not load the image. Please try another file.");
      setStatus("error");
    };
    img.src = imgUrl;
  }, [analyzeToneMutation]);

  const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => ev.target?.result && processImage(ev.target.result as string);
    reader.readAsDataURL(file);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (!file?.type.startsWith("image/")) return;
    const reader = new FileReader();
    reader.onload = (ev) => ev.target?.result && processImage(ev.target.result as string);
    reader.readAsDataURL(file);
  };

  const reset = () => {
    setImageSrc(null); setResults(null); setError(null); setStatus("idle");
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const cfg = results ? undertoneConfig[results.undertone as "warm" | "cool" | "neutral"] : null;

  return (
    <div className="min-h-screen bg-background text-foreground">

      {/* ── Header ── */}
      <header className="pt-14 pb-10 px-6 text-center max-w-2xl mx-auto">
        <div className="inline-flex items-center gap-2 bg-primary/10 text-primary text-xs font-semibold px-3 py-1 rounded-full mb-5 tracking-wider uppercase">
          <Sun className="w-3.5 h-3.5" /> Skin Tone Analysis
        </div>
        <h1 className="text-4xl md:text-5xl font-serif text-foreground mb-4 leading-tight">
          Discover Your True Colors
        </h1>
        <p className="text-base text-muted-foreground leading-relaxed">
          Upload a selfie in natural light. We analyse your skin's undertone across multiple facial regions
          and curate a personalised palette for clothing, hair, and makeup.
        </p>
      </header>

      <main className="max-w-5xl mx-auto px-6 pb-28">

        {error && (
          <Alert variant="destructive" className="mb-8 animate-in fade-in slide-in-from-top-4">
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>Analysis failed</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {/* ── Upload / Image area ── */}
        {!imageSrc ? (
          <div
            data-testid="upload-zone"
            className="border-2 border-dashed border-primary/25 bg-card hover:bg-secondary/30 hover:border-primary/40 transition-all cursor-pointer rounded-3xl p-14 text-center flex flex-col items-center justify-center min-h-[280px] select-none"
            onDragOver={(e) => e.preventDefault()}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
          >
            <div className="w-16 h-16 bg-primary/10 rounded-2xl flex items-center justify-center mb-5">
              <Upload className="w-7 h-7 text-primary" />
            </div>
            <p className="text-lg font-medium mb-1">Drop your selfie here</p>
            <p className="text-sm text-muted-foreground max-w-xs">
              or click to browse — JPEG, PNG, or WebP. Natural lighting, no heavy makeup gives the best results.
            </p>
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              accept="image/jpeg,image/png,image/webp"
              onChange={onFileChange}
              data-testid="input-file"
            />
          </div>
        ) : (
          <div className="flex flex-col md:flex-row gap-8 items-start mb-10">
            {/* Photo */}
            <div className="w-full md:w-72 shrink-0 relative rounded-2xl overflow-hidden shadow-xl bg-muted">
              <img
                src={imageSrc}
                alt="Uploaded selfie"
                className="w-full h-auto object-cover block"
                data-testid="img-selfie"
              />
              {status === "loading" && (
                <div className="absolute inset-0 bg-background/75 backdrop-blur-sm flex flex-col items-center justify-center z-10 animate-in fade-in">
                  <Sparkles className="w-8 h-8 text-primary animate-pulse mb-3" />
                  <p className="text-sm font-medium">{statusText}</p>
                </div>
              )}
            </div>

            {/* Result summary panel */}
            {status === "success" && results && cfg && (
              <div className="flex-1 animate-in fade-in slide-in-from-right-6 duration-500">
                {/* Undertone badge */}
                <div className={`inline-flex items-center gap-2.5 px-4 py-2 rounded-full mb-5 ${cfg.bg} ${cfg.text}`}>
                  <span className="w-3 h-3 rounded-full" style={{ backgroundColor: cfg.dot }} />
                  <span className="font-semibold">{cfg.label} Undertone</span>
                </div>

                <p className="text-sm text-muted-foreground mb-4">{cfg.tagline}</p>
                <p className="text-foreground/90 leading-relaxed mb-6">{results.description}</p>

                {/* Colour data pills */}
                <div className="flex flex-wrap gap-3 mb-6">
                  <DataPill
                    swatch={`rgb(${results.dominantRgb.r},${results.dominantRgb.g},${results.dominantRgb.b})`}
                    label="Skin sample"
                    value={`RGB (${results.dominantRgb.r}, ${results.dominantRgb.g}, ${results.dominantRgb.b})`}
                  />
                  <DataPill
                    swatch={null}
                    label="HSV"
                    value={`${results.hsv.h}° · ${results.hsv.s}% · ${results.hsv.v}%`}
                  />
                </div>

                <Button
                  data-testid="button-reset"
                  onClick={reset}
                  variant="outline"
                  className="rounded-full"
                >
                  <RefreshCw className="w-4 h-4 mr-2" />
                  Try another photo
                </Button>
              </div>
            )}

            {status !== "loading" && status !== "success" && (
              <Button onClick={reset} variant="ghost" className="mt-2">Start over</Button>
            )}
          </div>
        )}

        {/* ── Full results ── */}
        {status === "success" && results && (
          <div className="space-y-14 animate-in fade-in slide-in-from-bottom-6 duration-600">

            {/* Clothing */}
            <Section icon={<Shirt className="w-5 h-5 text-primary" />} title="Best Clothing Colors">
              <SwatchGrid swatches={results.bestClothingColors} />
            </Section>

            {/* Avoid */}
            <Section
              icon={<Ban className="w-5 h-5 text-muted-foreground" />}
              title="Colors to Avoid"
              muted
            >
              <SwatchGrid swatches={results.avoidColors} muted />
            </Section>

            {/* Hair */}
            <Section icon={<Scissors className="w-5 h-5 text-primary" />} title="Hair Color Suggestions">
              <SwatchGrid swatches={results.hairColorSuggestions} wide />
            </Section>

            {/* Makeup */}
            <Section icon={<Brush className="w-5 h-5 text-primary" />} title="Makeup Harmony">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <MakeupCard label="Foundation" desc={results.makeupSuggestions.foundation} />
                <MakeupCard label="Blush"      desc={results.makeupSuggestions.blush} />
                <MakeupCard label="Lip Color"  desc={results.makeupSuggestions.lipColor} />
                <MakeupCard label="Eyeshadow"  desc={results.makeupSuggestions.eyeshadow} />
              </div>
            </Section>

          </div>
        )}
      </main>
    </div>
  );
}

// ─── Sub-components ───────────────────────────────────────────────────────────

function DataPill({ swatch, label, value }: { swatch: string | null; label: string; value: string }) {
  return (
    <div className="flex items-center gap-2.5 bg-card border border-border rounded-xl px-4 py-2.5 shadow-sm text-sm">
      {swatch && <span className="w-5 h-5 rounded-full shrink-0 border border-black/10" style={{ backgroundColor: swatch }} />}
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium font-mono text-xs">{value}</span>
    </div>
  );
}

function Section({
  icon, title, muted = false, children,
}: {
  icon: React.ReactNode;
  title: string;
  muted?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div className="flex items-center gap-2.5 mb-5">
        <div className={`w-9 h-9 rounded-xl flex items-center justify-center ${muted ? "bg-muted" : "bg-primary/10"}`}>
          {icon}
        </div>
        <h3 className={`text-xl font-serif font-medium ${muted ? "text-muted-foreground" : "text-foreground"}`}>
          {title}
        </h3>
      </div>
      {children}
    </div>
  );
}

function SwatchGrid({
  swatches,
  muted = false,
  wide = false,
}: {
  swatches: Array<{ name: string; hex: string }>;
  muted?: boolean;
  wide?: boolean;
}) {
  return (
    <div className={`grid gap-3 ${wide ? "grid-cols-3 sm:grid-cols-5" : "grid-cols-3 sm:grid-cols-4 md:grid-cols-5"}`}>
      {swatches.map((c, i) => (
        <SwatchCard key={i} name={c.name} hex={c.hex} muted={muted} />
      ))}
    </div>
  );
}

function SwatchCard({ name, hex, muted }: { name: string; hex: string; muted?: boolean }) {
  return (
    <div
      data-testid={`card-swatch-${hex.replace("#", "")}`}
      className={`group rounded-2xl overflow-hidden border transition-all duration-200 hover:-translate-y-1 hover:shadow-md ${
        muted ? "border-border/60 opacity-80 hover:opacity-100" : "border-border shadow-sm"
      }`}
    >
      {/* Large colour block */}
      <div className="aspect-[4/3] w-full" style={{ backgroundColor: hex }} />
      {/* Info */}
      <div className="bg-card px-3 py-2.5">
        <p className="text-xs font-semibold leading-tight text-card-foreground">{name}</p>
        <p className="text-[10px] font-mono text-muted-foreground mt-0.5">{hex}</p>
      </div>
    </div>
  );
}

function MakeupCard({ label, desc }: { label: string; desc: string }) {
  return (
    <div className="bg-card rounded-2xl border border-border p-5 shadow-sm">
      <p className="text-[10px] font-bold uppercase tracking-widest text-primary mb-2">{label}</p>
      <p className="text-sm text-card-foreground leading-relaxed">{desc}</p>
    </div>
  );
}
