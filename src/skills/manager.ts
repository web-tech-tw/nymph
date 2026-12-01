import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export interface SkillMetadata {
    name: string;
    version: string;
    description: string;
    author: string;
    always: boolean;
    requiresBins: string[];
    requiresEnv: string[];
}

export interface Skill extends SkillMetadata {
    instructions: string;
    available: boolean;
    missingDeps: string[];
    path: string;
}

interface RawSkillManifest {
    name?: unknown;
    version?: unknown;
    description?: unknown;
    author?: unknown;
    always?: unknown;
    requires_bins?: unknown;
    requiresBins?: unknown;
    requires_env?: unknown;
    requiresEnv?: unknown;
}

function toStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean);
}

function toBool(value: unknown): boolean {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") return value.trim().toLowerCase() === "true";
    return false;
}

function unquote(value: string): string {
    const trimmed = value.trim();
    if (
        (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
    ) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}

function parseYamlValue(raw: string): string | boolean | string[] {
    const trimmed = raw.trim();
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        const inner = trimmed.slice(1, -1).trim();
        if (!inner) return [];
        return inner.split(",").map((item) => unquote(item)).filter(Boolean);
    }
    return unquote(trimmed);
}

/**
 * Splits leading YAML frontmatter (`--- ... ---`) from a Markdown document.
 */
export function splitFrontmatter(content: string): { meta: RawSkillManifest; body: string; hasFrontmatter: boolean } {
    const normalized = content.replace(/\r\n/g, "\n");
    if (!normalized.startsWith("---\n")) {
        return { meta: {}, body: content, hasFrontmatter: false };
    }

    const lines = normalized.slice(4).split("\n");
    const metaLines: string[] = [];
    let bodyStartIdx = -1;

    for (let i = 0; i < lines.length; i++) {
        if (lines[i]?.trim() === "---") {
            bodyStartIdx = i + 1;
            break;
        }
        metaLines.push(lines[i] ?? "");
    }

    if (bodyStartIdx === -1) {
        return { meta: {}, body: content, hasFrontmatter: false };
    }

    const meta: Record<string, unknown> = {};
    for (const line of metaLines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const sep = trimmed.indexOf(":");
        if (sep === -1) continue;
        const key = trimmed.slice(0, sep).trim();
        const rawVal = trimmed.slice(sep + 1).trim();
        if (!key) continue;
        meta[key] = parseYamlValue(rawVal);
    }

    return {
        meta: meta as RawSkillManifest,
        body: lines.slice(bodyStartIdx).join("\n").trim(),
        hasFrontmatter: true,
    };
}

function normalizeMetadata(raw: RawSkillManifest, fallbackDirName: string): SkillMetadata {
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : fallbackDirName;
    const version = typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : "0.0.1";
    const description = typeof raw.description === "string" ? raw.description.trim() : "";
    const author = typeof raw.author === "string" ? raw.author.trim() : "";
    const always = toBool(raw.always);
    const requiresBins = toStringArray(raw.requires_bins ?? raw.requiresBins);
    const requiresEnv = toStringArray(raw.requires_env ?? raw.requiresEnv);

    return {
        name,
        version,
        description,
        author,
        always,
        requiresBins,
        requiresEnv,
    };
}

function checkRequirements(meta: SkillMetadata): { available: boolean; missingDeps: string[] } {
    const missingDeps: string[] = [];

    for (const bin of meta.requiresBins) {
        if (!Bun.which(bin)) {
            missingDeps.push(`bin:${bin}`);
        }
    }

    for (const envName of meta.requiresEnv) {
        const val = Bun.env[envName] ?? process.env[envName];
        if (!val) {
            missingDeps.push(`env:${envName}`);
        }
    }

    return {
        available: missingDeps.length === 0,
        missingDeps,
    };
}

function isSkillDir(dir: string): boolean {
    return (
        existsSync(path.join(dir, "SKILL.toml")) ||
        existsSync(path.join(dir, "skill.json")) ||
        existsSync(path.join(dir, "SKILL.md"))
    );
}

/**
 * Resolves a relative file path strictly inside `skillDir` to prevent path traversal.
 */
export function resolveSafeSkillPath(skillDir: string, relPath: string): string | null {
    const trimmed = relPath.trim();
    if (!trimmed || path.isAbsolute(trimmed)) {
        return null;
    }

    const absBase = path.resolve(skillDir);
    const absTarget = path.resolve(absBase, trimmed);
    const baseWithSep = absBase.endsWith(path.sep) ? absBase : `${absBase}${path.sep}`;

    if (absTarget !== absBase && !absTarget.startsWith(baseWithSep)) {
        return null;
    }

    return absTarget;
}

/**
 * Loads a single skill directory supporting SKILL.toml, skill.json, and SKILL.md (with YAML frontmatter).
 */
export function loadSkill(dir: string): Skill | null {
    const absDir = path.resolve(dir);
    const tomlPath = path.join(absDir, "SKILL.toml");
    const jsonPath = path.join(absDir, "skill.json");
    const mdPath = path.join(absDir, "SKILL.md");

    let rawMeta: RawSkillManifest = {};
    let hasMeta = false;
    let instructions = "";

    // 1. Try SKILL.toml
    if (existsSync(tomlPath)) {
        try {
            const parsed = Bun.TOML.parse(readFileSync(tomlPath, "utf-8")) as Record<string, unknown>;
            const nested = parsed.skill;
            if (nested && typeof nested === "object" && !Array.isArray(nested)) {
                rawMeta = nested as RawSkillManifest;
                hasMeta = true;
            } else if (typeof parsed.name === "string" && parsed.name.trim()) {
                rawMeta = parsed as RawSkillManifest;
                hasMeta = true;
            }
        } catch (err) {
            console.warn(`[Skills] Failed to parse SKILL.toml at ${tomlPath}:`, err);
        }
    }

    // 2. Try skill.json
    if (!hasMeta && existsSync(jsonPath)) {
        try {
            const parsed = JSON.parse(readFileSync(jsonPath, "utf-8")) as RawSkillManifest;
            if (parsed && typeof parsed === "object") {
                rawMeta = parsed;
                hasMeta = true;
            }
        } catch (err) {
            console.warn(`[Skills] Failed to parse skill.json at ${jsonPath}:`, err);
        }
    }

    // 3. Read SKILL.md (with optional YAML frontmatter)
    if (existsSync(mdPath)) {
        try {
            const mdText = readFileSync(mdPath, "utf-8");
            if (!hasMeta) {
                const { meta, body, hasFrontmatter } = splitFrontmatter(mdText);
                if (hasFrontmatter) {
                    rawMeta = meta;
                    hasMeta = true;
                    instructions = body;
                } else {
                    instructions = mdText.trim();
                }
            } else {
                const { body, hasFrontmatter } = splitFrontmatter(mdText);
                instructions = hasFrontmatter ? body : mdText.trim();
            }
        } catch (err) {
            console.warn(`[Skills] Failed to read SKILL.md at ${mdPath}:`, err);
        }
    } else if (!hasMeta) {
        return null;
    }

    const meta = normalizeMetadata(rawMeta, path.basename(absDir));
    const { available, missingDeps } = checkRequirements(meta);

    return {
        ...meta,
        instructions,
        available,
        missingDeps,
        path: absDir,
    };
}

/**
 * Scans `baseDir` for skills (supports both `skills/<name>/` and nested `skills/<category>/<name>/`).
 */
export function listSkills(baseDir = "./skills"): Skill[] {
    const absBase = path.resolve(baseDir);
    if (!existsSync(absBase)) {
        return [];
    }

    let entries: string[];
    try {
        entries = readdirSync(absBase).sort();
    } catch (err) {
        console.warn(`[Skills] Failed to read skills directory ${absBase}:`, err);
        return [];
    }

    const skills: Skill[] = [];
    for (const entryName of entries) {
        const subPath = path.join(absBase, entryName);
        try {
            if (!statSync(subPath).isDirectory()) continue;
        } catch {
            continue;
        }

        if (isSkillDir(subPath)) {
            const sk = loadSkill(subPath);
            if (sk) skills.push(sk);
            continue;
        }

        // Support 1-level category subdirectories
        try {
            const subEntries = readdirSync(subPath).sort();
            for (const subEntry of subEntries) {
                const nestedPath = path.join(subPath, subEntry);
                try {
                    if (!statSync(nestedPath).isDirectory()) continue;
                } catch {
                    continue;
                }
                if (isSkillDir(nestedPath)) {
                    const sk = loadSkill(nestedPath);
                    if (sk) skills.push(sk);
                }
            }
        } catch (err) {
            console.warn(`[Skills] Failed to read category directory ${subPath}:`, err);
        }
    }

    return skills;
}

/**
 * Finds an active (available) skill by exact name and reads a file within its directory.
 */
export function readSkillFile(
    skillName: string,
    fileName = "SKILL.md",
    baseDir = "./skills",
): { ok: true; skill: Skill; fileName: string; content: string } | { ok: false; error: string } {
    const trimmedName = skillName.trim();
    if (!trimmedName) {
        return { ok: false, error: "Invalid skill name" };
    }

    const skills = listSkills(baseDir);
    const skill = skills.find((s) => s.name === trimmedName);
    if (!skill) {
        return { ok: false, error: `Skill '${trimmedName}' not found` };
    }
    if (!skill.available) {
        return {
            ok: false,
            error: `Skill '${trimmedName}' is unavailable (missing dependencies: ${skill.missingDeps.join(", ")})`,
        };
    }

    const targetFile = fileName.trim() || "SKILL.md";
    const resolved = resolveSafeSkillPath(skill.path, targetFile);
    if (!resolved) {
        return { ok: false, error: "Invalid file path" };
    }

    if (!existsSync(resolved) || statSync(resolved).isDirectory()) {
        return { ok: false, error: `File '${targetFile}' not found in skill '${trimmedName}'` };
    }

    const content = readFileSync(resolved, "utf-8");
    return {
        ok: true,
        skill,
        fileName: targetFile,
        content,
    };
}

/**
 * Builds an XML skills section for the system prompt:
 * - `always` skills are injected in full under `<always_skills>`
 * - non-always available skills are listed as a lightweight index under `<available_skills>`
 */
export function buildSkillsPrompt(skills: Skill[]): string {
    const availableSkills = skills.filter((s) => s.available);
    if (availableSkills.length === 0) {
        return "";
    }

    const alwaysSkills = availableSkills.filter((s) => s.always && s.instructions);
    const onDemandSkills = availableSkills.filter((s) => !s.always);
    const blocks: string[] = [];

    if (alwaysSkills.length > 0) {
        const items = alwaysSkills
            .map((s) => `<skill name="${s.name}">\n${s.instructions}\n</skill>`)
            .join("\n");
        blocks.push(`<always_skills>\n${items}\n</always_skills>`);
    }

    if (onDemandSkills.length > 0) {
        const items = onDemandSkills
            .map((s) => `- ${s.name}: ${s.description || s.name}`)
            .join("\n");
        blocks.push(
            [
                "<available_skills>",
                "以下是可用的本機技能目錄。當使用者請求符合某個技能的適用情境時，請先呼叫 readSkill 工具（傳入 skillName）讀取完整技能說明後再回覆：",
                items,
                "</available_skills>",
            ].join("\n"),
        );
    }

    return blocks.join("\n\n");
}
