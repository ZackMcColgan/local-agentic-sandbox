import path from "path";
import type { Milestone } from "./types";
import { validateFilePayload } from "./fileMutationGateway";

/**
 * TEST-ONLY deterministic content used exclusively under FAST_GRAPH_TEST.
 * Every result produced from here is flagged `synthetic: true`.
 */
export function synthesizeForFastGraphTest(
  milestone: Milestone,
  targetRelPath: string,
  previousContent: string,
  criticFeedback: string[],
  iteration: number
): string {
  let content = previousContent;
  if (criticFeedback.length > 0) {
    for (const fb of criticFeedback) {
      if (fb.includes("egress-mesh") && !content.includes("egress-mesh")) {
        content +=
          "\n// Network configuration: browser-mcp attached to egress-mesh\nexport const SCRAPER_NETWORK = 'egress-mesh';";
      }
      if ((fb.includes("#ffffff") || fb.includes("background")) && !content.includes("#ffffff")) {
        content += "\nexport const CANVAS_BACKGROUND = '#ffffff';";
      }
    }
    if (content === previousContent) {
      content += `\n// [synthetic] refinement iteration ${iteration}`;
    }
    return content;
  }
  return `// [synthetic FAST_GRAPH_TEST output] ${milestone.id}: ${milestone.title}\n// target: ${targetRelPath}\nexport interface ${milestone.id.replace(/[^A-Za-z0-9_]/g, "_")}TaskResult {\n  id: string;\n  status: string;\n}\n`;
}

/**
 * Guard against protocol leaks and invalid code AST (TypeScript, JavaScript, Python, JSON, SVG/XML)
 * before file writes. Delegates to the shared fileMutationGateway L1+L2 validators.
 */
export function validateCodeAst(
  filePath: string,
  content: string
): { valid: boolean; error?: string } {
  const res = validateFilePayload(filePath, content);
  if (res.valid) {
    return { valid: true };
  }
  return {
    valid: false,
    error: res.error,
  };
}

// Guardrail 5 Helper: Normalize error signature by file + line + error type (build-loop pattern)
export function normalizeErrorSignature(filePath: string, errorText: string): string {
  const normFile = path.basename(filePath).toLowerCase();
  const lineMatch = errorText.match(/line\s*(\d+)|\((\d+):|:(\d+):/i);
  const line = lineMatch ? lineMatch[1] || lineMatch[2] || lineMatch[3] : "unknown";
  const typeMatch =
    errorText.match(/\b([A-Z][a-zA-Z]*Error)\b/) ||
    errorText.match(/(syntax error|parse error|unexpected token|identifier expected)/i);
  const errType = typeMatch ? typeMatch[1].toLowerCase().replace(/\s+/g, "_") : "syntax_error";
  return `${normFile}:${line}:${errType}`;
}
