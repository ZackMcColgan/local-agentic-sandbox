import fs from "fs";
import path from "path";
import { atomicWriteFileSync } from "../fsAtomic";
import { resolveSettingsDir } from "../notifications";

/**
 * Structured standing facts store backing /api/memory.
 * Runtime state on the PVC only; never repo-tracked (same class as
 * operator-memory.json).
 */

export interface MemoryFact {
  id: string;
  key: string;
  value: string;
  updatedAt: string;
}

export const MAX_FACT_VALUE_CHARS = 1000;

export function getMemoryFactsPath(): string {
  if (process.env.MEMORY_FACTS_PATH) {
    return path.resolve(process.env.MEMORY_FACTS_PATH);
  }
  return path.join(resolveSettingsDir(), "memory-facts.json");
}

export function loadFacts(customPath?: string): MemoryFact[] {
  const filePath = customPath || getMemoryFactsPath();
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (f) =>
        f && typeof f.id === "string" && typeof f.key === "string" && typeof f.value === "string"
    );
  } catch {
    return [];
  }
}

export function saveFacts(facts: MemoryFact[], customPath?: string): void {
  const filePath = customPath || getMemoryFactsPath();
  atomicWriteFileSync(filePath, JSON.stringify(facts, null, 2), 0o660);
}

export function upsertFact(key: string, value: string, customPath?: string): MemoryFact[] {
  if (typeof key !== "string" || !key.trim())
    throw new Error("Fact key must be a non-empty string");
  if (typeof value !== "string") throw new Error("Fact value must be a string");
  if (value.length > MAX_FACT_VALUE_CHARS) {
    throw new Error(
      `Fact value exceeds ${MAX_FACT_VALUE_CHARS}-character cap (${value.length} characters)`
    );
  }
  const facts = loadFacts(customPath);
  const existing = facts.find((f) => f.key === key.trim());
  const fact: MemoryFact = {
    id: existing?.id ?? `fact-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    key: key.trim(),
    value,
    updatedAt: new Date().toISOString(),
  };
  const next = existing ? facts.map((f) => (f.id === existing.id ? fact : f)) : [...facts, fact];
  saveFacts(next, customPath);
  return next;
}

export function deleteFact(key: string, customPath?: string): MemoryFact[] {
  const facts = loadFacts(customPath);
  const next = facts.filter((f) => f.key !== key.trim());
  saveFacts(next, customPath);
  return next;
}
