import { useState, useRef, useCallback, useEffect } from "react";
import { useAnalyzeTone } from "@workspace/api-client-react";
import {
  Upload, Camera, Sparkles, AlertCircle, RefreshCw,
  Shirt, Scissors, Brush, Ban, Sun, CheckCircle2, XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import type { AnalyzeToneResult } from "@workspace/api-client-react";

declare global { interface Window { FaceMesh: any; } }

// ─── Landmark indices ──────────────────────────────────────────────────────────
// Skin sampling regions (cheeks, forehead, nose bridge, chin)
const SKIN_REGIONS: Record<string, number[]> = {
  leftCheek:  [234, 227, 116, 123, 147, 213],
  rightCheek: [454, 447, 345, 352, 376, 433],
  forehead:   [10, 151, 9, 8, 107, 336],
  noseBridge: [6, 197, 195, 5],
  chin:       [152, 377, 400, 148, 176],
};

// Key landmarks for neck/shoulder overlay geometry
const CHIN_TIP    = 152;   // bottom of chin
const JAW_LEFT    = 127;   // left jaw edge
const JAW_RIGHT   = 356;   // right jaw edge
const FOREHEAD_TOP = 10;   // top-centre of forehead — used to measure face height

// ─── Pixel helpers ─────────────────────────────────────────────────────────────
function sampleRegion(
  data: Uint8ClampedArray, imgW: number, imgH: number,
  cx: number, cy: number, radius: number,
): Array<[number, number, number]> {
  const pixels: Array<[number, number, number]> = [];
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy > radius * radius) continue;
      const px = cx + dx, py = cy + dy;
      if (px < 0 || px >= imgW || py < 0 || py >= imgH) continue;
      const i = (py * imgW + px) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const max = Math.max(r, g, b) / 255;
      const min = Math.min(r, g, b) / 255;
      const v = max, s = max === 0 ? 0 : (max - min) / max;
      // Reject deep shadows, blown-out highlights, and near-grey pixels
      if (v < 0.18 || v > 0.97 || s < 0.03) continue;
      pixels.push([r, g, b]);
    }
  }
  return pixels;
}

function median(arr: number[]): number {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s.length % 2 ? s[Math.floor(s.length / 2)] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

// Extract the representative skin colour from MediaPipe landmarks.
// ── Why no brightness normalisation ──────────────────────────────────────────
// Normalising each pixel to a fixed luminance target (a common mistake)
// compresses the warm/cool signal: after normalisation, warm amber skin and
// cool-pink skin can produce almost identical a*/b* values in CIELAB because
// the sRGB→Lab transform is non-linear.  Using the raw median preserves the
// actual hue ratios that the CIELAB classifier needs.
//
// ── Adaptive radius ──────────────────────────────────────────────────────────
// A fixed 8-px radius is invisible on a 4000-px-wide phone photo.  We set
// radius to 2.5% of the face width (jaw-to-jaw distance), giving roughly
// 50 px on a 2000-px face — large enough to collect reliable statistics.
function extractSkinRgb(
  lms: Array<{ x: number; y: number; z: number }>,
  data: Uint8ClampedArray, w: number, h: number,
) {
  // Adaptive radius: 2.5% of the jaw-to-jaw face width
  const jawL = lms[127], jawR = lms[356];
  const faceWidthPx = jawL && jawR ? Math.abs(jawR.x - jawL.x) * w : 0;
  const radius = Math.max(8, Math.round(faceWidthPx * 0.025));

  let all: Array<[number, number, number]> = [];
  for (const ids of Object.values(SKIN_REGIONS))
    for (const id of ids) {
      const lm = lms[id]; if (!lm) continue;
      all = all.concat(sampleRegion(data, w, h, Math.round(lm.x * w), Math.round(lm.y * h), radius));
    }
  if (all.length < 10) return null;
  // Raw median — no brightness adjustment.  The hue ratios are preserved.
  return {
    r: Math.round(median(all.map(p => p[0]))),
    g: Math.round(median(all.map(p => p[1]))),
    b: Math.round(median(all.map(p => p[2]))),
  };
}

// ─── Perceptual colour science ────────────────────────────────────────────────
//
// When you hold a colour swatch near your face, the swatch doesn't change —
// but your skin features do.  A harmonious colour:
//   • brings out your skin's natural warmth or coolness
//   • creates enough luminance contrast to make your face look defined
//   • doesn't introduce a competing colour temperature that creates visual noise
//
// We model this with three signals computed in the perceptually-uniform CIELAB
// colour space, then combine them into a 0-100 compatibility score.

// sRGB byte (0-255) → linear light
function linearise(c: number): number {
  const n = c / 255;
  return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
}

// Linear RGB → CIELAB (D65 illuminant)
function rgbToLab(r: number, g: number, b: number): [number, number, number] {
  const rl = linearise(r), gl = linearise(g), bl = linearise(b);
  // Linear RGB → XYZ (D65)
  const X = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / 0.95047;
  const Y = (0.2126729 * rl + 0.7151522 * gl + 0.0721750 * bl) / 1.00000;
  const Z = (0.0193339 * rl + 0.1191920 * gl + 0.9503041 * bl) / 1.08883;
  const f = (t: number) => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
  const L = 116 * f(Y) - 16;
  const a = 500 * (f(X) - f(Y));
  const bStar = 200 * (f(Y) - f(Z));
  return [L, a, bStar];
}

// Parse a CSS hex colour → {r,g,b}
function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// Hue angle (°) from CIELAB a* b*
function labHue(a: number, b: number): number {
  return (Math.atan2(b, a) * 180) / Math.PI;
}

// Smallest angular difference between two hue angles
function hueDiff(h1: number, h2: number): number {
  const d = Math.abs(h1 - h2) % 360;
  return d > 180 ? 360 - d : d;
}

interface HarmonyAnalysis {
  score: number;           // 0-100 overall compatibility
  verdict: "suits" | "avoid" | "neutral";
  headline: string;        // "This colour suits you!"
  reason: string;          // short explanation
  signals: {
    temperatureMatch: number;   // 0-100
    contrast: number;           // 0-100
    harmonyType: string;        // e.g. "complementary", "analogous"
    harmonyScore: number;       // 0-100
  };
}

/**
 * Analyses how a clothing colour interacts with detected skin.
 *
 * @param skinRgb   The median sampled skin colour (from FaceMesh extraction)
 * @param colorHex  The candidate clothing colour (#rrggbb)
 * @param undertone "warm" | "cool" | "neutral"
 */
function analyzeColorHarmony(
  skinRgb: { r: number; g: number; b: number },
  colorHex: string,
  undertone: string,
): HarmonyAnalysis {
  const [sL, sA, sB] = rgbToLab(skinRgb.r, skinRgb.g, skinRgb.b);
  const [cR, cG, cB] = hexToRgb(colorHex);
  const [cL, cA, cBStar] = rgbToLab(cR, cG, cB);

  // ── Signal 1: Temperature alignment ──────────────────────────────────────
  // CIELAB b* > 0 = yellow/warm  |  b* < 0 = blue/cool
  // The clothing colour's warmth is its b* (positive=warm, negative=cool).
  // A warm skin tone is flattered by warm–neutral colours, and vice-versa.
  const skinWarm  = sB;         // positive = warm skin
  const colorWarm = cBStar;     // positive = warm colour

  // Agreement: both warm or both cool = good; mismatch = tension
  // Score 100 when signs agree strongly, drops toward 0 on strong mismatch
  const tempProduct  = skinWarm * colorWarm;   // positive = agree, negative = clash
  const tempMagnitude = Math.max(Math.abs(skinWarm), Math.abs(colorWarm), 1);
  const tempRaw  = tempProduct / (tempMagnitude * tempMagnitude) * 100;
  // Map [-100, 100] → [0, 100]
  const temperatureMatch = Math.max(0, Math.min(100, 50 + tempRaw * 0.5));

  // ── Signal 2: Luminance contrast ─────────────────────────────────────────
  // WCAG-style: the face needs contrast against the clothing to look defined.
  // Too little contrast → features are lost (colour "merges" with skin).
  // Too much → overpowering.  Ideal band ΔL ≈ 25–60.
  const deltaL = Math.abs(sL - cL);
  let contrast = 0;
  if (deltaL < 5)        contrast = 20;   // near-identical — washes out
  else if (deltaL < 20)  contrast = 50 + (deltaL - 5) * (30 / 15);
  else if (deltaL <= 60) contrast = 80 + (deltaL - 20) * (20 / 40);
  else                   contrast = Math.max(40, 100 - (deltaL - 60) * 1.5); // too high = harsh

  // ── Signal 3: Hue harmony ─────────────────────────────────────────────────
  // Based on classical colour wheel relationships, scored in CIELAB hue angle.
  const skinHue  = labHue(sA, sB);
  const colorHue = labHue(cA, cBStar);
  const diff     = hueDiff(skinHue, colorHue);

  // Harmony windows (degrees of separation):
  //   Analogous      0–30   → highly flattering, colours "echo" the skin
  //   Split-compl.   150–180 → classic complement, creates vibrant definition
  //   Triadic        115–145 → balanced, interesting
  //   Neutral        30–70  → safe, low energy
  //   Clash          70–115 → competing tones, harder to wear
  let harmonyType  = "";
  let harmonyScore = 0;
  if (diff <= 30)                    { harmonyType = "analogous";      harmonyScore = 90; }
  else if (diff <= 70)               { harmonyType = "tonal";          harmonyScore = 65; }
  else if (diff <= 115)              { harmonyType = "clash zone";     harmonyScore = 35; }
  else if (diff <= 145)              { harmonyType = "triadic";        harmonyScore = 70; }
  else                               { harmonyType = "complementary";  harmonyScore = 85; }

  // Low-chroma colours (blacks, whites, navies, beiges) are universally wearable
  const colorChroma = Math.sqrt(cA * cA + cBStar * cBStar);
  if (colorChroma < 18) { harmonyType = "neutral/achromatic"; harmonyScore = Math.max(harmonyScore, 70); }

  // ── Weighted combination ─────────────────────────────────────────────────
  // Temperature is the strongest predictor for skin undertone compatibility.
  const raw = temperatureMatch * 0.45 + contrast * 0.30 + harmonyScore * 0.25;
  const score = Math.round(Math.max(0, Math.min(100, raw)));

  // ── Verdict ──────────────────────────────────────────────────────────────
  let verdict: "suits" | "avoid" | "neutral";
  let headline: string;
  let reason: string;

  if (score >= 68) {
    verdict  = "suits";
    headline = "This colour suits you!";
    reason = harmonyType === "analogous"
      ? "It echoes your skin's natural hue, making your complexion glow."
      : harmonyType === "complementary"
      ? "The contrast with your skin sharpens and defines your features."
      : `Good luminance contrast + ${harmonyType} harmony enhances your undertone.`;
  } else if (score <= 42) {
    verdict  = "avoid";
    headline = "This colour may not suit you.";
    reason = temperatureMatch < 40
      ? undertone === "warm"
        ? "Cool-toned shades can cancel out your warm golden skin and create a grey cast."
        : "Warm-toned shades can clash with your cool/rosy skin, making it look ruddy."
      : contrast < 35
      ? "Too close to your skin tone — features blend in and lose definition."
      : "The colour temperature fights with your undertone, creating visual noise.";
  } else {
    verdict  = "neutral";
    headline = "This colour is wearable for you.";
    reason = "It doesn't strongly amplify or clash — styling and fabric choice will determine the result.";
  }

  return { score, verdict, headline, reason, signals: { temperatureMatch: Math.round(temperatureMatch), contrast: Math.round(contrast), harmonyType, harmonyScore } };
}

// ─── Try-on overlay renderer ───────────────────────────────────────────────────
// Always renders into a fixed 480×640 portrait canvas so that:
//   • The image is never distorted regardless of its original aspect ratio
//   • Landmark pixel coordinates are always correct and consistent
//   • The clothing overlay is always visible even on close-up selfies
//
// Image is drawn "scale-to-cover" (fills canvas, may crop edges — same as
// CSS object-cover) so the face is always visible and centred.
//
// Clothing proportions (1 head = forehead-to-chin in canvas pixels):
//   collarbone  ≈ chin + 0.42 heads   — clamped to ≤ 75% canvas height
//   shoulders   ≈ collarbone + 0.43 heads
//   width       ≈ 2.1× face width at shoulders
//
const CW = 480, CH = 640; // fixed portrait canvas size

function drawTryOn(
  canvas: HTMLCanvasElement,
  img: HTMLImageElement,
  lms: Array<{ x: number; y: number; z: number }>,
  hex: string,
) {
  // ── 1. Fix canvas to portrait size & draw image scale-to-cover ──────────────
  canvas.width  = CW;
  canvas.height = CH;
  const ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, CW, CH);

  // Scale the image to cover the canvas (fills fully, crops excess)
  const scale   = Math.max(CW / img.width, CH / img.height);
  const drawW   = img.width  * scale;
  const drawH   = img.height * scale;
  const offsetX = (CW - drawW) / 2;   // negative when cropping horizontally
  const offsetY = (CH - drawH) / 2;   // negative when cropping vertically
  ctx.drawImage(img, offsetX, offsetY, drawW, drawH);

  // ── 2. Map normalized landmarks → canvas pixel space ────────────────────────
  // MediaPipe landmarks are normalised to [0,1] relative to the original image.
  // We apply the same scale + offset used when drawing the image above.
  const px = (lm: { x: number }) => lm.x * img.width  * scale + offsetX;
  const py = (lm: { y: number }) => lm.y * img.height * scale + offsetY;

  const forehead = lms[FOREHEAD_TOP];
  const chin     = lms[CHIN_TIP];
  const jawL     = lms[JAW_LEFT];
  const jawR     = lms[JAW_RIGHT];
  if (!forehead || !chin || !jawL || !jawR) return;

  const foreheadPy = py(forehead);
  const chinPy     = py(chin);
  const faceH      = Math.max(chinPy - foreheadPy, 10); // face height in canvas px
  const faceW      = Math.abs(px(jawR) - px(jawL));      // face width in canvas px
  const centerX    = (px(jawL) + px(jawR)) / 2;

  // ── 3. Drape keypoints ───────────────────────────────────────────────────────
  // Matches professional colour-analysis draping style: a wide cape/shawl at
  // the collarbone, neck fully exposed via a smooth U-notch at the top.
  //
  //   neckTopY ──   ╔═════╗   ← U-notch (neck visible above this)
  //   collarY  ──  ╝       ╚  ← wide cape top at collarbone level
  //               |         |
  //               └─────────┘  ← canvas bottom (fans out toward hem)
  //
  // Collarbone: 0.38 heads below chin, clamped so overlay is always visible
  const rawCollarY = chinPy + faceH * 0.38;
  const collarY    = Math.min(rawCollarY, CH * 0.72);

  // Top of the U-notch — just below chin, exposing the full neck
  const rawNeckTopY = chinPy + faceH * 0.10;
  const neckTopY    = Math.min(rawNeckTopY, collarY - 5);

  // Natural throat-curve dip between neckTopY and collarY
  const neckDipY = neckTopY + (collarY - neckTopY) * 0.40;

  // Half-widths at each zone
  const halfNeckW     = Math.max(faceW * 0.22, 18);
  const halfDrapeTopW = Math.min(faceW * 0.92, CW * 0.46);
  const halfDrapeBotW = Math.min(faceW * 1.35, CW * 0.49);

  // ── 4. Parse hex colour ──────────────────────────────────────────────────────
  const n  = parseInt(hex.slice(1), 16);
  const rr = (n >> 16) & 255;
  const gg = (n >> 8)  & 255;
  const bb = n & 255;

  // ── 5. Gradient ──────────────────────────────────────────────────────────────
  const grad = ctx.createLinearGradient(centerX, collarY, centerX, CH);
  grad.addColorStop(0,    `rgba(${rr},${gg},${bb},0.88)`);
  grad.addColorStop(0.25, `rgba(${rr},${gg},${bb},0.82)`);
  grad.addColorStop(0.70, `rgba(${rr},${gg},${bb},0.76)`);
  grad.addColorStop(1,    `rgba(${rr},${gg},${bb},0.68)`);

  // ── 6. Draw drape silhouette ──────────────────────────────────────────────────
  ctx.save();
  ctx.beginPath();

  // Start: left outer top corner (collarbone level, wide)
  ctx.moveTo(centerX - halfDrapeTopW, collarY);

  // Left shoulder → left neck edge: sweep inward & upward
  ctx.bezierCurveTo(
    centerX - halfDrapeTopW * 0.55, collarY,
    centerX - halfNeckW * 1.6,      neckDipY,
    centerX - halfNeckW,            neckTopY,
  );

  // U-notch across the neck opening (gentle concave arc)
  ctx.bezierCurveTo(
    centerX - halfNeckW * 0.3, neckTopY + (collarY - neckTopY) * 0.32,
    centerX + halfNeckW * 0.3, neckTopY + (collarY - neckTopY) * 0.32,
    centerX + halfNeckW,       neckTopY,
  );

  // Right neck edge → right outer top: sweep outward & downward
  ctx.bezierCurveTo(
    centerX + halfNeckW * 1.6,      neckDipY,
    centerX + halfDrapeTopW * 0.55, collarY,
    centerX + halfDrapeTopW,        collarY,
  );

  // Right side: outer top → hem (slight outward flare)
  ctx.bezierCurveTo(
    centerX + halfDrapeTopW + (halfDrapeBotW - halfDrapeTopW) * 0.4, collarY + (CH - collarY) * 0.5,
    centerX + halfDrapeBotW, CH * 0.88,
    centerX + halfDrapeBotW, CH,
  );

  // Hem
  ctx.lineTo(centerX - halfDrapeBotW, CH);

  // Left side: hem → outer top (mirror)
  ctx.bezierCurveTo(
    centerX - halfDrapeBotW, CH * 0.88,
    centerX - halfDrapeTopW - (halfDrapeBotW - halfDrapeTopW) * 0.4, collarY + (CH - collarY) * 0.5,
    centerX - halfDrapeTopW, collarY,
  );

  ctx.closePath();

  ctx.shadowBlur  = faceH * 0.04;
  ctx.shadowColor = `rgba(${rr},${gg},${bb},0.20)`;
  ctx.fillStyle   = grad;
  ctx.fill();

  // Fabric-edge highlight along the top of the drape
  ctx.shadowBlur  = 0;
  ctx.strokeStyle = `rgba(255,255,255,0.20)`;
  ctx.lineWidth   = Math.max(faceH * 0.008, 1.5);
  ctx.beginPath();
  ctx.moveTo(centerX - halfDrapeTopW, collarY);
  ctx.bezierCurveTo(
    centerX - halfDrapeTopW * 0.55, collarY,
    centerX - halfNeckW * 1.6,      neckDipY,
    centerX - halfNeckW,            neckTopY,
  );
  ctx.bezierCurveTo(
    centerX - halfNeckW * 0.3, neckTopY + (collarY - neckTopY) * 0.32,
    centerX + halfNeckW * 0.3, neckTopY + (collarY - neckTopY) * 0.32,
    centerX + halfNeckW,       neckTopY,
  );
  ctx.bezierCurveTo(
    centerX + halfNeckW * 1.6,      neckDipY,
    centerX + halfDrapeTopW * 0.55, collarY,
    centerX + halfDrapeTopW,        collarY,
  );
  ctx.stroke();

  ctx.restore();
}

// ─── Helpers for try-on palette dots ─────────────────────────────────────────
// Quick list-based check to put green/red dots on palette swatches
function paletteStatus(hex: string, res: AnalyzeToneResult): "best" | "avoid" | "other" {
  const n = hex.toUpperCase();
  if (res.bestClothingColors.some(c => c.hex.toUpperCase() === n)) return "best";
  if (res.avoidColors.some(c => c.hex.toUpperCase() === n))        return "avoid";
  return "other";
}

// ─── Undertone config ─────────────────────────────────────────────────────────
const undertoneConfig = {
  warm:    { label: "Warm",    tagline: "Golden · Peachy · Yellow-based",  bg: "bg-amber-100", text: "text-amber-800", dot: "#C2714F" },
  cool:    { label: "Cool",    tagline: "Pink · Rosy · Blue-based",        bg: "bg-blue-100",  text: "text-blue-800",  dot: "#4169E1" },
  neutral: { label: "Neutral", tagline: "Balanced · Versatile · Muted",    bg: "bg-stone-100", text: "text-stone-700", dot: "#8C8680" },
} as const;

// ─── Component ────────────────────────────────────────────────────────────────
export default function Home() {
  // Input mode: upload or camera
  const [inputMode, setInputMode] = useState<"upload" | "camera">("upload");

  // Camera state
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError]   = useState<string | null>(null);
  const videoRef    = useRef<HTMLVideoElement>(null);
  const streamRef   = useRef<MediaStream | null>(null);

  // Image & analysis state
  const [imageSrc, setImageSrc]   = useState<string | null>(null);
  const [capturedImg]             = useState<HTMLImageElement>(() => new Image());
  const [landmarks, setLandmarks] = useState<Array<{ x: number; y: number; z: number }> | null>(null);
  const [status, setStatus]       = useState<"idle" | "loading" | "success" | "error">("idle");
  const [statusText, setStatusText] = useState("");
  const [error, setError]         = useState<string | null>(null);
  const [results, setResults]     = useState<AnalyzeToneResult | null>(null);

  // Try-on state
  const tryOnCanvasRef         = useRef<HTMLCanvasElement>(null);
  const [tryOnColor, setTryOnColor] = useState<string | null>(null);
  const fileInputRef           = useRef<HTMLInputElement>(null);

  // ── API mutation ─────────────────────────────────────────────────────────────
  const analyzeToneMutation = useAnalyzeTone({
    mutation: {
      onSuccess: (data) => { setResults(data); setStatus("success"); },
      onError:   (err: any) => { setError(err?.error ?? "Failed to analyze skin tone"); setStatus("error"); },
    },
  });

  // ── Camera lifecycle ─────────────────────────────────────────────────────────
  const startCamera = async () => {
    setCameraError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      streamRef.current = stream;
      if (videoRef.current) videoRef.current.srcObject = stream;
      setCameraActive(true);
    } catch (e: any) {
      setCameraError(e.message ?? "Could not access camera. Check browser permissions.");
    }
  };

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach(t => t.stop());
    streamRef.current = null;
    setCameraActive(false);
  }, []);

  // Stop camera when switching to upload mode or unmounting
  useEffect(() => {
    if (inputMode === "upload") stopCamera();
    return () => stopCamera();
  }, [inputMode, stopCamera]);

  // Capture a frame from the webcam
  const captureFrame = () => {
    const video = videoRef.current;
    if (!video) return;
    const canvas = document.createElement("canvas");
    canvas.width  = video.videoWidth  || 640;
    canvas.height = video.videoHeight || 480;
    canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
    stopCamera();
    processImage(dataUrl);
  };

  // ── Core image processing ─────────────────────────────────────────────────────
  const processImage = useCallback(async (imgUrl: string) => {
    setImageSrc(imgUrl);
    setStatus("loading");
    setError(null);
    setResults(null);
    setLandmarks(null);
    setTryOnColor(null);

    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = async () => {
      try {
        setStatusText("Loading FaceMesh model…");
        if (!window.FaceMesh) throw new Error("FaceMesh not loaded. Check internet connection.");

        const faceMesh = new window.FaceMesh({
          locateFile: (f: string) => `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh/${f}`,
        });
        faceMesh.setOptions({ maxNumFaces: 1, refineLandmarks: true, minDetectionConfidence: 0.5, minTrackingConfidence: 0.5 });

        faceMesh.onResults((fr: any) => {
          if (!fr.multiFaceLandmarks?.length) {
            setError("No face detected. Try a well-lit, front-facing photo.");
            setStatus("error");
            return;
          }
          const lms = fr.multiFaceLandmarks[0];

          // ── Photo validation ──────────────────────────────────────────────
          // Require a selfie: face must be between 12% and 78% of image height,
          // and the chin must sit above 88% so shoulders are plausibly in frame.
          const foreheadFrac = lms[10]?.y ?? 0;
          const chinFrac     = lms[152]?.y ?? 1;
          const faceHFrac    = chinFrac - foreheadFrac;

          if (faceHFrac < 0.12) {
            setError("Face is too small in the photo. Please upload a selfie where your face and shoulders fill most of the frame.");
            setStatus("error"); return;
          }
          if (faceHFrac > 0.78) {
            setError("Photo is too zoomed in — we can't see your shoulders. Please use a selfie that shows from your forehead down to your shoulders.");
            setStatus("error"); return;
          }
          if (chinFrac > 0.88) {
            setError("Your chin is too close to the bottom of the photo. Please use a selfie that includes your shoulders below your face.");
            setStatus("error"); return;
          }

          setLandmarks(lms);

          // Copy img reference so try-on can use it later
          Object.assign(capturedImg, { src: imgUrl });

          const offscreen = document.createElement("canvas");
          offscreen.width  = img.width;
          offscreen.height = img.height;
          const ctx = offscreen.getContext("2d")!;
          ctx.drawImage(img, 0, 0);
          const { data } = ctx.getImageData(0, 0, img.width, img.height);

          const rgb = extractSkinRgb(lms, data, img.width, img.height);
          if (!rgb) { setError("Could not sample skin pixels — try a clearer photo."); setStatus("error"); return; }

          setStatusText("Classifying undertone…");
          analyzeToneMutation.mutate({ data: rgb });
        });

        setStatusText("Detecting face landmarks…");
        await faceMesh.send({ image: img });
      } catch (e: any) { setError(e.message ?? "Unexpected error."); setStatus("error"); }
    };
    img.onerror = () => { setError("Could not load image."); setStatus("error"); };
    img.src = imgUrl;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analyzeToneMutation]);

  // ── Redraw try-on canvas when color changes ──────────────────────────────────
  useEffect(() => {
    if (!tryOnCanvasRef.current || !landmarks || !tryOnColor || !imageSrc) return;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      // drawTryOn owns the canvas dimensions — it sets them to a fixed portrait size
      drawTryOn(tryOnCanvasRef.current!, img, landmarks, tryOnColor);
    };
    img.src = imageSrc;
  }, [tryOnColor, landmarks, imageSrc]);

  // ── File upload ───────────────────────────────────────────────────────────────
  const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]; if (!file) return;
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

  // ── Reset ─────────────────────────────────────────────────────────────────────
  const reset = () => {
    setImageSrc(null); setResults(null); setError(null);
    setStatus("idle"); setLandmarks(null); setTryOnColor(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const cfg = results ? undertoneConfig[results.undertone as keyof typeof undertoneConfig] : null;

  // Perceptual colour harmony analysis for the currently selected try-on colour.
  // Re-computed whenever the selected colour or results change — instant, no API call needed.
  const harmonyAnalysis = tryOnColor && results
    ? analyzeColorHarmony(results.dominantRgb, tryOnColor, results.undertone)
    : null;

  // All palette colors = best + avoid (for try-on, show all so user can compare)
  const allPaletteColors = results
    ? [...results.bestClothingColors, ...results.avoidColors]
    : [];

  // ─────────────────────────────────────────────────────────────────────────────
  return (
    <div className="min-h-screen bg-background text-foreground">

      {/* ── Header ── */}
      <header className="pt-12 pb-8 px-6 text-center max-w-2xl mx-auto">
        <div className="inline-flex items-center gap-2 bg-primary/10 text-primary text-xs font-semibold px-3 py-1 rounded-full mb-5 tracking-wider uppercase">
          <Sun className="w-3.5 h-3.5" /> Skin Tone Analysis
        </div>
        <h1 className="text-4xl md:text-5xl font-serif mb-3 leading-tight">Discover Your True Colors</h1>
        <p className="text-base text-muted-foreground leading-relaxed">
          Analyse your skin undertone and try on clothing colors virtually — all in your browser.
        </p>
      </header>

      <main className="max-w-5xl mx-auto px-4 sm:px-6 pb-28">

        {/* Error banner */}
        {error && (
          <Alert variant="destructive" className="mb-6 animate-in fade-in">
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>Analysis failed</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {/* ── INPUT SECTION ── */}
        {!imageSrc && (
          <>
            {/* Mode tabs */}
            <div className="flex gap-2 mb-5 justify-center">
              {(["upload", "camera"] as const).map(mode => (
                <button
                  key={mode}
                  data-testid={`tab-${mode}`}
                  onClick={() => setInputMode(mode)}
                  className={`flex items-center gap-2 px-5 py-2.5 rounded-full text-sm font-medium transition-all ${
                    inputMode === mode
                      ? "bg-primary text-primary-foreground shadow-sm"
                      : "bg-card border border-border text-muted-foreground hover:bg-secondary/40"
                  }`}
                >
                  {mode === "upload" ? <><Upload className="w-4 h-4" /> Upload photo</> : <><Camera className="w-4 h-4" /> Use camera</>}
                </button>
              ))}
            </div>

            {/* Upload zone */}
            {inputMode === "upload" && (
              <div
                data-testid="upload-zone"
                className="border-2 border-dashed border-primary/25 bg-card hover:bg-secondary/20 hover:border-primary/40 transition-all cursor-pointer rounded-3xl p-14 text-center flex flex-col items-center justify-center min-h-[260px]"
                onDragOver={(e) => e.preventDefault()}
                onDrop={handleDrop}
                onClick={() => fileInputRef.current?.click()}
              >
                <div className="w-14 h-14 bg-primary/10 rounded-2xl flex items-center justify-center mb-4">
                  <Upload className="w-6 h-6 text-primary" />
                </div>
                <p className="text-base font-medium mb-1">Drop your selfie here</p>
                <p className="text-sm text-muted-foreground">or click to browse — JPEG, PNG, WebP</p>
                <input ref={fileInputRef} type="file" className="hidden" accept="image/jpeg,image/png,image/webp" onChange={onFileChange} />
              </div>
            )}

            {/* Camera zone */}
            {inputMode === "camera" && (
              <div className="rounded-3xl bg-card border border-border overflow-hidden shadow-sm">
                {cameraError && (
                  <div className="p-8 text-center text-sm text-destructive">
                    <AlertCircle className="w-6 h-6 mx-auto mb-2" />
                    {cameraError}
                    <br />
                    <span className="text-muted-foreground text-xs mt-1 block">
                      Make sure you allow camera access in your browser.
                    </span>
                  </div>
                )}

                {!cameraActive && !cameraError && (
                  <div className="p-14 flex flex-col items-center justify-center text-center min-h-[260px]">
                    <div className="w-14 h-14 bg-primary/10 rounded-2xl flex items-center justify-center mb-4">
                      <Camera className="w-6 h-6 text-primary" />
                    </div>
                    <p className="text-base font-medium mb-3">Take a selfie</p>
                    <Button onClick={startCamera} className="rounded-full">
                      <Camera className="w-4 h-4 mr-2" /> Start camera
                    </Button>
                  </div>
                )}

                {cameraActive && (
                  <div className="relative">
                    {/* Live preview */}
                    <video
                      ref={videoRef}
                      autoPlay
                      playsInline
                      muted
                      className="w-full max-h-[420px] object-cover block"
                      style={{ transform: "scaleX(-1)" }} /* Mirror for selfie feel */
                      data-testid="video-preview"
                    />
                    {/* Overlay guide */}
                    <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                      <div className="w-40 h-52 border-2 border-white/50 rounded-full opacity-60" />
                    </div>
                    {/* Controls */}
                    <div className="absolute bottom-4 left-0 right-0 flex justify-center gap-3">
                      <button
                        data-testid="button-capture"
                        onClick={captureFrame}
                        className="w-16 h-16 rounded-full bg-white border-4 border-primary shadow-xl flex items-center justify-center hover:scale-105 transition-transform"
                        title="Capture photo"
                      >
                        <Camera className="w-6 h-6 text-primary" />
                      </button>
                      <button
                        onClick={stopCamera}
                        className="w-10 h-10 rounded-full bg-black/40 text-white flex items-center justify-center self-center hover:bg-black/60 transition-colors text-xs"
                        title="Cancel"
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* ── IMAGE + LOADING ── */}
        {imageSrc && status === "loading" && (
          <div className="flex flex-col items-center justify-center py-16 text-center animate-in fade-in">
            <div className="w-32 h-32 rounded-2xl overflow-hidden shadow-xl mb-6 relative">
              <img src={imageSrc} alt="" className="w-full h-full object-cover" />
              <div className="absolute inset-0 bg-background/70 backdrop-blur-sm flex items-center justify-center">
                <Sparkles className="w-8 h-8 text-primary animate-pulse" />
              </div>
            </div>
            <p className="text-sm font-medium text-foreground">{statusText}</p>
            <p className="text-xs text-muted-foreground mt-1">This may take a few seconds…</p>
          </div>
        )}

        {/* ── RESULTS ── */}
        {status === "success" && results && cfg && (
          <div className="animate-in fade-in duration-500">

            {/* ── Summary row ── */}
            <div className="flex flex-col md:flex-row gap-6 mb-10 items-start">
              {/* Thumbnail */}
              <div className="w-full md:w-52 shrink-0 rounded-2xl overflow-hidden shadow-lg">
                <img src={imageSrc!} alt="Your selfie" className="w-full h-auto object-cover block" />
              </div>

              {/* Undertone summary */}
              <div className="flex-1">
                <div className={`inline-flex items-center gap-2.5 px-4 py-2 rounded-full mb-4 ${cfg.bg} ${cfg.text}`}>
                  <span className="w-3 h-3 rounded-full" style={{ backgroundColor: cfg.dot }} />
                  <span className="font-semibold">{cfg.label} Undertone</span>
                </div>
                <p className="text-xs text-muted-foreground mb-3">{cfg.tagline}</p>
                <p className="text-sm text-foreground/90 leading-relaxed mb-4">{results.description}</p>
                <div className="flex flex-wrap gap-2.5 mb-5">
                  <DataPill
                    swatch={`rgb(${results.dominantRgb.r},${results.dominantRgb.g},${results.dominantRgb.b})`}
                    label="Skin sample"
                    value={`RGB (${results.dominantRgb.r}, ${results.dominantRgb.g}, ${results.dominantRgb.b})`}
                  />
                  <DataPill swatch={null} label="HSV" value={`${results.hsv.h}° · ${results.hsv.s}% · ${results.hsv.v}%`} />
                </div>
                <Button onClick={reset} variant="outline" className="rounded-full">
                  <RefreshCw className="w-4 h-4 mr-2" /> Try another photo
                </Button>
              </div>
            </div>

            {/* ── Virtual Try-On ── */}
            <div className="mb-14 bg-secondary/30 rounded-3xl border border-secondary/50 p-6 md:p-8">
              <div className="flex items-center gap-2.5 mb-2">
                <div className="w-9 h-9 rounded-xl bg-primary/10 flex items-center justify-center">
                  <Shirt className="w-5 h-5 text-primary" />
                </div>
                <h3 className="text-xl font-serif font-medium">Virtual Color Try-On</h3>
              </div>
              <p className="text-sm text-muted-foreground mb-6">
                Select a color below to see it draped on your photo. Best-match colors are highlighted.
              </p>

              <div className="flex flex-col lg:flex-row gap-6 items-start">
                {/* Canvas — always 480×640 internally, CSS scales it to fit the column */}
                <div className="w-full lg:w-64 shrink-0 rounded-2xl overflow-hidden shadow-lg bg-muted">
                  {tryOnColor ? (
                    <canvas
                      ref={tryOnCanvasRef}
                      className="w-full h-auto block"
                      data-testid="canvas-tryon"
                    />
                  ) : (
                    <div className="relative aspect-[3/4]">
                      <img
                        src={imageSrc!}
                        alt="Your photo"
                        className="w-full h-full object-cover absolute inset-0"
                      />
                      <div className="absolute inset-0 bg-background/60 flex items-center justify-center">
                        <p className="text-sm font-medium text-foreground/80 px-4 text-center">
                          Pick a color to see the try-on
                        </p>
                      </div>
                    </div>
                  )}
                </div>

                {/* Palette & suitability */}
                <div className="flex-1">
                  {/* Perceptual harmony analysis verdict */}
                  {harmonyAnalysis && (
                    <div className={`rounded-2xl border mb-5 overflow-hidden ${
                      harmonyAnalysis.verdict === "suits"
                        ? "bg-green-50 border-green-200"
                        : harmonyAnalysis.verdict === "avoid"
                        ? "bg-red-50 border-red-200"
                        : "bg-muted border-border"
                    }`}>
                      {/* Headline row */}
                      <div className="flex items-start gap-3 px-5 pt-4 pb-3">
                        {harmonyAnalysis.verdict === "suits"   && <CheckCircle2 className="w-5 h-5 text-green-600 shrink-0 mt-0.5" />}
                        {harmonyAnalysis.verdict === "avoid"   && <XCircle      className="w-5 h-5 text-red-500   shrink-0 mt-0.5" />}
                        {harmonyAnalysis.verdict === "neutral" && <Sparkles     className="w-5 h-5 text-muted-foreground shrink-0 mt-0.5" />}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <p className={`font-semibold text-sm ${
                              harmonyAnalysis.verdict === "suits"   ? "text-green-700"
                              : harmonyAnalysis.verdict === "avoid" ? "text-red-600"
                              : "text-foreground"
                            }`}>
                              {harmonyAnalysis.headline}
                            </p>
                            {/* Compatibility score badge */}
                            <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${
                              harmonyAnalysis.score >= 68 ? "bg-green-200 text-green-800"
                              : harmonyAnalysis.score <= 42 ? "bg-red-200 text-red-700"
                              : "bg-stone-200 text-stone-700"
                            }`}>
                              {harmonyAnalysis.score}% match
                            </span>
                          </div>
                          <p className="text-xs text-muted-foreground mt-1 leading-relaxed">{harmonyAnalysis.reason}</p>
                        </div>
                      </div>

                      {/* Signal breakdown bar */}
                      <div className="px-5 pb-4 grid grid-cols-3 gap-3">
                        <SignalBar
                          label="Temp. match"
                          value={harmonyAnalysis.signals.temperatureMatch}
                          tip={harmonyAnalysis.signals.temperatureMatch >= 60
                            ? "Colour temperature aligns with your undertone"
                            : "Colour temperature contrasts with your undertone"}
                        />
                        <SignalBar
                          label="Contrast"
                          value={harmonyAnalysis.signals.contrast}
                          tip="Luminance difference — defines facial features"
                        />
                        <SignalBar
                          label="Harmony"
                          value={harmonyAnalysis.signals.harmonyScore}
                          tip={`Hue relationship: ${harmonyAnalysis.signals.harmonyType}`}
                        />
                      </div>
                    </div>
                  )}

                  {/* Color palette grid */}
                  <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3">
                    Tap a color to try it on
                  </p>
                  <div className="grid grid-cols-5 sm:grid-cols-6 gap-2.5">
                    {allPaletteColors.map((c, i) => {
                      const suit = paletteStatus(c.hex, results);
                      const isSelected = tryOnColor === c.hex;
                      return (
                        <button
                          key={i}
                          data-testid={`tryon-color-${c.hex.replace("#","")}`}
                          onClick={() => setTryOnColor(c.hex)}
                          title={c.name}
                          className={`group relative rounded-xl overflow-hidden transition-all duration-200 ${
                            isSelected
                              ? "ring-2 ring-offset-2 ring-primary scale-105 shadow-md"
                              : "hover:scale-105 hover:shadow-sm"
                          }`}
                        >
                          <div className="aspect-square" style={{ backgroundColor: c.hex }} />
                          {/* Best / avoid indicator */}
                          {suit === "best" && (
                            <div className="absolute top-1 right-1 w-3.5 h-3.5 bg-green-400 rounded-full border border-white shadow-sm" title="Best match" />
                          )}
                          {suit === "avoid" && (
                            <div className="absolute top-1 right-1 w-3.5 h-3.5 bg-red-400 rounded-full border border-white shadow-sm" title="Avoid" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex gap-3 mt-3 text-xs text-muted-foreground">
                    <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-full bg-green-400 inline-block" /> Best match</span>
                    <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-full bg-red-400   inline-block" /> Avoid</span>
                  </div>

                  {tryOnColor && (
                    <button
                      onClick={() => setTryOnColor(null)}
                      className="mt-4 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                    >
                      Clear try-on
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* ── Best clothing colours ── */}
            <Section icon={<Shirt className="w-5 h-5 text-primary" />} title="Best Clothing Colors">
              <SwatchGrid swatches={results.bestClothingColors} />
            </Section>

            {/* ── Avoid ── */}
            <Section icon={<Ban className="w-5 h-5 text-muted-foreground" />} title="Colors to Avoid" muted>
              <SwatchGrid swatches={results.avoidColors} muted />
            </Section>

            {/* ── Hair ── */}
            <Section icon={<Scissors className="w-5 h-5 text-primary" />} title="Hair Color Suggestions">
              <SwatchGrid swatches={results.hairColorSuggestions} cols={5} />
            </Section>

            {/* ── Makeup ── */}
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

// ─── Sub-components ────────────────────────────────────────────────────────────

function DataPill({ swatch, label, value }: { swatch: string | null; label: string; value: string }) {
  return (
    <div className="flex items-center gap-2 bg-card border border-border rounded-xl px-3.5 py-2 shadow-sm text-sm">
      {swatch && <span className="w-4 h-4 rounded-full shrink-0 border border-black/10" style={{ backgroundColor: swatch }} />}
      <span className="text-muted-foreground text-xs">{label}</span>
      <span className="font-medium font-mono text-xs">{value}</span>
    </div>
  );
}

function Section({
  icon, title, muted = false, children,
}: { icon: React.ReactNode; title: string; muted?: boolean; children: React.ReactNode }) {
  return (
    <div className="mb-12">
      <div className="flex items-center gap-2.5 mb-5">
        <div className={`w-9 h-9 rounded-xl flex items-center justify-center ${muted ? "bg-muted" : "bg-primary/10"}`}>
          {icon}
        </div>
        <h3 className={`text-xl font-serif font-medium ${muted ? "text-muted-foreground" : "text-foreground"}`}>{title}</h3>
      </div>
      {children}
    </div>
  );
}

function SwatchGrid({
  swatches, muted = false, cols = 5,
}: { swatches: Array<{ name: string; hex: string }>; muted?: boolean; cols?: number }) {
  const gridClass = cols === 5 ? "grid-cols-3 sm:grid-cols-5" : "grid-cols-3 sm:grid-cols-4 md:grid-cols-5";
  return (
    <div className={`grid gap-3 ${gridClass}`}>
      {swatches.map((c, i) => <SwatchCard key={i} name={c.name} hex={c.hex} muted={muted} />)}
    </div>
  );
}

function SwatchCard({ name, hex, muted }: { name: string; hex: string; muted?: boolean }) {
  return (
    <div className={`rounded-2xl overflow-hidden border transition-all duration-200 hover:-translate-y-1 hover:shadow-md ${
      muted ? "border-border/60 opacity-80 hover:opacity-100" : "border-border shadow-sm"
    }`}>
      <div className="aspect-[4/3] w-full" style={{ backgroundColor: hex }} />
      <div className="bg-card px-3 py-2.5">
        <p className="text-xs font-semibold text-card-foreground leading-tight">{name}</p>
        <p className="text-[10px] font-mono text-muted-foreground mt-0.5">{hex}</p>
      </div>
    </div>
  );
}

// Compact signal bar used inside the harmony analysis card
function SignalBar({ label, value, tip }: { label: string; value: number; tip: string }) {
  const color = value >= 68 ? "bg-green-400" : value >= 45 ? "bg-amber-400" : "bg-red-400";
  return (
    <div title={tip}>
      <div className="flex justify-between items-center mb-1">
        <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{label}</span>
        <span className="text-[10px] font-bold text-foreground">{value}</span>
      </div>
      <div className="h-1.5 bg-black/8 rounded-full overflow-hidden">
        <div className={`h-full rounded-full transition-all duration-500 ${color}`} style={{ width: `${value}%` }} />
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
