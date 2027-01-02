import { NextRequest, NextResponse } from "next/server";
import {
  ExplorerAccessError,
  listExplorerTree,
  resolveHostCheckoutRoot,
} from "@/lib/explorer/explorerFs";

export async function GET(request: NextRequest) {
  try {
    const url = new URL(request.url);
    const relPath = url.searchParams.get("path") ?? "";
    const depthParam = url.searchParams.get("depth");
    let maxDepth: number | undefined;
    if (depthParam !== null && depthParam.trim() !== "") {
      const parsed = Number.parseInt(depthParam, 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        maxDepth = Math.min(parsed, 8);
      }
    }
    const root = resolveHostCheckoutRoot();
    const tree = listExplorerTree(root, relPath, maxDepth ? { maxDepth } : undefined);
    return NextResponse.json({ rootName: tree.name, tree });
  } catch (err) {
    if (err instanceof ExplorerAccessError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Failed to list repository tree" }, { status: 500 });
  }
}
