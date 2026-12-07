import { Milestone, ToolchainType, AcceptanceCriterion, TaskComplexity, TaskScope } from "./types";
import {
  createOllamaGenerate,
  isFastGraphTestMode,
  stripCodeFence,
  type GenerateFn,
} from "./llmClient";
import { FlywheelSkillsStore, formatSkillsForPlannerPrompt } from "../flywheel/skillsStore";
import {
  extractGenerateUsage,
  type WorkspaceRepoMap,
  type WorkerUsageCallback,
} from "./workerPool";
import { DEFAULT_PRIMARY_MODEL } from "../../config/models";

export interface PlanSpecInput {
  taskId: string;
  goal: string;
  toolchain?: ToolchainType;
  scope?: TaskScope;
  model?: string;
  generate?: GenerateFn;
  ollamaUrl?: string;
  keepAlive?: string | number;
  repoMap?: WorkspaceRepoMap | string;
  onUsage?: WorkerUsageCallback;
}

export interface PlanSpec {
  taskId: string;
  goal: string;
  toolchain: ToolchainType;
  scope?: TaskScope;
  complexity: TaskComplexity;
  milestones: Milestone[];
  toMarkdown: () => string;
}

/**
 * Classifies the task complexity before milestone decomposition.
 * - SINGLE_ARTIFACT: The request asks for one file (svg, html, json, md, txt, csv, etc.)
 * - SIMPLE_SCRIPT: A single script or small utility (< 100 lines)
 * - PROJECT: Multi-file application, feature, or system
 */
export function classifyTaskComplexity(goal: string): TaskComplexity {
  const normalized = goal.trim().toLowerCase();

  // 1. Single artifact patterns: "create a [filetype]", "generate a [filetype]", "make me a [filetype]"
  const artifactPattern =
    /\b(create|generate|make|build|write)\s+(me\s+)?(a|an)\s+(svg|html|json|csv|md|markdown|txt|png|yaml|yml)\b/i;
  if (artifactPattern.test(normalized)) {
    return "SINGLE_ARTIFACT";
  }

  // 2. Explicit single output file in prompt (e.g. "output/weather.svg", "weather.svg", "index.html", "SPEC.md")
  const singleFilePattern = /\b([a-zA-Z0-9_\-\.\/]+\.(svg|html|json|csv|md|txt|yaml|yml))\b/i;
  const fileMatches = normalized.match(new RegExp(singleFilePattern, "g")) || [];
  // If request mentions a specific artifact file and does NOT ask for full-stack/system/app
  if (
    fileMatches.length === 1 &&
    !normalized.includes("app") &&
    !normalized.includes("application") &&
    !normalized.includes("stack") &&
    !normalized.includes("microservice") &&
    !normalized.includes("system") &&
    !normalized.includes("refactor")
  ) {
    return "SINGLE_ARTIFACT";
  }

  // 3. Simple script patterns: "write a python script", "create a small utility", "make a bash script"
  const scriptPattern =
    /\b(single script|small utility|utility script|python script|node script|bash script|shell script|script to)\b/i;
  if (scriptPattern.test(normalized)) {
    return "SIMPLE_SCRIPT";
  }

  return "PROJECT";
}

const SUPPORTED_ARTIFACT_EXTENSIONS =
  "svg|html|json|csv|md|txt|yaml|yml|ts|tsx|mts|cts|js|jsx|mjs|cjs|py|sh|sql";

const PROSE_TECH_NAMES = new Set([
  "node.js",
  "next.js",
  "vue.js",
  "react.js",
  "nuxt.js",
  "express.js",
  "nest.js",
  "three.js",
  "d3.js",
  "chart.js",
  "electron.js",
  "alpine.js",
  "solid.js",
  "svelte.js",
  "preact.js",
  "angular.js",
  "ember.js",
  "backbone.js",
  "moment.js",
  "day.js",
  "pdf.js",
  "video.js",
  "phaser.js",
  "reveal.js",
  "leaflet.js",
  "p5.js",
  "bun.js",
  "deno.js",
]);

function extractCandidateFilePaths(goal: string): string[] {
  const pattern = new RegExp(
    `(?:^|[\\s"'\`(\\[])(\\.?\\.?\\/?(?:[a-zA-Z0-9_\\-.]+\\/)*[a-zA-Z0-9_\\-.]+\\.(?:${SUPPORTED_ARTIFACT_EXTENSIONS}))(?=$|[\\s"'\`),.;:!?\\]])`,
    "gi"
  );
  const candidates: string[] = [];
  for (const match of goal.matchAll(pattern)) {
    const raw = match[1];
    if (!raw) continue;
    const normalized = raw.replace(/^\.\//, "");
    if (!validateRelativePlanPath(normalized)) continue;
    const hasDir = normalized.includes("/");
    if (!hasDir) {
      if (PROSE_TECH_NAMES.has(normalized.toLowerCase())) continue;
      if (/^[A-Z][a-zA-Z0-9_-]*\.js$/.test(normalized)) continue;
    }
    candidates.push(normalized);
  }
  return candidates;
}

/**
 * Extracts the single artifact file name or default from a SINGLE_ARTIFACT or SNIPPET goal.
 * Returns null if no real file path or explicit filetype creation target is present.
 */
export function resolveSingleArtifactFile(
  goal: string
): { filename: string; filetype: string } | null {
  const candidates = extractCandidateFilePaths(goal);
  if (candidates.length > 0) {
    // Prefer path-like matches (containing '/') over bare filenames, then longest match.
    candidates.sort((a, b) => {
      const aHasDir = a.includes("/") ? 1 : 0;
      const bHasDir = b.includes("/") ? 1 : 0;
      if (aHasDir !== bHasDir) return bHasDir - aHasDir;
      return b.length - a.length;
    });
    const fn = candidates[0];
    const ext = fn.split(".").pop()?.toLowerCase() || "txt";
    return { filename: fn, filetype: ext };
  }

  const explicitTypeMatch = goal.match(
    /\b(?:create|generate|make|build|write)\s+(?:me\s+)?(?:a|an)\s+(svg|html|json|csv|md|markdown|txt|yaml|yml|typescript|javascript|python|bash|shell)\b/i
  );
  if (!explicitTypeMatch) {
    return null;
  }

  const rawType = explicitTypeMatch[1].toLowerCase();
  let mappedExt = rawType;
  if (rawType === "markdown") mappedExt = "md";
  if (rawType === "typescript") mappedExt = "ts";
  if (rawType === "javascript") mappedExt = "js";
  if (rawType === "python") mappedExt = "py";
  if (rawType === "bash" || rawType === "shell") mappedExt = "sh";

  // Derive sensible default name
  if (mappedExt === "svg") {
    if (/weather/i.test(goal)) return { filename: "weather.svg", filetype: "svg" };
    return { filename: "artifact.svg", filetype: "svg" };
  }
  if (mappedExt === "ts") {
    if (/hello/i.test(goal)) return { filename: "hello.ts", filetype: "ts" };
    return { filename: "snippet.ts", filetype: "ts" };
  }
  if (mappedExt === "js") {
    if (/hello/i.test(goal)) return { filename: "hello.js", filetype: "js" };
    return { filename: "snippet.js", filetype: "js" };
  }
  if (mappedExt === "py") {
    if (/hello/i.test(goal)) return { filename: "hello.py", filetype: "py" };
    return { filename: "script.py", filetype: "py" };
  }
  if (mappedExt === "html") return { filename: "index.html", filetype: "html" };
  if (mappedExt === "json") return { filename: "data.json", filetype: "json" };
  if (mappedExt === "csv") return { filename: "output.csv", filetype: "csv" };
  if (mappedExt === "md") return { filename: "output.md", filetype: "md" };
  if (mappedExt === "sh") return { filename: "script.sh", filetype: "sh" };

  return { filename: `output.${mappedExt}`, filetype: mappedExt };
}

/**
 * Normalizes a raw milestone object, guaranteeing proper IDs, defaults,
 * and synthesizing test commands from testFile if criteria omitted command.
 */
interface RawAcceptanceCriterion {
  id?: string;
  assertion?: string;
  fileMatch?: string;
  command?: string;
}

interface RawMilestoneInput {
  id?: string;
  title?: string;
  description?: string;
  status?: Milestone["status"];
  builderIterations?: number;
  criticRounds?: number;
  synthetic?: boolean;
  plannedFiles?: string[];
  testFile?: string;
  skipCriticOnValidSyntax?: boolean;
  taskComplexity?: Milestone["taskComplexity"];
  acceptanceCriteria?: RawAcceptanceCriterion[];
  [key: string]: unknown;
}

export function normalizeMilestone(m: RawMilestoneInput, idx: number = 0): Milestone {
  const milestoneId = m.id || `M${idx + 1}`;
  const plannedFiles = Array.isArray(m.plannedFiles) ? m.plannedFiles : [];
  const testFile =
    m.testFile ||
    plannedFiles.find(
      (f: string) => f && (f.includes(".test.") || f.includes(".spec.") || f.startsWith("tests/"))
    );

  const acceptanceCriteria: AcceptanceCriterion[] =
    Array.isArray(m.acceptanceCriteria) && m.acceptanceCriteria.length > 0
      ? m.acceptanceCriteria.map((ac, acIdx: number) => {
          let command = ac.command;
          if (!command && testFile) {
            command = `npx tsx --test ${testFile}`;
          }
          return {
            id: ac.id || `AC-${idx + 1}-${acIdx + 1}`,
            assertion: ac.assertion || "Criterion met",
            fileMatch: ac.fileMatch,
            command,
          };
        })
      : [
          {
            id: `AC-${idx + 1}-1`,
            assertion: "Milestone completed successfully",
            command: testFile ? `npx tsx --test ${testFile}` : undefined,
          },
        ];

  if (testFile && !acceptanceCriteria.some((c) => Boolean(c.command))) {
    acceptanceCriteria[0].command = `npx tsx --test ${testFile}`;
  }

  return {
    id: milestoneId,
    title: m.title || `Milestone ${idx + 1}`,
    description: m.description || "",
    status: m.status || "pending",
    builderIterations: m.builderIterations ?? 0,
    criticRounds: m.criticRounds ?? 0,
    synthetic: m.synthetic ?? false,
    plannedFiles,
    testFile,
    skipCriticOnValidSyntax: m.skipCriticOnValidSyntax,
    taskComplexity: m.taskComplexity,
    acceptanceCriteria,
  };
}

/**
 * Generates an overnight execution specification (SPEC.md)
 * defining requirements and verifiable milestones with machine-checkable criteria.
 */
/**
 * Resilient JSON repair and parser for autonomous planner responses.
 * Recovers valid milestones from truncated or slightly malformed JSON.
 */
export function repairAndParsePlanJson(
  rawText: string
): { milestones: RawMilestoneInput[] } | null {
  if (!rawText || !rawText.trim()) return null;
  const stripped = stripCodeFence(rawText).trim();

  // 1. Try direct clean parse
  try {
    const parsed = JSON.parse(stripped);
    if (parsed && Array.isArray(parsed.milestones) && parsed.milestones.length > 0) return parsed;
  } catch {}

  // 2. Try extracting JSON object substring
  const startIdx = stripped.indexOf("{");
  if (startIdx === -1) return null;
  const candidate = stripped.slice(startIdx);

  try {
    const parsed = JSON.parse(candidate);
    if (parsed && Array.isArray(parsed.milestones) && parsed.milestones.length > 0) return parsed;
  } catch {}

  // 3. Stack-based delimiter balancing
  try {
    let repaired = candidate.trim().replace(/,\s*$/, "");

    // Balance trailing quotes if odd count
    const quoteCount = (repaired.match(/(?<!\\)"/g) || []).length;
    if (quoteCount % 2 !== 0) repaired += '"';

    // Remove any trailing comma that might have been inside an unclosed string
    repaired = repaired.replace(/,\s*$/, "");

    // Track open structural delimiters in exact order
    const stack: string[] = [];
    let inString = false;
    let escape = false;

    for (let i = 0; i < repaired.length; i++) {
      const ch = repaired[i];
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;

      if (ch === "{") stack.push("}");
      else if (ch === "[") stack.push("]");
      else if (ch === "}" || ch === "]") {
        if (stack.length > 0 && stack[stack.length - 1] === ch) {
          stack.pop();
        }
      }
    }

    // Close in exact reverse order
    while (stack.length > 0) {
      repaired += stack.pop();
    }

    const parsed = JSON.parse(repaired);
    if (parsed && Array.isArray(parsed.milestones) && parsed.milestones.length > 0) {
      return parsed;
    }
  } catch {}

  // 4. Regex extraction of complete milestone objects if syntax repair failed
  const matches = [
    ...stripped.matchAll(/\{\s*"id"\s*:\s*"(M\d+)"\s*,\s*"title"\s*:\s*"([^"]+)"[\s\S]*?\}/g),
  ];
  if (matches.length > 0) {
    const recovered = [];
    for (const m of matches) {
      try {
        const item = JSON.parse(m[0]);
        recovered.push(item);
      } catch {}
    }
    if (recovered.length > 0) {
      return { milestones: recovered };
    }
  }

  return null;
}

let customPlanSpecGenerator: ((input: PlanSpecInput) => Promise<PlanSpec>) | null = null;
export function setPlanSpecGenerator(fn: ((input: PlanSpecInput) => Promise<PlanSpec>) | null) {
  customPlanSpecGenerator = fn;
}

function validateRelativePlanPath(filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-zA-Z]:/.test(trimmed)) {
    return false;
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((s) => s === "..")) {
    return false;
  }
  return true;
}

export function validatePlanSpecMilestones(
  milestones: Milestone[],
  rawMilestones?: RawMilestoneInput[]
): void {
  if (!Array.isArray(milestones) || milestones.length === 0) {
    throw new Error("Invalid PlanSpec: planner produced empty milestones.");
  }
  for (let i = 0; i < milestones.length; i++) {
    const m = milestones[i];
    const raw = rawMilestones?.[i];
    if (Array.isArray(m.plannedFiles)) {
      for (const f of m.plannedFiles) {
        if (typeof f !== "string" || !validateRelativePlanPath(f)) {
          throw new Error(
            `Invalid PlanSpec: milestone ${m.id} has invalid relative plannedFiles path "${String(f)}".`
          );
        }
      }
    }
    const explicitlyEmptyAc =
      raw && Array.isArray(raw.acceptanceCriteria) && raw.acceptanceCriteria.length === 0;
    if (explicitlyEmptyAc) {
      throw new Error(`Invalid PlanSpec: milestone ${m.id} has empty acceptanceCriteria.`);
    }
    if (Array.isArray(m.acceptanceCriteria) && m.acceptanceCriteria.length > 0) {
      const hasValidAssertion = m.acceptanceCriteria.some(
        (ac) =>
          Boolean(ac && typeof ac.assertion === "string" && ac.assertion.trim()) ||
          Boolean(ac && ac.command && ac.command.trim()) ||
          Boolean(ac && ac.fileMatch && ac.fileMatch.trim())
      );
      if (!hasValidAssertion) {
        throw new Error(
          `Invalid PlanSpec: milestone ${m.id} acceptanceCriteria must include a valid assertion, command, or fileMatch.`
        );
      }
    }
  }
}

export async function generatePlanSpec(input: PlanSpecInput): Promise<PlanSpec> {
  if (customPlanSpecGenerator) {
    return customPlanSpecGenerator(input);
  }
  const taskId = input.taskId || `task-${Date.now()}`;
  const goal = input.goal;
  const toolchain: ToolchainType = input.toolchain || "node:22";
  const userScope: TaskScope = input.scope || "PROJECT";

  // Derive effective complexity from userScope (user scope takes absolute precedence)
  const complexity: TaskComplexity = (() => {
    if (userScope === "SNIPPET") return "SINGLE_ARTIFACT";
    if (userScope === "SCRIPT") return "SIMPLE_SCRIPT";
    return classifyTaskComplexity(goal);
  })();

  // Check if we should invoke a real model vs. test-only deterministic decomposition
  const isSynthetic = !input.generate && isFastGraphTestMode();

  let milestones: Milestone[] = [];

  // =========================================================================
  // SNIPPET / SINGLE_ARTIFACT Path: Exactly 1 milestone, 1 file, no scaffolding
  // =========================================================================
  if (userScope === "SNIPPET" || complexity === "SINGLE_ARTIFACT") {
    const resolvedArtifact = resolveSingleArtifactFile(goal);
    if (!resolvedArtifact) {
      throw new Error(
        `Planner could not resolve a valid artifact file target from goal: "${goal}". Provide an explicit file path.`
      );
    }
    const { filename, filetype } = resolvedArtifact;
    milestones = [
      {
        id: "M1",
        title: `Create ${filename}`,
        description: `Generate ONLY the requested file "${filename}". Do NOT create supporting code, project scaffolding, build configs, or API clients. Output the file content directly matching: "${goal}".`,
        status: "pending",
        builderIterations: 0,
        criticRounds: 0,
        synthetic: false,
        plannedFiles: [filename],
        skipCriticOnValidSyntax: true,
        taskComplexity: "SINGLE_ARTIFACT",
        acceptanceCriteria: [
          {
            id: "AC-1-1",
            assertion: `File "${filename}" exists, is valid (well-formed ${filetype.toUpperCase()}), and matches the request.`,
            fileMatch: filename,
          },
        ],
      },
    ];
  } else if (!isSynthetic) {
    const generate =
      input.generate ||
      createOllamaGenerate({ baseUrl: input.ollamaUrl, timeoutMs: 300_000, scope: userScope });
    const modelToUse =
      input.model || process.env.PLANNER_MODEL || process.env.MODEL_NAME || DEFAULT_PRIMARY_MODEL;

    let retrievedPatternsContext = "";
    try {
      const skillsStore = new FlywheelSkillsStore();
      try {
        const matches = skillsStore.retrieveRelevantSkills(goal, 3);
        if (matches && matches.length > 0) {
          retrievedPatternsContext = `\r\n\r\n${formatSkillsForPlannerPrompt(matches)}\r\n`;
        }
      } finally {
        skillsStore.close();
      }
    } catch {
      // Best-effort retrieval; ignore if skills store unavailable
    }

    const basePrompt =
      userScope === "SCRIPT" || complexity === "SIMPLE_SCRIPT"
        ? `You are an expert autonomous engineering planner. Decompose the following simple script/utility goal into 1 to 2 focused, progressive milestones with machine-checkable acceptance criteria. Be concise. No package.json, no build pipeline, no test scaffolding unless requested.

Goal: ${goal}
Toolchain: ${toolchain}

Respond strictly in valid JSON matching this schema:
{
  "milestones": [
    {
      "id": "M1",
      "title": "Short title",
      "description": "Clear description of deliverables",
      "plannedFiles": ["path/to/script.ts"],
      "acceptanceCriteria": [
        {
          "id": "AC-1-1",
          "assertion": "Verifiable statement of truth",
          "fileMatch": "path/to/script.ts",
          "command": "npx tsx --test tests/script.test.ts"
        }
      ]
    }
  ]
}`
        : `You are an expert autonomous engineering planner. Decompose the following goal into 3 to 5 verifiable, progressive milestones with machine-checkable acceptance criteria. Be concise.

Goal: ${goal}
Toolchain: ${toolchain}

Respond strictly in valid JSON matching this schema:
{
  "milestones": [
    {
      "id": "M1",
      "title": "Short title",
      "description": "Clear description of deliverables",
      "plannedFiles": ["path/to/file.ts"],
      "acceptanceCriteria": [
        {
          "id": "AC-1-1",
          "assertion": "Verifiable statement of truth",
          "fileMatch": "path/to/file.ts",
          "command": "npx tsx --test tests/file.test.ts"
        }
      ]
    }
  ]
}`;

    let repoMapContext = "";
    if (input.repoMap) {
      const formattedMap =
        typeof input.repoMap === "string"
          ? input.repoMap
          : input.repoMap.treeSummary ||
            input.repoMap.files.map((f) => `${f.path}: ${f.exports.join(", ")}`).join("\r\n");
      repoMapContext = `Workspace Repository Map (existing files & symbols):\r\n${formattedMap.slice(0, 10000)}\r\nTarget real existing files from this map when modifying existing functionality, or follow established folder structure for new deliverables. Provide executable acceptance test commands.`;
    }

    const promptParts = [basePrompt];
    if (retrievedPatternsContext) promptParts.push(retrievedPatternsContext);
    if (repoMapContext) promptParts.push(repoMapContext);
    const prompt = promptParts.join("\r\n\r\n");

    const MAX_PLAN_SPEC_ATTEMPTS = 3;
    let rawList: RawMilestoneInput[] | undefined;
    for (let attempt = 1; attempt <= MAX_PLAN_SPEC_ATTEMPTS; attempt++) {
      const attemptPrompt =
        attempt === 1
          ? prompt
          : `${prompt}\r\n\r\nPrevious response was empty, truncated, or invalid JSON with no milestones (attempt ${attempt}/${MAX_PLAN_SPEC_ATTEMPTS}). Return ONLY a complete, valid JSON object with a non-empty "milestones" array.`;

      const startMs = Date.now();
      const res = await generate({
        model: modelToUse,
        prompt: attemptPrompt,
        format: "json",
        keepAlive: input.keepAlive ?? "30m",
        reasoningEffort: "balanced",
        options: { temperature: 0.2, num_predict: 4096 },
      });
      if (input.onUsage) {
        const { promptTokens, outputTokens, durationMs } = extractGenerateUsage(
          res,
          Date.now() - startMs
        );
        if (promptTokens > 0 || outputTokens > 0) {
          input.onUsage({
            role: "planner",
            promptTokens,
            outputTokens,
            durationMs,
            model: res.model || modelToUse,
          });
        }
      }

      const parsed = repairAndParsePlanJson(res.text);
      if (parsed && Array.isArray(parsed.milestones) && parsed.milestones.length > 0) {
        // Respect SCRIPT cap of 2 milestones max
        rawList = userScope === "SCRIPT" ? parsed.milestones.slice(0, 2) : parsed.milestones;
        milestones = rawList.map((m, idx: number) => normalizeMilestone(m, idx));
        validatePlanSpecMilestones(milestones, rawList);
        break;
      }
    }
    if (milestones.length === 0) {
      throw new Error(
        `Invalid PlanSpec: planner produced empty milestones (empty or truncated PlanSpec JSON) after ${MAX_PLAN_SPEC_ATTEMPTS} attempts.`
      );
    }
  }

  if (milestones.length === 0) {
    if (!isFastGraphTestMode()) {
      throw new Error(
        `Planner model failed to generate plan and FAST_GRAPH_TEST is not enabled for goal: "${goal}"`
      );
    }
    console.warn(
      `[Planner] Warning: FAST_GRAPH_TEST mode active. Engaging deterministic fallback plan for goal: "${goal}"`
    );
    // Deterministic fallback for FAST_GRAPH_TEST mode
    if (goal.toLowerCase().includes("draw.io") || goal.toLowerCase().includes("diagram")) {
      milestones.push({
        id: "M1",
        title: "Inventory Platform Topology & Container Boundaries",
        description:
          "Inspect docker-compose.yml, deploy/ manifests, and ARCHITECTURE.md to catalog all services, networks, ports, and volumes.",
        status: "pending",
        builderIterations: 0,
        criticRounds: 0,
        synthetic: true,
        plannedFiles: ["deploy/topology-catalog.json"],
        acceptanceCriteria: [
          {
            id: "AC-1-1",
            assertion:
              "Topology catalog contains mcp-runner, browser-mcp, web-ui, otel-collector, and llm-service boundaries",
            fileMatch: "deploy/topology-catalog.json",
          },
          {
            id: "AC-1-2",
            assertion: "Network isolation cataloged for ai-mesh (zero egress) and egress-mesh",
            fileMatch: "deploy/topology-catalog.json",
          },
        ],
      });

      milestones.push({
        id: "M2",
        title: "Generate Valid Draw.io XML Architecture Diagram",
        description:
          "Synthesize complete multi-container system graph with host ROCm passthrough into docs/architecture.drawio.",
        status: "pending",
        builderIterations: 0,
        criticRounds: 0,
        synthetic: true,
        plannedFiles: ["docs/architecture.drawio", "docs/architecture.drawio.svg"],
        acceptanceCriteria: [
          {
            id: "AC-2-1",
            assertion:
              "File docs/architecture.drawio exists with valid mxfile XML root and background=#ffffff",
            fileMatch: "docs/architecture.drawio",
            command:
              "node -e \"const fs = require('fs'); const content = fs.readFileSync('docs/architecture.drawio', 'utf8'); if (!content.includes('<mxfile') || !content.includes('background=\\\"#ffffff\\\"')) process.exit(1);\"",
          },
          {
            id: "AC-2-2",
            assertion:
              "Vector diagram docs/architecture.drawio.svg exists and renders valid XML root with clean fill=none connectors",
            fileMatch: "docs/architecture.drawio.svg",
            command:
              "node -e \"const fs = require('fs'); const content = fs.readFileSync('docs/architecture.drawio.svg', 'utf8'); if (!content.includes('<svg') || content.includes('polygon-error')) process.exit(1);\"",
          },
        ],
      });

      milestones.push({
        id: "M3",
        title: "Embed Diagram in Documentation & Verify Zero Discrepancies",
        description:
          "Verify README.md and ARCHITECTURE.md embed the diagram and match the latest security boundary matrix.",
        status: "pending",
        builderIterations: 0,
        criticRounds: 0,
        synthetic: true,
        plannedFiles: ["docs/topology-matrix.md"],
        acceptanceCriteria: [
          {
            id: "AC-3-1",
            assertion: "Documentation matrix references docs/architecture.drawio.svg",
            fileMatch: "docs/topology-matrix.md",
            command:
              "node -e \"const fs = require('fs'); const r = fs.readFileSync('docs/topology-matrix.md', 'utf8'); if (!r.includes('architecture.drawio.svg')) process.exit(1);\"",
          },
          {
            id: "AC-3-2",
            assertion: "Unit and component test suites exit code 0 across workspaces",
            command: "npm test",
          },
        ],
      });
    } else {
      // General software engineering task decomposition
      milestones.push({
        id: "M1",
        title: "Reconnaissance & Failing Test Fixture",
        description:
          "Analyze existing source files, define interfaces, and write failing test assertions.",
        status: "pending",
        builderIterations: 0,
        criticRounds: 0,
        synthetic: true,
        acceptanceCriteria: [
          {
            id: "AC-1-1",
            assertion: "Test suite fixture created with explicit expected assertions",
            command: "npm test",
          },
        ],
      });

      milestones.push({
        id: "M2",
        title: "Core Implementation & Self-Correction Loop",
        description: "Implement functionality and iterate until compiler and tests exit code 0.",
        status: "pending",
        builderIterations: 0,
        criticRounds: 0,
        synthetic: true,
        acceptanceCriteria: [
          {
            id: "AC-2-1",
            assertion: "Implementation passes all automated test suites with 0 errors",
            command: "npm test",
          },
        ],
      });

      milestones.push({
        id: "M3",
        title: "Critic Verification, Hygiene & Git Commit",
        description:
          "Review diff against acceptance criteria, verify zero regressions, and commit cleanly.",
        status: "pending",
        builderIterations: 0,
        criticRounds: 0,
        synthetic: true,
        acceptanceCriteria: [
          {
            id: "AC-3-1",
            assertion: "Git working tree is clean and changes committed with semantic message",
            command: "git status --porcelain",
          },
        ],
      });
    }
  }

  const spec: PlanSpec = {
    taskId,
    goal,
    toolchain,
    scope: userScope,
    complexity,
    milestones,
    toMarkdown: () => formatSpecMarkdown(taskId, goal, toolchain, milestones),
  };

  return spec;
}

function formatSpecMarkdown(
  taskId: string,
  goal: string,
  toolchain: ToolchainType,
  milestones: Milestone[]
): string {
  let md = `# SPEC: ${goal}\r\n\r\n`;
  md += `**Task ID**: \`${taskId}\`  \r\n`;
  md += `**Toolchain**: \`${toolchain}\`  \r\n\r\n`;
  md += `## Milestones\r\n\r\n`;

  for (const m of milestones) {
    md += `### Milestone ${m.id}: ${m.title}\r\n`;
    md += `${m.description}\r\n\r\n`;
    md += `#### Acceptance Criteria:\r\n`;
    for (const ac of m.acceptanceCriteria) {
      md += `- [${ac.id}] **Assertion**: ${ac.assertion}\r\n`;
      if (ac.command) md += `  - *Command*: \`${ac.command}\`\r\n`;
      if (ac.fileMatch) md += `  - *File*: \`${ac.fileMatch}\`\r\n`;
    }
    md += `\r\n`;
  }

  return md;
}

/**
 * Parses a SPEC.md document back into machine-checkable milestones.
 */
export function parsePlanSpec(markdown: string): PlanSpec {
  if (!markdown.includes("# SPEC:")) {
    throw new Error("Invalid SPEC.md: missing '# SPEC:' title");
  }

  const goalMatch = markdown.match(/# SPEC:\s*(.+)/);
  const goal = goalMatch ? goalMatch[1].trim() : "Untitled Task";

  const taskIdMatch = markdown.match(/\*\*Task ID\*\*:\s*`([^`]+)`/);
  const taskId = taskIdMatch ? taskIdMatch[1].trim() : `task-${Date.now()}`;

  const toolchainMatch = markdown.match(/\*\*Toolchain\*\*:\s*`([^`]+)`/);
  const toolchain = (toolchainMatch ? toolchainMatch[1].trim() : "node:22") as ToolchainType;

  const milestonesSection = markdown.split(/## Milestones/i)[1];
  if (!milestonesSection) {
    throw new Error("Invalid SPEC.md: missing '## Milestones' section");
  }

  const milestoneChunks = milestonesSection.split(/### Milestone\s+/i).slice(1);
  const milestones: Milestone[] = [];

  for (const chunk of milestoneChunks) {
    const lines = chunk.trim().split("\r\n");
    const headerLine = lines[0];
    const headerParts = headerLine.split(":");
    const id = headerParts[0].trim();
    const title = headerParts.slice(1).join(":").trim();

    const criteriaIdx = lines.findIndex((l) => l.toLowerCase().includes("acceptance criteria:"));
    if (criteriaIdx === -1) {
      throw new Error(
        `Milestone ${id} must declare explicit machine-checkable acceptance criteria`
      );
    }

    const description = lines.slice(1, criteriaIdx).join("\r\n").trim();
    const criteriaLines = lines.slice(criteriaIdx + 1);
    const acceptanceCriteria: AcceptanceCriterion[] = [];

    for (const cLine of criteriaLines) {
      if (cLine.trim().startsWith("- [") && cLine.includes("]")) {
        const idMatch = cLine.match(/- \[([^\]]+)\]/);
        const cid = idMatch ? idMatch[1] : `AC-${id}-1`;
        const assertion = cLine.split(/\]\s*(\*\*Assertion\*\*:\s*)?/)[2]?.trim() || cLine;
        acceptanceCriteria.push({
          id: cid,
          assertion: assertion.replace(/^\*\*Assertion\*\*:\s*/, ""),
        });
      }
    }

    if (acceptanceCriteria.length === 0) {
      throw new Error(`Milestone ${id} must contain >= 1 machine-checkable acceptance criterion`);
    }

    milestones.push({
      id,
      title,
      description,
      status: "pending",
      builderIterations: 0,
      criticRounds: 0,
      acceptanceCriteria,
    });
  }

  if (milestones.length === 0) {
    throw new Error("SPEC.md must contain at least 1 milestone");
  }

  return {
    taskId,
    goal,
    toolchain,
    complexity: classifyTaskComplexity(goal),
    milestones,
    toMarkdown: () => formatSpecMarkdown(taskId, goal, toolchain, milestones),
  };
}

export const Planner = {
  generatePlan: generatePlanSpec,
  generatePlanSpec,
  parsePlanSpec,
  classifyTaskComplexity,
};

export { generatePlanSpec as generatePlan };
