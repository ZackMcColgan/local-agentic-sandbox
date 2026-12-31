# ==========================================
# Stage 1: Install dependencies
# ==========================================
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS deps
RUN apk add --no-cache libc6-compat
WORKDIR /build

# Copy entire monorepo structure
COPY package*.json ./
COPY web-ui/package*.json ./web-ui/
COPY mcp-server/package*.json ./mcp-server/
COPY browser-mcp/package*.json ./browser-mcp/
COPY host-bridge/package*.json ./host-bridge/

# Install from root (honors workspace config).
# --ignore-scripts: the root prepare script installs git hooks, which are
# meaningless inside an image (nothing commits here); without this flag the
# build fails on "husky: not found" (exit 127).
RUN npm ci --workspaces --ignore-scripts

# ==========================================
# Stage 2: Build Next.js application
# ==========================================
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS builder
WORKDIR /build

COPY --from=deps /build/node_modules ./node_modules
COPY --from=deps /build/node_modules ./web-ui/node_modules
COPY package*.json ./
COPY web-ui ./web-ui
COPY host-bridge ./host-bridge

WORKDIR /build/web-ui

# Set production environment variable for build
ENV NEXT_TELEMETRY_DISABLED=1 \
    NODE_ENV=production

RUN npm run build

# Build standalone Pi worker child-process bundle for isolated worker execution.
RUN node /build/host-bridge/scripts/build-pi-worker.js && \
    test -f /build/host-bridge/dist/piWorker.cjs

# Generate the incremental TypeScript build cache once so the runtime gate
# (/opt/gate-toolchain/tsconfig.tsbuildinfo) is warm on fresh checkouts.
# tsc exits 0 even when errors are reported; --noEmit suppresses emission,
# so we only care that it runs to completion and produces the tsbuildinfo.
RUN npx tsc --noEmit; test -f /build/web-ui/tsconfig.tsbuildinfo

# ==========================================
# Stage 2b: Pruned Tier 1 Gate Toolchain
# ==========================================
# Produces /opt/gate-toolchain/node_modules containing only what the in-pod
# finish gate (tsx --test, tsc --noEmit, prettier) and web-ui/lib/** +
# web-ui/tests/** imports require, dropping Playwright, Vitest/coverage,
# Tailwind/PostCSS/Autoprefixer, @next/swc-*, ESLint, and build-only bundles.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS gate-toolchain
RUN --mount=type=bind,from=deps,source=/build/node_modules,target=/src-nm \
    node -e ' \
      const fs = require("fs"); \
      const path = require("path"); \
      const SRC = "/src-nm"; \
      const DST = "/opt/gate-toolchain/node_modules"; \
      const KEEP_SEEDS = [ \
        "tsx", "typescript", "prettier", \
        "@types/dompurify", "@types/node", "@types/react", "@types/react-dom", \
        "@langchain/core", "@langchain/langgraph", "@modelcontextprotocol/sdk", \
        "@opentelemetry/api", "clsx", "dompurify", "happy-dom", "lucide-react", \
        "next", "react", "react-dom", "react-markdown", "remark-gfm", \
        "tailwind-merge", "zod" \
      ]; \
      const DROP_EXACT = new Set([ \
        "@playwright/test", "playwright", "playwright-core", \
        "@vitest/coverage-v8", "vitest", "tailwindcss", "postcss", "autoprefixer", \
        "eslint", "eslint-config-next", "eslint-config-prettier", "typescript-eslint", \
        "husky", "lint-staged", "sharp", "pdf-parse", "pdfjs-dist", \
        "mammoth", "caniuse-lite", "@types/pdf-parse" \
      ]); \
      const isDropped = (n) => DROP_EXACT.has(n) || n.startsWith("@next/swc-") || n.startsWith("@napi-rs/") || n.startsWith("@img/") || n.startsWith("@emnapi/"); \
      const TS_LOCALES = new Set(["cs","de","es","fr","it","ja","ko","pl","pt-br","ru","tr","zh-cn","zh-tw"]); \
      const TS_SKIP = new Set(["typescript.js","tsserver.js","tsserverlibrary.js","tsserverlibrary.d.ts","typingsInstaller.js","watchGuard.js"]); \
      const NEXT_COMPILED_KEEP = new Set([ \
        "@edge-runtime", "ua-parser-js", "cookie", "path-to-regexp", "bytes", \
        "content-type", "set-cookie-parser", "accepts", "negotiator", "busboy", \
        "string-hash", "picocolors", "superstruct", "react", "scheduler", \
        "lru-cache", "semver", "chalk", "debug", "ms", "p-limit", "p-queue", \
        "fresh", "etag", "send", "range-parser", "statuses", "mime-types", "mime-db" \
      ]); \
      const NEXT_DIST_SKIP = new Set(["esm","export","experimental","next-devtools","telemetry","trace"]); \
      const NEXT_SERVER_SKIP = new Set(["capsize-font-metrics.json","dev","route-modules","typescript","use-cache"]); \
      const LUCIDE_SKIP = new Set([ \
        "dist/umd", "dist/esm", "dist/dynamic.d.ts", "dist/DynamicIcon.d.ts", \
        "dist/dynamicIconImports.d.ts", "dist/lucide-react.suffixed.d.ts", "dist/lucide-react.prefixed.d.ts" \
      ]); \
      const PRETTIER_SKIP = new Set(["flow.mjs","angular.mjs","glimmer.mjs","graphql.mjs","meriyah.mjs"]); \
      const DOC_RE = /^(README|CHANGELOG|HISTORY|CONTRIBUTING|SECURITY)\.(md|txt)$/i; \
      const shouldSkip = (pkg, rel) => { \
        if (rel.endsWith(".map") || DOC_RE.test(path.basename(rel))) return true; \
        if (pkg === "js-tiktoken" && (rel === "dist/index.js" || rel === "dist/index.cjs" || rel === "dist/ranks" || rel.startsWith("dist/ranks/"))) return true; \
        if (pkg === "typescript" && rel.startsWith("lib/")) { \
          const rest = rel.slice(4); \
          if (TS_LOCALES.has(rest.split("/")[0]) || TS_SKIP.has(rest)) return true; \
        } \
        if ((pkg === "happy-dom" || pkg === "zod") && (rel === "src" || rel.startsWith("src/"))) return true; \
        if (pkg === "lucide-react" && LUCIDE_SKIP.has(rel)) return true; \
        if (pkg === "prettier" && rel.startsWith("plugins/")) { \
          const rest = rel.slice(8); \
          if (rest.endsWith(".js") || PRETTIER_SKIP.has(rest)) return true; \
        } \
        if (pkg === "react-dom" && rel.startsWith("cjs/") && /(profiling|\.bun\.|\.edge\.|\.browser\.)/.test(rel)) return true; \
        if (pkg === "next" && rel.startsWith("dist/")) { \
          const parts = rel.split("/"); \
          if (NEXT_DIST_SKIP.has(parts[1])) return true; \
          if (parts[1] === "build" && parts[2] && parts[2] !== "output") return true; \
          if (parts[1] === "server" && NEXT_SERVER_SKIP.has(parts[2])) return true; \
          if (parts[1] === "compiled" && parts[2] && !NEXT_COMPILED_KEEP.has(parts[2])) return true; \
        } \
        return false; \
      }; \
      const kept = new Set(); \
      const queue = [...KEEP_SEEDS]; \
      while (queue.length) { \
        const pkg = queue.shift(); \
        if (kept.has(pkg) || isDropped(pkg)) continue; \
        const mp = path.join(SRC, pkg, "package.json"); \
        if (!fs.existsSync(mp)) continue; \
        kept.add(pkg); \
        const meta = JSON.parse(fs.readFileSync(mp, "utf8")); \
        for (const dep of Object.keys({ ...(meta.dependencies || {}), ...(meta.optionalDependencies || {}) })) { \
          if (!kept.has(dep) && !isDropped(dep)) queue.push(dep); \
        } \
      } \
      const copyDir = (pkg, sDir, dDir, pfx = "") => { \
        fs.mkdirSync(dDir, { recursive: true }); \
        for (const e of fs.readdirSync(sDir, { withFileTypes: true })) { \
          const rel = pfx ? `${pfx}/${e.name}` : e.name; \
          if (shouldSkip(pkg, rel)) continue; \
          const s = path.join(sDir, e.name), d = path.join(dDir, e.name); \
          if (e.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(s), d); \
          else if (e.isDirectory()) copyDir(pkg, s, d, rel); \
          else fs.copyFileSync(s, d); \
        } \
      }; \
      fs.mkdirSync(DST, { recursive: true }); \
      for (const pkg of kept) copyDir(pkg, path.join(SRC, pkg), path.join(DST, pkg)); \
      fs.symlinkSync("/app/web-ui/node_modules/typescript/lib/typescript.js", path.join(DST, "typescript", "lib", "typescript.js")); \
      const lucidePkg = path.join(DST, "lucide-react", "package.json"); \
      if (fs.existsSync(lucidePkg)) { \
        const lp = JSON.parse(fs.readFileSync(lucidePkg, "utf8")); \
        lp.main = "dist/cjs/lucide-react.js"; \
        lp.exports = { ".": { types: "./dist/lucide-react.d.ts", import: "./dist/cjs/lucide-react.js", require: "./dist/cjs/lucide-react.js", node: "./dist/cjs/lucide-react.js", default: "./dist/cjs/lucide-react.js" }, "./package.json": "./package.json" }; \
        fs.writeFileSync(lucidePkg, JSON.stringify(lp, null, 2)); \
        fs.writeFileSync(path.join(DST, "lucide-react", "dist", "cjs", "package.json"), JSON.stringify({ type: "commonjs" })); \
      } \
      const binDir = path.join(DST, ".bin"); \
      fs.mkdirSync(binDir, { recursive: true }); \
      for (const [b, t] of [["tsx","../tsx/dist/cli.mjs"],["tsc","../typescript/bin/tsc"],["prettier","../prettier/bin/prettier.cjs"],["esbuild","../esbuild/bin/esbuild"]]) { \
        if (fs.existsSync(path.resolve(binDir, t))) fs.symlinkSync(t, path.join(binDir, b)); \
      } \
      const stubDir = path.join(DST, "@types", "gate-pruned-stubs"); \
      fs.mkdirSync(stubDir, { recursive: true }); \
      fs.writeFileSync(path.join(stubDir, "package.json"), JSON.stringify({ name: "@types/gate-pruned-stubs", version: "0.0.0", types: "index.d.ts" })); \
      fs.writeFileSync(path.join(stubDir, "index.d.ts"), [ \
        "declare module \"@playwright/test\" {", \
        "  export interface Route { fulfill(r?: Record<string, any>): Promise<void>; continue(o?: Record<string, any>): Promise<void>; abort(e?: string): Promise<void>; request(): any; fetch(o?: any): Promise<any>; [k: string]: any; }", \
        "  export interface Locator { [k: string]: any; }", \
        "  export interface Page { route(u: any, h: (route: Route, req: any) => any, o?: any): Promise<void>; unroute(u: any, h?: (route: Route, req: any) => any): Promise<void>; evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>; evaluate<R>(fn: () => R | Promise<R>): Promise<R>; on(e: string, l: (...a: any[]) => any): this; [k: string]: any; }", \
        "  export interface APIRequestContext { [k: string]: any; }", \
        "  export interface BrowserContext { route(u: any, h: (route: Route, req: any) => any, o?: any): Promise<void>; [k: string]: any; }", \
        "  export interface TestInfo { [k: string]: any; }", \
        "  export interface TestFixtures { page: Page; context: BrowserContext; request: APIRequestContext; browser: any; browserName: string; baseURL?: string; isMobile: boolean; [k: string]: any; }", \
        "  export type TestBody = (f: TestFixtures, i: TestInfo) => any;", \
        "  export interface TestType { (t: string, b: TestBody): void; (t: string, d: Record<string, any>, b: TestBody): void; describe: ((t: string, c: () => void) => void) & { serial: (t: string, c: () => void) => void; parallel: (t: string, c: () => void) => void; configure: (o: Record<string, any>) => void; skip: (t: string, c: () => void) => void; only: (t: string, c: () => void) => void; }; beforeEach(b: TestBody): void; afterEach(b: TestBody): void; beforeAll(b: TestBody): void; afterAll(b: TestBody): void; skip: (...a: any[]) => void; only: (t: string, b: TestBody) => void; fixme: (...a: any[]) => void; slow: (...a: any[]) => void; setTimeout(n: number): void; use(o: Record<string, any>): void; step<T>(t: string, b: () => Promise<T> | T): Promise<T>; [k: string]: any; }", \
        "  export const test: TestType; export const expect: any; export function defineConfig(c: any): any;", \
        "}", \
        "declare module \"tailwindcss\" { export type Config = Record<string, any>; }", \
        "declare module \"vitest/config\" { export function defineConfig(c: any): any; }", \
        "declare module \"pdf-parse\" { export interface PdfResult { text: string; numpages: number; [k: string]: any; } export class PDFParse { constructor(o: { data: Buffer }); load(): Promise<void>; getText(): Promise<string>; } export default function pdfParse(b: Buffer, o?: any): Promise<PdfResult>; }", \
        "declare module \"mammoth\" { export function extractRawText(o: { buffer: Buffer }): Promise<{ value: string; messages: any[] }>; }", \
        "" \
      ].join("\n")); \
      console.log(`Pruned gate toolchain: ${kept.size} packages`); \
    '

# ==========================================
# Stage 3: Production Runner (Lean Standalone)
# ==========================================
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS runner
RUN apk update && \
    apk upgrade --no-cache && \
    apk add --no-cache git && \
    git config --system --add safe.directory '*' && \
    rm -rf /var/cache/apk/*
WORKDIR /app

ARG DEPLOYED_COMMIT_SHA=""
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME="0.0.0.0" \
    NEXT_TELEMETRY_DISABLED=1 \
    WORKSPACE_DIR=/workspace \
    DEPLOYED_COMMIT_SHA=${DEPLOYED_COMMIT_SHA} \
    PI_WORKER_ENTRY="/app/host-bridge/dist/piWorker.cjs" \
    PATH="/opt/gate-toolchain/node_modules/.bin:${PATH}"

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# Copy pruned Tier 1 gate toolchain (read-only for uid 1001 nextjs)
COPY --from=gate-toolchain /opt/gate-toolchain/node_modules /opt/gate-toolchain/node_modules

# Seed the incremental TypeScript build cache produced by the builder stage's
# `tsc` run, so the in-pod gate starts warm on fresh checkouts.
COPY --from=builder /build/web-ui/tsconfig.tsbuildinfo /opt/gate-toolchain/tsconfig.tsbuildinfo

# Copy standalone build output
COPY --from=builder /build/web-ui/public ./public
COPY --from=builder /build/web-ui/public ./web-ui/public
COPY --from=builder --chown=nextjs:nodejs /build/web-ui/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /build/web-ui/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /build/web-ui/.next/static ./web-ui/.next/static
COPY --from=builder --chown=nextjs:nodejs /build/host-bridge/dist/piWorker.cjs ./host-bridge/dist/piWorker.cjs
RUN test -r /opt/gate-toolchain/node_modules/typescript/lib/typescript.js && \
    test -r /app/host-bridge/dist/piWorker.cjs && \
    node -e 'const { spawn } = require("child_process"); const c = spawn(process.execPath, ["/app/host-bridge/dist/piWorker.cjs"], { stdio: ["pipe", "pipe", "inherit"] }); let out = ""; c.stdout.on("data", (d) => { out += d; if (out.includes("\"pong\"")) c.stdin.write("{\"kind\":\"shutdown\"}\n"); }); c.stdin.write("{\"kind\":\"ping\"}\n"); c.on("exit", (code) => { if (code !== 0 || !out.includes("\"ready\"") || !out.includes("\"pong\"")) { console.error("piWorker smoke failed", { code, out }); process.exit(1); } console.log("piWorker smoke ok"); });'

USER nextjs

EXPOSE 3000

CMD ["node", "web-ui/server.js"]
