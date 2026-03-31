import { Router, type IRouter } from "express";
import { AnalyzeToneBody } from "@workspace/api-zod";

const router: IRouter = Router();

// Convert RGB (0-255) to HSV (h: 0-360, s: 0-100, v: 0-100)
function rgbToHsv(r: number, g: number, b: number) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;

  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;

  let h = 0;
  const s = max === 0 ? 0 : delta / max;
  const v = max;

  if (delta !== 0) {
    if (max === rn) {
      h = ((gn - bn) / delta) % 6;
    } else if (max === gn) {
      h = (bn - rn) / delta + 2;
    } else {
      h = (rn - gn) / delta + 4;
    }
    h = Math.round(h * 60);
    if (h < 0) h += 360;
  }

  return {
    h: Math.round(h),
    s: Math.round(s * 100),
    v: Math.round(v * 100),
  };
}

// Classify undertone based on HSV and RGB ratios
function classifyUndertone(r: number, g: number, b: number): "warm" | "cool" | "neutral" {
  const { h, s } = rgbToHsv(r, g, b);

  // Low saturation = neutral (grayish skin tones)
  if (s < 12) return "neutral";

  // Hue-based classification for skin tones
  // Warm: hues in red-orange-yellow range (0-50 degrees)
  // Cool: hues in blue-violet-pink range (200-360 degrees) or very high red with blue
  // Neutral: in-between

  // Also use RGB ratios: warm skin has more red+yellow (high R, moderate G, low B)
  const rg = r - g;
  const rb = r - b;

  if (h >= 0 && h <= 50) {
    // Orange-yellow range = warm
    return rg > 20 && rb > 30 ? "warm" : "neutral";
  } else if (h > 300 || h < 10) {
    // Red-pink range — check if warm (red dominant) or cool (pink/blue tint)
    if (b > g && b > r * 0.7) return "cool";
    if (r > g && r > b && rg > 15) return "warm";
    return "neutral";
  } else if (h > 50 && h <= 90) {
    // Yellow-green: can be warm or neutral
    return rg > 30 ? "warm" : "neutral";
  } else if (h > 200 && h <= 300) {
    // Blue-violet range = cool
    return "cool";
  } else {
    // In-between (green, cyan, etc.) — use RGB ratios
    if (b > r * 0.85 && b > g * 0.9) return "cool";
    if (r > b * 1.15 && rg > 10) return "warm";
    return "neutral";
  }
}

// Color recommendations by undertone
function getRecommendations(undertone: "warm" | "cool" | "neutral") {
  const recommendations = {
    warm: {
      description:
        "Your skin has warm undertones with golden, peachy, or yellow hues. You look radiant in earth tones, warm neutrals, and rich jewel tones with yellow bases.",
      bestClothingColors: [
        { name: "Terracotta", hex: "#C2714F" },
        { name: "Warm Camel", hex: "#C19A6B" },
        { name: "Olive Green", hex: "#6B7C3E" },
        { name: "Golden Yellow", hex: "#E5B80B" },
        { name: "Burnt Orange", hex: "#CC5500" },
        { name: "Rich Brown", hex: "#6B3A2A" },
        { name: "Warm Coral", hex: "#FF6F61" },
        { name: "Deep Burgundy", hex: "#800020" },
      ],
      avoidColors: [
        { name: "Icy Blue", hex: "#A5C8E1" },
        { name: "Silver Gray", hex: "#C0C0C0" },
        { name: "Cool Lavender", hex: "#B57EDC" },
        { name: "Stark White", hex: "#FFFFFF" },
        { name: "Cool Pink", hex: "#F4A7B9" },
      ],
      hairColorSuggestions: [
        { name: "Golden Blonde", hex: "#E8C476" },
        { name: "Warm Auburn", hex: "#922724" },
        { name: "Honey Brown", hex: "#B5651D" },
        { name: "Warm Chestnut", hex: "#6B2D0B" },
        { name: "Copper Red", hex: "#B87333" },
      ],
      makeupSuggestions: {
        foundation:
          "Choose foundations with yellow or golden undertones — look for 'warm', 'golden', or 'honey' in the shade name.",
        blush: "Peach, coral, and warm terracotta blushes complement your warm undertone beautifully.",
        lipColor:
          "Warm nudes, peachy corals, brick reds, and brown-based mauves are your most flattering shades.",
        eyeshadow:
          "Earth tones like bronze, warm brown, gold, olive, and copper will make your eyes pop.",
      },
    },
    cool: {
      description:
        "Your skin has cool undertones with pink, rosy, or bluish hues. You shine in jewel tones, cool neutrals, and colors with blue or purple bases.",
      bestClothingColors: [
        { name: "Royal Blue", hex: "#4169E1" },
        { name: "Emerald Green", hex: "#50C878" },
        { name: "Soft Lavender", hex: "#9B77C5" },
        { name: "Icy Pink", hex: "#FFB7C5" },
        { name: "Charcoal Gray", hex: "#36454F" },
        { name: "Deep Navy", hex: "#1B2A4A" },
        { name: "Plum", hex: "#8E4585" },
        { name: "Cool White", hex: "#F0F4F8" },
      ],
      avoidColors: [
        { name: "Warm Orange", hex: "#FF7043" },
        { name: "Mustard Yellow", hex: "#FFDB58" },
        { name: "Earthy Brown", hex: "#8B5E3C" },
        { name: "Warm Camel", hex: "#C19A6B" },
        { name: "Rust Red", hex: "#B7410E" },
      ],
      hairColorSuggestions: [
        { name: "Ash Blonde", hex: "#D4C5A9" },
        { name: "Cool Brown", hex: "#5C4033" },
        { name: "Platinum", hex: "#E5E4E2" },
        { name: "Blue-Black", hex: "#1C1C2E" },
        { name: "Violet-Brown", hex: "#4A2040" },
      ],
      makeupSuggestions: {
        foundation:
          "Look for foundations with pink, rose, or neutral cool undertones — shades labeled 'cool', 'rose', or 'porcelain'.",
        blush:
          "Rosy pinks, berry tones, and cool mauves bring life to cool-toned complexions.",
        lipColor:
          "Berry, plum, true red, dusty rose, and cool-toned nudes are universally flattering on you.",
        eyeshadow:
          "Smoky grays, cool purples, navy, silvery taupe, and rose-browns enhance cool undertones.",
      },
    },
    neutral: {
      description:
        "Your skin has neutral undertones, balancing warm and cool hues. You have the flexibility to wear a wide range of colors, though true neutrals and muted tones look especially harmonious.",
      bestClothingColors: [
        { name: "Soft White", hex: "#F5F0EB" },
        { name: "Warm Taupe", hex: "#B5A59A" },
        { name: "Dusty Rose", hex: "#DCAE96" },
        { name: "Sage Green", hex: "#8B9E77" },
        { name: "Slate Blue", hex: "#6A8CAF" },
        { name: "Warm Gray", hex: "#8C8680" },
        { name: "Mauve", hex: "#B784A7" },
        { name: "Teal", hex: "#008080" },
      ],
      avoidColors: [
        { name: "Neon Yellow", hex: "#FFFF00" },
        { name: "Lime Green", hex: "#32CD32" },
        { name: "Electric Orange", hex: "#FF5722" },
      ],
      hairColorSuggestions: [
        { name: "Warm Medium Brown", hex: "#7B4F2E" },
        { name: "Dirty Blonde", hex: "#C8A951" },
        { name: "Soft Black", hex: "#2B2B2B" },
        { name: "Caramel Highlights", hex: "#C68642" },
        { name: "Mushroom Blonde", hex: "#C4B7A6" },
      ],
      makeupSuggestions: {
        foundation:
          "You can wear both warm and cool foundations. Look for 'neutral', 'beige', or 'natural' in shade descriptions — try before you buy.",
        blush:
          "Soft peach-pinks, dusty rose, and natural mauves work well for your balanced undertone.",
        lipColor:
          "Versatile nude-pinks, soft roses, warm berries, and classic reds all flatter neutral undertones.",
        eyeshadow:
          "Neutral palettes with warm-cool mixed tones work best — think taupe, soft brown, rosy mauve, and warm charcoal.",
      },
    },
  };

  return recommendations[undertone];
}

// POST /analyze-tone
router.post("/analyze-tone", (req, res) => {
  const parseResult = AnalyzeToneBody.safeParse(req.body);

  if (!parseResult.success) {
    res.status(400).json({ error: "Invalid input: r, g, b must be numbers between 0 and 255" });
    return;
  }

  const { r, g, b } = parseResult.data;

  // Validate range
  if (r < 0 || r > 255 || g < 0 || g > 255 || b < 0 || b > 255) {
    res.status(400).json({ error: "RGB values must be between 0 and 255" });
    return;
  }

  const hsv = rgbToHsv(r, g, b);
  const undertone = classifyUndertone(r, g, b);
  const recs = getRecommendations(undertone);

  res.json({
    undertone,
    description: recs.description,
    bestClothingColors: recs.bestClothingColors,
    avoidColors: recs.avoidColors,
    hairColorSuggestions: recs.hairColorSuggestions,
    makeupSuggestions: recs.makeupSuggestions,
    dominantRgb: { r: Math.round(r), g: Math.round(g), b: Math.round(b) },
    hsv,
  });
});

export default router;
