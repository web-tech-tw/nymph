import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    listSkills,
    readSkillFile,
    buildSkillsPrompt,
    resolveSafeSkillPath,
} from "./manager";
import { toolListSkills, toolReadSkill } from "../agents/tools/skills";

describe("Skills Loader", () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = mkdtempSync(path.join(tmpdir(), "nymph-skills-test-"));
    });

    afterEach(() => {
        rmSync(tempDir, { recursive: true, force: true });
    });

    it("loads SKILL.md with YAML frontmatter, SKILL.toml, skill.json, and 1-level category dirs", () => {
        // 1. Standard SKILL.md with YAML frontmatter
        const mdDir = path.join(tempDir, "alpha");
        mkdirSync(mdDir, { recursive: true });
        writeFileSync(
            path.join(mdDir, "SKILL.md"),
            [
                "---",
                "name: alpha-skill",
                "version: 1.2.0",
                "description: Alpha helper skill",
                "always: false",
                "---",
                "# Alpha Instructions",
                "Follow alpha steps.",
            ].join("\n"),
        );

        // 2. SKILL.toml with [skill] table + always=true
        const tomlDir = path.join(tempDir, "beta");
        mkdirSync(tomlDir, { recursive: true });
        writeFileSync(
            path.join(tomlDir, "SKILL.toml"),
            [
                "[skill]",
                "name = \"beta-always\"",
                "version = \"2.0.0\"",
                "description = \"Always loaded skill\"",
                "always = true",
            ].join("\n"),
        );
        writeFileSync(path.join(tomlDir, "SKILL.md"), "Always follow beta.");

        // 3. Nested category skill with skill.json
        const nestedDir = path.join(tempDir, "category-a", "gamma");
        mkdirSync(nestedDir, { recursive: true });
        writeFileSync(
            path.join(nestedDir, "skill.json"),
            JSON.stringify({
                name: "gamma-nested",
                version: "0.5.0",
                description: "Nested JSON skill",
            }),
        );
        writeFileSync(path.join(nestedDir, "SKILL.md"), "Gamma body");

        const loaded = listSkills(tempDir);
        const names = loaded.map((s) => s.name);
        expect(names).toEqual(["alpha-skill", "beta-always", "gamma-nested"]);

        const alpha = loaded.find((s) => s.name === "alpha-skill")!;
        expect(alpha.version).toBe("1.2.0");
        expect(alpha.description).toBe("Alpha helper skill");
        expect(alpha.instructions).toContain("# Alpha Instructions");
        expect(alpha.instructions).not.toContain("version: 1.2.0");

        const prompt = buildSkillsPrompt(loaded);
        expect(prompt).toContain("<always_skills>");
        expect(prompt).toContain("Always follow beta.");
        expect(prompt).toContain("<available_skills>");
        expect(prompt).toContain("alpha-skill: Alpha helper skill");
        expect(prompt).toContain("gamma-nested: Nested JSON skill");
        expect(prompt).not.toContain("beta-always: Always loaded skill");
    });

    it("checks requires_bins and requires_env and hides unavailable skills from prompt", () => {
        const missingDir = path.join(tempDir, "missing-deps");
        mkdirSync(missingDir, { recursive: true });
        writeFileSync(
            path.join(missingDir, "SKILL.toml"),
            [
                "[skill]",
                "name = \"needs-missing\"",
                "description = \"Requires missing bin and env\"",
                "requires_bins = [\"nonexistent_binary_xyz_999\"]",
                "requires_env = [\"NONEXISTENT_ENV_XYZ_999\"]",
            ].join("\n"),
        );
        writeFileSync(path.join(missingDir, "SKILL.md"), "Should not be available.");

        const loaded = listSkills(tempDir);
        expect(loaded.length).toBe(1);
        expect(loaded[0]?.available).toBe(false);
        expect(loaded[0]?.missingDeps).toEqual([
            "bin:nonexistent_binary_xyz_999",
            "env:NONEXISTENT_ENV_XYZ_999",
        ]);
        expect(buildSkillsPrompt(loaded)).toBe("");

        const readRes = readSkillFile("needs-missing", "SKILL.md", tempDir);
        expect(readRes.ok).toBe(false);
    });

    it("enforces strict path traversal protection when reading skill files", async () => {
        const skillDir = path.join(tempDir, "safe-skill");
        mkdirSync(path.join(skillDir, "references"), { recursive: true });
        writeFileSync(
            path.join(skillDir, "SKILL.md"),
            "---\nname: safe-skill\ndescription: Safe skill\n---\nMain guide",
        );
        writeFileSync(path.join(skillDir, "references", "extra.md"), "Extra reference");
        writeFileSync(path.join(tempDir, "secret.txt"), "TOP_SECRET");

        expect(resolveSafeSkillPath(skillDir, "../secret.txt")).toBeNull();
        expect(resolveSafeSkillPath(skillDir, "/etc/passwd")).toBeNull();
        expect(resolveSafeSkillPath(skillDir, "references/extra.md")).not.toBeNull();

        const listTool = toolListSkills(tempDir);
        const listResult = await listTool.execute!({}, { toolCallId: "1", messages: [], context: {} });
        expect((listResult as { skills: Array<{ name: string }> }).skills[0]?.name).toBe("safe-skill");

        const readTool = toolReadSkill(tempDir);
        const okRes = (await readTool.execute!(
            { skillName: "safe-skill", fileName: "references/extra.md" },
            { toolCallId: "2", messages: [], context: {} },
        )) as { success: boolean; content?: string };
        expect(okRes.success).toBe(true);
        expect(okRes.content).toBe("Extra reference");

        const traversalRes = (await readTool.execute!(
            { skillName: "safe-skill", fileName: "../secret.txt" },
            { toolCallId: "3", messages: [], context: {} },
        )) as { success: boolean; error?: string };
        expect(traversalRes.success).toBe(false);
        expect(traversalRes.error).toContain("Invalid file path");
    });

    it("loads the built-in nymph-usage skill from ./skills", () => {
        const loaded = listSkills("./skills");
        const guide = loaded.find((s) => s.name === "nymph-usage");
        expect(guide).toBeDefined();
        expect(guide?.available).toBe(true);
        expect(guide?.instructions).toContain("https://web-tech.tw/nymph/mcp");
        expect(guide?.instructions).toContain("OAuth 2.1");
    });

    it("loads the built-in political-pr skill from ./skills", () => {
        const loaded = listSkills("./skills");
        const skill = loaded.find((s) => s.name === "political-pr");
        expect(skill).toBeDefined();
        expect(skill?.available).toBe(true);
        expect(skill?.always).toBe(false);
        expect(skill?.description).toContain("外交辭令");
        expect(skill?.instructions).toContain("穩健官腔");

        const prompt = buildSkillsPrompt(loaded);
        expect(prompt).toContain("political-pr:");
    });
});
