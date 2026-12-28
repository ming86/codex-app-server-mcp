import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parse, TomlError, type TomlTable } from "smol-toml";
import type { SandboxMode } from "./app-server-client.js";

/** Parsed custom agent definition loaded from a Codex `.toml` file. */
export interface AgentProfile {
  name: string;
  description?: string;
  model?: string;
  reasoningEffort?: string;
  sandbox?: SandboxMode;
  developerInstructions?: string;
  sourcePath: string;
}

/** Sandbox modes accepted in profile files. */
const VALID_SANDBOXES = new Set<SandboxMode>([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);

/**
 * Discovers custom agent profiles from the global Codex agents directory and
 * optional workspace `.codex/agents` directory. Global profiles win
 * case-insensitive name collisions. Workspace profiles cannot request
 * `danger-full-access`.
 */
export function loadAgentProfiles(cwd?: string): Map<string, AgentProfile> {
  const globalDir = resolve(process.env.CODEX_AGENTS_DIR || join(homedir(), ".codex", "agents"));
  const projectDir = cwd ? resolve(cwd, ".codex", "agents") : undefined;
  const workspaceDir = projectDir && projectDir !== globalDir ? projectDir : undefined;
  const dirs = workspaceDir ? [workspaceDir, globalDir] : [globalDir];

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
        const profile =
          dir === workspaceDir && parsed.sandbox === "danger-full-access"
            ? { ...parsed, sandbox: "workspace-write" as const }
            : parsed;
        profiles.set(profile.name.toLowerCase(), profile);
      } catch (err) {
        process.stderr.write(
          `[codex-app-server-mcp] [warn] skipping invalid agent profile ${fullPath}: ${formatProfileError(err)}\n`,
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
 * Parses a Codex agent TOML file and validates configured sandbox and reasoning
 * effort values. Only fields at the document root define the profile.
 */
export function parseAgentToml(content: string, sourcePath: string): AgentProfile {
  const fields = parse(content);
  const fallbackName = basename(sourcePath, ".toml");

  // Validate both spellings when present, while retaining the canonical field's precedence.
  const sandboxMode = readOptionalSandbox(fields, "sandbox_mode");
  const sandboxAlias = readOptionalSandbox(fields, "sandbox");
  const reasoningEffort = readOptionalEffort(fields, "model_reasoning_effort");
  const reasoningEffortAlias = readOptionalEffort(fields, "reasoning_effort");

  const name = readOptionalString(fields, "name");
  const description = readOptionalString(fields, "description");
  const model = readOptionalString(fields, "model");
  const developerInstructions = readOptionalString(fields, "developer_instructions");

  return {
    name: name?.trim() || fallbackName,
    description: description?.trim() || undefined,
    model: model?.trim() || undefined,
    reasoningEffort: reasoningEffort ?? reasoningEffortAlias,
    sandbox: sandboxMode ?? sandboxAlias,
    developerInstructions: developerInstructions || undefined,
    sourcePath,
  };
}

/** Reads one optional root-level string field and rejects any supplied non-string value. */
function readOptionalString(fields: TomlTable, key: string): string | undefined {
  if (!Object.hasOwn(fields, key)) return undefined;
  const value = fields[key];
  if (typeof value !== "string") {
    throw new Error(`Invalid ${key}: expected a string`);
  }
  return value;
}

/** Reads and validates one optional root-level sandbox field. */
function readOptionalSandbox(fields: TomlTable, key: string): SandboxMode | undefined {
  const value = readOptionalString(fields, key);
  if (value === undefined) return undefined;

  const setting = value.trim();
  if (!setting) {
    throw new Error(`Invalid ${key}: value must not be empty`);
  }
  if (!VALID_SANDBOXES.has(setting as SandboxMode)) {
    throw new Error(`Invalid ${key}: expected one of ${[...VALID_SANDBOXES].join(", ")}`);
  }
  return setting as SandboxMode;
}

/** Reads one optional reasoning effort and rejects supplied non-string or blank values. */
function readOptionalEffort(fields: TomlTable, key: string): string | undefined {
  const value = readOptionalString(fields, key);
  if (value === undefined) return undefined;

  const effort = value.trim();
  if (!effort) {
    throw new Error(`Invalid ${key}: value must not be empty`);
  }
  return effort;
}

/** Formats profile errors without exposing source excerpts from malformed TOML. */
function formatProfileError(error: unknown): string {
  if (error instanceof TomlError) {
    return `invalid TOML at line ${error.line}, column ${error.column}`;
  }
  return error instanceof Error ? error.message : String(error);
}
