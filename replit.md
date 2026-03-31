# Workspace

## Overview

pnpm workspace monorepo using TypeScript. Each package manages its own dependencies.

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js version**: 24
- **Package manager**: pnpm
- **TypeScript version**: 5.9
- **API framework**: Express 5
- **Database**: PostgreSQL + Drizzle ORM
- **Validation**: Zod (`zod/v4`), `drizzle-zod`
- **API codegen**: Orval (from OpenAPI spec)
- **Build**: esbuild (CJS bundle)

## Structure

```text
artifacts-monorepo/
├── artifacts/              # Deployable applications
│   ├── api-server/         # Express API server
│   └── tonematch-ai/       # ToneMatch AI React+Vite frontend
├── lib/                    # Shared libraries
│   ├── api-spec/           # OpenAPI spec + Orval codegen config
│   ├── api-client-react/   # Generated React Query hooks
│   ├── api-zod/            # Generated Zod schemas from OpenAPI
│   └── db/                 # Drizzle ORM schema + DB connection
├── scripts/                # Utility scripts (single workspace package)
│   └── src/                # Individual .ts scripts
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── tsconfig.json
└── package.json
```

## ToneMatch AI Application

A skin tone analyzer app that uses MediaPipe FaceMesh (browser-side) to detect facial landmarks, extract skin region pixels, and classify undertone as Warm/Cool/Neutral. The backend provides color recommendations.

### Features
- Upload or drag-drop a selfie image
- MediaPipe FaceMesh loaded from CDN detects face landmarks in the browser
- Skin pixels sampled from cheeks (landmarks 50, 330, 205, 425) and forehead (10, 151) — 10x10 pixel box per point
- Average RGB values sent to `/api/analyze-tone` backend
- Backend converts RGB → HSV, classifies undertone, returns color recommendations
- Results: best clothing colors, colors to avoid, hair color suggestions, makeup tips — all shown with color swatches and HEX codes
- Warm golden-hour design palette (cream/sand/terracotta primary)
- Mobile-responsive layout

### API Endpoints
- `GET /api/healthz` — health check
- `POST /api/analyze-tone` — body: `{r, g, b}` → returns `AnalyzeToneResult` with undertone classification and all color recommendations

## TypeScript & Composite Projects

Every package extends `tsconfig.base.json` which sets `composite: true`. The root `tsconfig.json` lists all packages as project references.

- **Always typecheck from the root** — run `pnpm run typecheck`
- **`emitDeclarationOnly`** — only emit `.d.ts` files during typecheck
- **Project references** — when package A depends on package B, A's `tsconfig.json` must list B in its `references` array

## Root Scripts

- `pnpm run build` — runs `typecheck` first, then recursively runs `build` in all packages
- `pnpm run typecheck` — runs `tsc --build --emitDeclarationOnly` using project references

## Packages

### `artifacts/tonematch-ai` (`@workspace/tonematch-ai`)

React + Vite SPA. Single page with MediaPipe integration for browser-side face detection and skin color extraction.
- Entry: `src/main.tsx`
- App: `src/App.tsx` (wouter routing)
- Main page: `src/pages/home.tsx` (upload + face detection + results)
- Styles: `src/index.css` (warm golden-hour palette, DM Sans + Fraunces fonts)

### `artifacts/api-server` (`@workspace/api-server`)

Express 5 API server.
- Routes: `src/routes/health.ts` (healthz), `src/routes/tone.ts` (analyze-tone)
- `pnpm --filter @workspace/api-server run dev`

### `lib/db` (`@workspace/db`)

Database layer using Drizzle ORM with PostgreSQL.

### `lib/api-spec` (`@workspace/api-spec`)

OpenAPI 3.1 spec and Orval codegen config. Run codegen: `pnpm --filter @workspace/api-spec run codegen`

### `lib/api-zod` (`@workspace/api-zod`)

Generated Zod schemas: `AnalyzeToneBody`, `AnalyzeToneResponse`, `HealthCheckResponse`, etc.

### `lib/api-client-react` (`@workspace/api-client-react`)

Generated React Query hooks: `useAnalyzeTone`, `useHealthCheck`, `getHealthCheckQueryKey`.
