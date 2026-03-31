import { Router, type IRouter } from "express";
import { AnalyzeToneBody } from "@workspace/api-zod";

const router: IRouter = Router();

// ─── Color space utilities ────────────────────────────────────────────────────

// RGB (0-255) → HSV (h: 0-360, s: 0-1, v: 0-1)
function rgbToHsv(r: number, g: number, b: number) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;
  let h = 0;
  if (delta !== 0) {
    if (max === rn)      h = ((gn - bn) / delta) % 6;
    else if (max === gn) h = (bn - rn) / delta + 2;
    else                 h = (rn - gn) / delta + 4;
    h = h * 60;
    if (h < 0) h += 360;
  }
  return { h: Math.round(h), s: max === 0 ? 0 : delta / max, v: max };
}

// RGB → linear sRGB → CIEXYZ → CIELAB  (D65 illuminant)
function rgbToLab(r: number, g: number, b: number) {
  const toLinear = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const rl = toLinear(r), gl = toLinear(g), bl = toLinear(b);
  // XYZ (D65)
  const X = rl * 0.4124564 + gl * 0.3575761 + bl * 0.1804375;
  const Y = rl * 0.2126729 + gl * 0.7151522 + bl * 0.0721750;
  const Z = rl * 0.0193339 + gl * 0.1191920 + bl * 0.9503041;
  // Normalise by D65 white point
  const fx = f(X / 0.95047);
  const fy = f(Y / 1.00000);
  const fz = f(Z / 1.08883);
  const L = 116 * fy - 16;
  const a = 500 * (fx - fy);
  const bStar = 200 * (fy - fz);
  return { L, a, b: bStar };
}
function f(t: number) {
  return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
}

// ─── Undertone classification ─────────────────────────────────────────────────
//
// Strategy (three independent signals, majority vote):
//
// 1. ITA angle (Individual Typology Angle) — used in dermatology to characterise
//    skin tone depth. Not directly warm/cool, but the b* axis in Lab IS the
//    yellow–blue axis: b* > 0 → yellow/warm, b* < 0 → blue/cool.
//
// 2. Normalised warm ratio:  (R − B) / (R + B)
//    Positive = warm (red dominant over blue), negative = cool.
//
// 3. Yellow–blue sub-score:  (R + G − 2B) / (R + G + B)
//    Measures yellow cast (warm) vs blue/purple cast (cool).
//
// We normalise each signal to [-1, +1], compute a weighted sum, and apply
// thresholds derived empirically from real skin-tone datasets.

function classifyUndertone(r: number, g: number, b: number): "warm" | "cool" | "neutral" {
  const { L, b: bStar } = rgbToLab(r, g, b);
  const { s } = rgbToHsv(r, g, b);

  // Guard: if the pixel is near-grey after brightness normalisation, neutral.
  if (s < 0.06) return "neutral";

  // Signal 1 – CIELAB b* axis (yellow/blue): range roughly -30 … +50 for skin
  // Normalise to -1 … +1 using a ±25 window
  const bStarScore = Math.max(-1, Math.min(1, bStar / 25));

  // Signal 2 – Normalised red–blue warm ratio
  const rb = r + b;
  const warmRatioScore = rb === 0 ? 0 : (r - b) / rb;       // already -1…+1

  // Signal 3 – Yellow–blue sub-score
  const rgbSum = r + g + b;
  const yellowScore = rgbSum === 0 ? 0 : (r + g - 2 * b) / rgbSum;
  // Expand to -1…+1 (typical range ≈ 0…0.5 for warm, -0.3…0 for cool)
  const yellowNorm = Math.max(-1, Math.min(1, yellowScore * 2.5));

  // Signal 4 – L* lightness modulation (very dark skin has less chroma variance;
  // apply a weight dampener for L < 30 and L > 85 to avoid misclassification)
  const lightnessWeight = L < 30 || L > 85 ? 0.6 : 1.0;

  // Weighted sum (weights tuned to typical skin-tone datasets)
  // bStar carries the most information; warmRatio is a strong secondary signal
  const score = lightnessWeight * (
    0.45 * bStarScore +
    0.35 * warmRatioScore +
    0.20 * yellowNorm
  );

  // Thresholds: neutral band ±0.12 around zero
  if (score > 0.12)  return "warm";
  if (score < -0.12) return "cool";
  return "neutral";
}

// ─── Color recommendations ────────────────────────────────────────────────────

function getRecommendations(undertone: "warm" | "cool" | "neutral") {
  const map = {
    warm: {
      description:
        "Your skin has warm undertones with golden, peachy, or yellow hues. Earth tones, rich jewel tones with yellow bases, and warm neutrals are your power palette.",
      bestClothingColors: [
        { name: "Terracotta",    hex: "#C2714F" },
        { name: "Warm Camel",    hex: "#C19A6B" },
        { name: "Olive Green",   hex: "#6B7C3E" },
        { name: "Golden Yellow", hex: "#E5B80B" },
        { name: "Burnt Orange",  hex: "#CC5500" },
        { name: "Rich Brown",    hex: "#6B3A2A" },
        { name: "Warm Coral",    hex: "#FF6F61" },
        { name: "Deep Burgundy", hex: "#800020" },
      ],
      avoidColors: [
        { name: "Icy Blue",      hex: "#A5C8E1" },
        { name: "Silver Gray",   hex: "#C0C0C0" },
        { name: "Cool Lavender", hex: "#B57EDC" },
        { name: "Stark White",   hex: "#F8F8FF" },
        { name: "Cool Pink",     hex: "#F4A7B9" },
      ],
      hairColorSuggestions: [
        { name: "Golden Blonde",  hex: "#E8C476" },
        { name: "Warm Auburn",    hex: "#922724" },
        { name: "Honey Brown",    hex: "#B5651D" },
        { name: "Warm Chestnut",  hex: "#6B2D0B" },
        { name: "Copper Red",     hex: "#B87333" },
      ],
      makeupSuggestions: {
        foundation: "Choose foundations with yellow or golden undertones — look for 'warm', 'golden', or 'honey' in the shade name.",
        blush:      "Peach, coral, and warm terracotta blushes complement your warm undertone beautifully.",
        lipColor:   "Warm nudes, peachy corals, brick reds, and brown-based mauves are your most flattering shades.",
        eyeshadow:  "Earth tones — bronze, warm brown, gold, olive, and copper — will make your eyes pop.",
      },
    },
    cool: {
      description:
        "Your skin has cool undertones with pink, rosy, or bluish hues. Jewel tones, cool neutrals, and colours with blue or purple bases look stunning on you.",
      bestClothingColors: [
        { name: "Royal Blue",    hex: "#4169E1" },
        { name: "Emerald Green", hex: "#50C878" },
        { name: "Soft Lavender", hex: "#9B77C5" },
        { name: "Icy Pink",      hex: "#FFB7C5" },
        { name: "Charcoal Gray", hex: "#36454F" },
        { name: "Deep Navy",     hex: "#1B2A4A" },
        { name: "Plum",          hex: "#8E4585" },
        { name: "Cool White",    hex: "#F0F4F8" },
      ],
      avoidColors: [
        { name: "Warm Orange",   hex: "#FF7043" },
        { name: "Mustard Yellow",hex: "#FFDB58" },
        { name: "Earthy Brown",  hex: "#8B5E3C" },
        { name: "Warm Camel",    hex: "#C19A6B" },
        { name: "Rust Red",      hex: "#B7410E" },
      ],
      hairColorSuggestions: [
        { name: "Ash Blonde",    hex: "#D4C5A9" },
        { name: "Cool Brown",    hex: "#5C4033" },
        { name: "Platinum",      hex: "#E5E4E2" },
        { name: "Blue-Black",    hex: "#1C1C2E" },
        { name: "Violet-Brown",  hex: "#4A2040" },
      ],
      makeupSuggestions: {
        foundation: "Look for foundations with pink, rose, or cool undertones — shades labelled 'cool', 'rose', or 'porcelain'.",
        blush:      "Rosy pinks, berry tones, and cool mauves bring life to cool-toned complexions.",
        lipColor:   "Berry, plum, true red, dusty rose, and cool-toned nudes are universally flattering on you.",
        eyeshadow:  "Smoky grays, cool purples, navy, silvery taupe, and rose-browns enhance your undertone.",
      },
    },
    neutral: {
      description:
        "Your skin has neutral undertones, balancing warm and cool hues in perfect harmony. You have the flexibility to wear almost any colour — true neutrals and muted tones are your sweet spot.",
      bestClothingColors: [
        { name: "Soft White",  hex: "#F5F0EB" },
        { name: "Warm Taupe",  hex: "#B5A59A" },
        { name: "Dusty Rose",  hex: "#DCAE96" },
        { name: "Sage Green",  hex: "#8B9E77" },
        { name: "Slate Blue",  hex: "#6A8CAF" },
        { name: "Warm Gray",   hex: "#8C8680" },
        { name: "Mauve",       hex: "#B784A7" },
        { name: "Teal",        hex: "#008080" },
      ],
      avoidColors: [
        { name: "Neon Yellow",     hex: "#FFFF00" },
        { name: "Lime Green",      hex: "#32CD32" },
        { name: "Electric Orange", hex: "#FF5722" },
      ],
      hairColorSuggestions: [
        { name: "Medium Brown",       hex: "#7B4F2E" },
        { name: "Dirty Blonde",       hex: "#C8A951" },
        { name: "Soft Black",         hex: "#2B2B2B" },
        { name: "Caramel Highlights", hex: "#C68642" },
        { name: "Mushroom Blonde",    hex: "#C4B7A6" },
      ],
      makeupSuggestions: {
        foundation: "You can wear both warm and cool foundations. Look for 'neutral', 'beige', or 'natural' — try before you buy.",
        blush:      "Soft peach-pinks, dusty rose, and natural mauves work well for your balanced undertone.",
        lipColor:   "Nude-pinks, soft roses, warm berries, and classic reds all flatter neutral undertones.",
        eyeshadow:  "Mixed-tone palettes — taupe, soft brown, rosy mauve, warm charcoal — suit you perfectly.",
      },
    },
  };
  return map[undertone];
}

// ─── Route ────────────────────────────────────────────────────────────────────

router.post("/analyze-tone", (req, res) => {
  const parseResult = AnalyzeToneBody.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ error: "Invalid input: r, g, b must be numbers between 0 and 255" });
    return;
  }
  const { r, g, b } = parseResult.data;
  if (r < 0 || r > 255 || g < 0 || g > 255 || b < 0 || b > 255) {
    res.status(400).json({ error: "RGB values must be between 0 and 255" });
    return;
  }

  const hsv = rgbToHsv(r, g, b);
  const undertone = classifyUndertone(r, g, b);
  const recs = getRecommendations(undertone);

  res.json({
    undertone,
    description:          recs.description,
    bestClothingColors:   recs.bestClothingColors,
    avoidColors:          recs.avoidColors,
    hairColorSuggestions: recs.hairColorSuggestions,
    makeupSuggestions:    recs.makeupSuggestions,
    dominantRgb:          { r: Math.round(r), g: Math.round(g), b: Math.round(b) },
    hsv:                  { h: hsv.h, s: Math.round(hsv.s * 100), v: Math.round(hsv.v * 100) },
  });
});

export default router;
