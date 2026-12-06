import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ReasoningEffort, SandboxMode } from "./app-server-client.js";

/** Parsed custom agent definition loaded from a Codex `.toml` file. */
export interface AgentProfile {
  name: string;
  description?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  sandbox?: SandboxMode;
  developerInstructions?: string;
  sourcePath: string;
}

const VALID_SANDBOXES = new Set<SandboxMode>([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);

const VALID_EFFORTS = new Set<ReasoningEffort>(["minimal", "low", "medium", "high", "xhigh"]);

/**
 * Discovers custom Codex agent `.toml` profiles from `~/.codex/agents/*.toml`
 * (or `CODEX_AGENTS_DIR` when overridden) and optional workspace `<cwd>/.codex/agents/*.toml`.
 *
 * Profiles are keyed by lowercase name so workspace overrides match global profiles
 * regardless of casing.
 */
export function loadAgentProfiles(cwd?: string): Map<string, AgentProfile> {
  const globalDir = resolve(process.env.CODEX_AGENTS_DIR || join(homedir(), ".codex", "agents"));
  const dirs: string[] = [globalDir];
  if (cwd) {
    const projectDir = resolve(cwd, ".codex", "agents");
    if (projectDir !== globalDir) {
      dirs.push(projectDir);
    }
  }

  const profiles = new Map<string, AgentProfile>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir).filter((f) => f.endsWith(".toml")).sort();
    } catch {
      continue;
    }

    for (const file of entries) {
      const fullPath = join(dir, file);
      try {
        const raw = readFileSync(fullPath, "utf8");
        const parsed = parseAgentToml(raw, fullPath);
        profiles.set(parsed.name.toLowerCase(), parsed);
      } catch (err) {
        process.stderr.write(
          `[codex-app-server-mcp] [warn] skipping invalid agent profile ${fullPath}: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
  }

  return profiles;
}

/** Looks up one custom agent profile by name (case-insensitive). */
export function resolveAgentProfile(name: string, cwd?: string): AgentProfile | undefined {
  return loadAgentProfiles(cwd).get(name.toLowerCase());
}

/**
 * Parses top-level fields from a Codex agent `.toml` file.
 * Throws on unclosed strings or invalid `sandbox_mode` / `model_reasoning_effort` values
 * so misconfigured profiles are rejected instead of silently escalating permissions.
 */
export function parseAgentToml(content: string, sourcePath: string): AgentProfile {
  const fields = parseTopLevelTomlStrings(content);
  const fallbackName = basename(sourcePath, ".toml");

  const rawSandbox = (fields.sandbox_mode ?? fields.sandbox)?.trim();
  let sandbox: SandboxMode | undefined;
  if (rawSandbox) {
    if (!VALID_SANDBOXES.has(rawSandbox as SandboxMode)) {
      throw new Error(
        `Invalid sandbox_mode '${rawSandbox}' (expected one of: read-only, workspace-write, danger-full-access)`,
      );
    }
    sandbox = rawSandbox as SandboxMode;
  }

  const rawEffort = (fields.model_reasoning_effort ?? fields.reasoning_effort)?.trim();
  let reasoningEffort: ReasoningEffort | undefined;
  if (rawEffort) {
    if (!VALID_EFFORTS.has(rawEffort as ReasoningEffort)) {
      throw new Error(
        `Invalid model_reasoning_effort '${rawEffort}' (expected one of: minimal, low, medium, high, xhigh)`,
      );
    }
    reasoningEffort = rawEffort as ReasoningEffort;
  }

  return {
    name: fields.name?.trim() || fallbackName,
    description: fields.description?.trim() || undefined,
    model: fields.model?.trim() || undefined,
    reasoningEffort,
    sandbox,
    developerInstructions: fields.developer_instructions || undefined,
    sourcePath,
  };
}

/** Extracts top-level `key = <string>` pairs from a TOML document. */
function parseTopLevelTomlStrings(src: string): Record<string, string> {
  const result: Record<string, string> = {};
  let i = 0;
  const len = src.length;

  const skipWsAndComments = (): void => {
    while (i < len) {
      const ch = src[i];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i++;
      } else if (ch === "#") {
        while (i < len && src[i] !== "\n") i++;
      } else {
        break;
      }
    }
  };

  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;

    // Stop collecting top-level keys once a TOML [table] header begins.
    if (src[i] === "[") {
      break;
    }

    const keyStart = i;
    while (i < len && /[A-Za-z0-9_-]/.test(src[i])) i++;
    const key = src.slice(keyStart, i);

    while (i < len && (src[i] === " " || src[i] === "\t")) i++;
    if (!key || src[i] !== "=") {
      while (i < len && src[i] !== "\n") i++;
      continue;
    }
    i++; // consume '='
    while (i < len && (src[i] === " " || src[i] === "\t")) i++;

    if (src.startsWith('"""', i)) {
      i += 3;
      if (src[i] === "\r" && src[i + 1] === "\n") i += 2;
      else if (src[i] === "\n") i += 1;
      const { value, nextIndex } = readBasicString(src, i, true);
      result[key] = value;
      i = nextIndex;
    } else if (src.startsWith("'''", i)) {
      i += 3;
      if (src[i] === "\r" && src[i + 1] === "\n") i += 2;
      else if (src[i] === "\n") i += 1;
      const end = src.indexOf("'''", i);
      if (end === -1) {
        throw new Error(`Unterminated multiline literal string for key '${key}'`);
      }
      result[key] = src.slice(i, end);
      i = end + 3;
    } else if (src[i] === '"') {
      i += 1;
      const { value, nextIndex } = readBasicString(src, i, false);
      result[key] = value;
      i = nextIndex;
    } else if (src[i] === "'") {
      i += 1;
      const end = src.indexOf("'", i);
      if (end === -1 || src.slice(i, end).includes("\n")) {
        throw new Error(`Unterminated literal string for key '${key}'`);
      }
      result[key] = src.slice(i, end);
      i = end + 1;
    } else if (src[i] === "[" || src[i] === "{") {
      // Skip multi-line array or inline table values without mistaking brackets for [table] headers.
      i = skipStructuredValue(src, i);
    } else {
      while (i < len && src[i] !== "\n") i++;
    }
  }

  return result;
}

/** Skips a balanced `[...]` array or `{...}` inline table value, respecting quoted strings and comments. */
function skipStructuredValue(src: string, start: number): number {
  let i = start;
  const len = src.length;
  let depth = 0;

  while (i < len) {
    const ch = src[i];
    if (ch === "#") {
      while (i < len && src[i] !== "\n") i++;
      continue;
    }
    if (src.startsWith('"""', i)) {
      const { nextIndex } = readBasicString(src, i + 3, true);
      i = nextIndex;
      continue;
    }
    if (src.startsWith("'''", i)) {
      const end = src.indexOf("'''", i + 3);
      if (end === -1) throw new Error("Unterminated multiline literal string inside array/table");
      i = end + 3;
      continue;
    }
    if (ch === '"') {
      const { nextIndex } = readBasicString(src, i + 1, false);
      i = nextIndex;
      continue;
    }
    if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      if (end === -1) throw new Error("Unterminated literal string inside array/table");
      i = end + 1;
      continue;
    }
    if (ch === "[" || ch === "{") {
      depth++;
    } else if (ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return len;
}

function readBasicString(
  src: string,
  start: number,
  multiline: boolean,
): { value: string; nextIndex: number } {
  let out = "";
  let i = start;
  const len = src.length;

  while (i < len) {
    if (multiline && src.startsWith('"""', i)) {
      return { value: out, nextIndex: i + 3 };
    }
    if (!multiline && src[i] === '"') {
      return { value: out, nextIndex: i + 1 };
    }
    if (!multiline && (src[i] === "\n" || src[i] === "\r")) {
      throw new Error("Unterminated basic string");
    }
    if (src[i] === "\\" && i + 1 < len) {
      const next = src[i + 1];
      if (next === "n") {
        out += "\n";
        i += 2;
      } else if (next === "r") {
        out += "\r";
        i += 2;
      } else if (next === "t") {
        out += "\t";
        i += 2;
      } else if (next === '"' || next === "\\") {
        out += next;
        i += 2;
      } else if (next === "u" && i + 6 <= len) {
        const hex = src.slice(i + 2, i + 6);
        if (/^[0-9A-Fa-f]{4}$/.test(hex)) {
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 6;
        } else {
          out += next;
          i += 2;
        }
      } else if (next === "U" && i + 10 <= len) {
        const hex = src.slice(i + 2, i + 10);
        if (/^[0-9A-Fa-f]{8}$/.test(hex)) {
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 10;
        } else {
          out += next;
          i += 2;
        }
      } else if (multiline && (next === " " || next === "\t" || next === "\r" || next === "\n")) {
        // TOML line-ending backslash trims trailing horizontal whitespace + newline + following whitespace.
        let j = i + 1;
        while (j < len && (src[j] === " " || src[j] === "\t")) j++;
        if (src[j] === "\r" && src[j + 1] === "\n") j += 2;
        else if (src[j] === "\n") j += 1;
        else {
          out += next;
          i += 2;
          continue;
        }
        while (j < len && (src[j] === " " || src[j] === "\t" || src[j] === "\r" || src[j] === "\n")) {
          j++;
        }
        i = j;
      } else {
        out += next;
        i += 2;
      }
      continue;
    }
    out += src[i];
    i++;
  }

  throw new Error(multiline ? "Unterminated multiline basic string" : "Unterminated basic string");
}
