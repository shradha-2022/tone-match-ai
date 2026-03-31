import { useState, useRef, useCallback } from "react";
import { useAnalyzeTone } from "@workspace/api-client-react";
import { Upload, Sparkles, AlertCircle, RefreshCw, CheckCircle2, Droplet, Palette } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import type { AnalyzeToneResult } from "@workspace/api-client-react";

declare global {
  interface Window {
    FaceMesh: any;
  }
}

export default function Home() {
  const [imageSrc, setImageSrc] = useState<string | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [statusText, setStatusText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<AnalyzeToneResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const analyzeToneMutation = useAnalyzeTone({
    mutation: {
      onSuccess: (data) => {
        setResults(data);
        setStatus("success");
      },
      onError: (err) => {
        setError(err.error || "Failed to analyze skin tone");
        setStatus("error");
      }
    }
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
        setStatusText("Initializing FaceMesh...");
        
        if (!window.FaceMesh) {
          throw new Error("FaceMesh library not loaded. Check your internet connection.");
        }

        const faceMesh = new window.FaceMesh({
          locateFile: (file: string) => {
            return `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh/${file}`;
          }
        });

        faceMesh.setOptions({
          maxNumFaces: 1,
          refineLandmarks: false,
          minDetectionConfidence: 0.5,
          minTrackingConfidence: 0.5
        });

        faceMesh.onResults((results: any) => {
          if (!results.multiFaceLandmarks || results.multiFaceLandmarks.length === 0) {
            setError("No face detected. Please try a clearer photo.");
            setStatus("error");
            return;
          }

          const landmarks = results.multiFaceLandmarks[0];
          
          const canvas = document.createElement('canvas');
          canvas.width = img.width;
          canvas.height = img.height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            setError("Could not get canvas context");
            setStatus("error");
            return;
          }
          
          ctx.drawImage(img, 0, 0, img.width, img.height);
          const imageData = ctx.getImageData(0, 0, img.width, img.height);
          const data = imageData.data;

          // Points roughly on cheeks and forehead
          const points = [50, 330, 205, 425, 10, 151];
          let r = 0, g = 0, b = 0;
          let count = 0;

          points.forEach(pt => {
            const lm = landmarks[pt];
            if (!lm) return;
            const cx = Math.floor(lm.x * img.width);
            const cy = Math.floor(lm.y * img.height);
            
            // Sample a 10x10 area around the point
            for(let dy = -5; dy < 5; dy++) {
              for(let dx = -5; dx < 5; dx++) {
                const px = cx + dx;
                const py = cy + dy;
                if (px >= 0 && px < img.width && py >= 0 && py < img.height) {
                  const i = (py * img.width + px) * 4;
                  r += data[i];
                  g += data[i+1];
                  b += data[i+2];
                  count++;
                }
              }
            }
          });

          if (count === 0) {
            setError("Could not sample skin pixels. Please try again.");
            setStatus("error");
            return;
          }

          const avgR = Math.round(r / count);
          const avgG = Math.round(g / count);
          const avgB = Math.round(b / count);

          setStatusText("Analyzing colors...");
          analyzeToneMutation.mutate({
            data: { r: avgR, g: avgG, b: avgB }
          });
        });

        setStatusText("Detecting face...");
        await faceMesh.send({ image: img });

      } catch (err: any) {
        setError(err.message || "An error occurred during analysis.");
        setStatus("error");
      }
    };
    img.src = imgUrl;
  }, [analyzeToneMutation]);

  const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      if (event.target?.result) {
        processImage(event.target.result as string);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError("Please upload an image file.");
      setStatus("error");
      return;
    }
    const reader = new FileReader();
    reader.onload = (event) => {
      if (event.target?.result) {
        processImage(event.target.result as string);
      }
    };
    reader.readAsDataURL(file);
  };

  const reset = () => {
    setImageSrc(null);
    setResults(null);
    setError(null);
    setStatus("idle");
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  return (
    <div className="min-h-screen bg-background text-foreground pb-24">
      {/* Hero Header */}
      <header className="pt-16 pb-12 px-6 text-center max-w-2xl mx-auto">
        <h1 className="text-4xl md:text-5xl font-serif text-foreground mb-4">
          Discover Your True Colors
        </h1>
        <p className="text-lg text-muted-foreground font-sans">
          Upload a selfie in natural light. We'll analyze your skin's undertone and curate the perfect palette for your wardrobe and makeup.
        </p>
      </header>

      <main className="max-w-4xl mx-auto px-6">
        
        {error && (
          <Alert variant="destructive" className="mb-8 animate-in fade-in slide-in-from-top-4">
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>Analysis Failed</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {/* Upload & Image Area */}
        <div className="mb-12">
          {!imageSrc ? (
            <div 
              className="border-2 border-dashed border-primary/20 bg-card rounded-2xl p-12 text-center transition-all hover:bg-secondary/30 hover:border-primary/40 cursor-pointer flex flex-col items-center justify-center min-h-[300px]"
              onDragOver={handleDragOver}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
            >
              <div className="w-16 h-16 bg-primary/10 rounded-full flex items-center justify-center mb-4">
                <Upload className="w-8 h-8 text-primary" />
              </div>
              <h3 className="text-xl font-medium mb-2">Upload a selfie</h3>
              <p className="text-muted-foreground text-sm max-w-sm">
                Drag and drop your photo here, or click to browse. For best results, use a photo with natural, even lighting without heavy makeup.
              </p>
              <input 
                type="file" 
                ref={fileInputRef} 
                className="hidden" 
                accept="image/jpeg,image/png,image/webp" 
                onChange={onFileChange}
              />
            </div>
          ) : (
            <div className="flex flex-col md:flex-row gap-8 items-start">
              <div className="w-full md:w-1/3 relative rounded-2xl overflow-hidden shadow-xl shrink-0">
                <img src={imageSrc} alt="Your selfie" className="w-full h-auto object-cover block" />
                
                {status === "loading" && (
                  <div className="absolute inset-0 bg-background/80 backdrop-blur-sm flex flex-col items-center justify-center p-6 text-center z-10 animate-in fade-in">
                    <Sparkles className="w-8 h-8 text-primary animate-pulse mb-4" />
                    <h3 className="text-lg font-medium text-foreground mb-1">Analyzing...</h3>
                    <p className="text-sm text-muted-foreground">{statusText}</p>
                  </div>
                )}
              </div>
              
              <div className="w-full md:w-2/3 flex flex-col items-start justify-center h-full">
                {status === "success" && results ? (
                  <div className="animate-in fade-in slide-in-from-right-8 w-full">
                    <div className="flex items-center gap-3 mb-2">
                      <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center">
                        <CheckCircle2 className="w-6 h-6 text-primary" />
                      </div>
                      <h2 className="text-3xl font-serif">Analysis Complete</h2>
                    </div>
                    <p className="text-muted-foreground mb-6">
                      We've identified your unique skin profile.
                    </p>
                    
                    <div className="flex flex-wrap gap-4 mb-8">
                      <div className="bg-card border border-border px-5 py-3 rounded-xl flex items-center gap-3 shadow-sm">
                        <div className="w-6 h-6 rounded-full shrink-0" style={{ backgroundColor: `rgb(${results.dominantRgb.r}, ${results.dominantRgb.g}, ${results.dominantRgb.b})` }} />
                        <div>
                          <p className="text-xs text-muted-foreground uppercase tracking-wider font-semibold">Skin Tone</p>
                          <p className="font-medium">RGB({results.dominantRgb.r}, {results.dominantRgb.g}, {results.dominantRgb.b})</p>
                        </div>
                      </div>
                      
                      <div className="bg-card border border-border px-5 py-3 rounded-xl flex items-center gap-3 shadow-sm">
                        <div className="w-6 h-6 rounded-full bg-accent/50 flex items-center justify-center shrink-0">
                          <Droplet className="w-3.5 h-3.5 text-accent-foreground" />
                        </div>
                        <div>
                          <p className="text-xs text-muted-foreground uppercase tracking-wider font-semibold">Undertone</p>
                          <p className="font-medium capitalize">{results.undertone}</p>
                        </div>
                      </div>
                    </div>

                    <Button onClick={reset} variant="outline" className="rounded-full shadow-sm hover:bg-secondary">
                      <RefreshCw className="w-4 h-4 mr-2" />
                      Try another photo
                    </Button>
                  </div>
                ) : (
                  status !== "loading" && (
                    <Button onClick={reset} variant="ghost" className="mt-4">
                      Start over
                    </Button>
                  )
                )}
              </div>
            </div>
          )}
        </div>

        {/* Results Area */}
        {status === "success" && results && (
          <div className="space-y-12 animate-in fade-in slide-in-from-bottom-8 duration-700 delay-150 fill-mode-both">
            
            {/* Summary */}
            <div className="bg-secondary/40 rounded-3xl p-8 md:p-10 border border-secondary/60">
              <h3 className="text-2xl font-serif mb-4 flex items-center gap-2">
                <Palette className="w-6 h-6 text-primary" />
                Your Color Profile
              </h3>
              <p className="text-lg leading-relaxed text-foreground/90">
                {results.description}
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
              {/* Best Clothing Colors */}
              <div className="space-y-4">
                <h4 className="text-xl font-medium font-serif border-b border-border pb-2">Best Clothing Colors</h4>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
                  {results.bestClothingColors.map((color, i) => (
                    <ColorSwatchCard key={`best-${i}`} name={color.name} hex={color.hex} />
                  ))}
                </div>
              </div>

              {/* Colors to Avoid */}
              <div className="space-y-4">
                <h4 className="text-xl font-medium font-serif border-b border-border pb-2 text-muted-foreground">Colors to Avoid</h4>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 opacity-80 hover:opacity-100 transition-opacity">
                  {results.avoidColors.map((color, i) => (
                    <ColorSwatchCard key={`avoid-${i}`} name={color.name} hex={color.hex} />
                  ))}
                </div>
              </div>
            </div>

            {/* Hair Color Suggestions */}
            <div className="space-y-4">
              <h4 className="text-xl font-medium font-serif border-b border-border pb-2">Hair Color Suggestions</h4>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                {results.hairColorSuggestions.map((color, i) => (
                  <ColorSwatchCard key={`hair-${i}`} name={color.name} hex={color.hex} />
                ))}
              </div>
            </div>

            {/* Makeup Suggestions */}
            <div className="space-y-4">
              <h4 className="text-xl font-medium font-serif border-b border-border pb-2">Makeup Harmony</h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <MakeupCard label="Foundation" desc={results.makeupSuggestions.foundation} />
                <MakeupCard label="Blush" desc={results.makeupSuggestions.blush} />
                <MakeupCard label="Lip Color" desc={results.makeupSuggestions.lipColor} />
                <MakeupCard label="Eyeshadow" desc={results.makeupSuggestions.eyeshadow} />
              </div>
            </div>

          </div>
        )}
      </main>
    </div>
  );
}

function ColorSwatchCard({ name, hex }: { name: string, hex: string }) {
  return (
    <div className="bg-card rounded-xl p-3 shadow-sm border border-card-border flex flex-col gap-3 group transition-transform hover:-translate-y-1 hover:shadow-md">
      <div 
        className="w-full aspect-square rounded-lg shadow-inner" 
        style={{ backgroundColor: hex }}
      />
      <div>
        <p className="font-medium text-sm text-card-foreground leading-tight">{name}</p>
        <p className="text-xs text-muted-foreground font-mono mt-0.5">{hex}</p>
      </div>
    </div>
  );
}

function MakeupCard({ label, desc }: { label: string, desc: string }) {
  return (
    <div className="bg-card rounded-xl p-5 shadow-sm border border-card-border">
      <p className="text-xs text-primary uppercase tracking-widest font-semibold mb-2">{label}</p>
      <p className="text-sm font-medium text-card-foreground leading-relaxed">{desc}</p>
    </div>
  );
}
