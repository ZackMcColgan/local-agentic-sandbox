import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { atomicWriteFileSync, quarantineCorruptFile } from "./fsAtomic";

export interface MemoryFact {
  key: string;
  value: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SetMemoryFactInput {
  value: string;
  tags?: string[];
}

/**
 * Simple key/value memory store persisted as a single JSON file.
 * Facts are keyed by string; `set` upserts, `get`/`list` read.
 */
export class MemoryFactsStore {
  private readonly filePath: string;
  private lastQuarantinePath: string | null = null;

  constructor(dir?: string) {
    const resolvedDir =
      dir ||
      process.env.MEMORY_FACTS_DIR ||
      (process.env.WORKSPACE_DIR
        ? path.resolve(process.env.WORKSPACE_DIR, ".agent/memory-facts")
        : path.resolve(process.cwd(), ".agent/memory-facts"));
    this.filePath = path.join(resolvedDir, "facts.json");
  }

  getLastQuarantinePath(): string | null {
    return this.lastQuarantinePath;
  }

  private readAll(): MemoryFact[] {
    if (!fs.existsSync(this.filePath)) {
      return [];
    }
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      if (!raw.trim()) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        this.lastQuarantinePath = quarantineCorruptFile(
          this.filePath,
          "facts.json root is not an array"
        );
        return [];
      }
      return parsed as MemoryFact[];
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.lastQuarantinePath = quarantineCorruptFile(this.filePath, reason);
      return [];
    }
  }

  private writeAll(facts: MemoryFact[]): void {
    atomicWriteFileSync(this.filePath, JSON.stringify(facts, null, 2), 0o660);
  }

  list(): MemoryFact[] {
    return this.readAll();
  }

  get(key: string): MemoryFact | undefined {
    return this.readAll().find((fact) => fact.key === key);
  }

  set(key: string, input: SetMemoryFactInput): MemoryFact {
    if (!key || !key.trim()) {
      throw new Error("Memory fact requires a key");
    }
    if (typeof input.value !== "string" || !input.value.trim()) {
      throw new Error("Memory fact requires a non-empty string value");
    }

    const facts = this.readAll();
    const now = new Date().toISOString();
    const tags = Array.isArray(input.tags)
      ? input.tags
          .filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
          .map((tag) => tag.trim())
      : [];

    const idx = facts.findIndex((fact) => fact.key === key.trim());
    const fact: MemoryFact = {
      key: key.trim(),
      value: input.value,
      tags,
      createdAt: idx === -1 ? now : facts[idx].createdAt,
      updatedAt: now,
    };
    if (idx === -1) {
      facts.push(fact);
    } else {
      facts[idx] = fact;
    }
    this.writeAll(facts);
    return fact;
  }

  delete(key: string): boolean {
    const facts = this.readAll();
    const idx = facts.findIndex((fact) => fact.key === key);
    if (idx === -1) {
      return false;
    }
    facts.splice(idx, 1);
    this.writeAll(facts);
    return true;
  }
}
