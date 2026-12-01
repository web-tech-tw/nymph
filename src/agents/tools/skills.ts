import { tool } from "ai";
import { z } from "zod";
import { listSkills, readSkillFile } from "../../skills/manager";

/**
 * Tool to list all discovered local skills with metadata and availability status.
 */
export function toolListSkills(baseDir = "./skills") {
    return tool({
        description:
            "List all available local skills, including their name, version, description, always flag, and availability status.",
        inputSchema: z.object({}),
        execute: async () => {
            const loaded = listSkills(baseDir);
            if (loaded.length === 0) {
                return { skills: [], message: "No skills found." };
            }

            return {
                skills: loaded.map((sk) => ({
                    name: sk.name,
                    version: sk.version,
                    description: sk.description,
                    always: sk.always,
                    available: sk.available,
                    ...(sk.missingDeps.length > 0 ? { missingDeps: sk.missingDeps } : {}),
                })),
            };
        },
    });
}

/**
 * Tool to read a skill's SKILL.md (default) or a relative resource file inside that skill directory.
 */
export function toolReadSkill(baseDir = "./skills") {
    return tool({
        description:
            "Read the full instructions (SKILL.md) or a specific resource file from an available local skill by name.",
        inputSchema: z.object({
            skillName: z.string().min(1).describe("The exact name of the skill to read."),
            fileName: z
                .string()
                .optional()
                .describe("Relative file path inside the skill directory (defaults to 'SKILL.md')."),
        }),
        execute: async ({ skillName, fileName }) => {
            const result = readSkillFile(skillName, fileName ?? "SKILL.md", baseDir);
            if (!result.ok) {
                return { success: false, error: result.error };
            }
            return {
                success: true,
                skillName: result.skill.name,
                fileName: result.fileName,
                content: result.content,
            };
        },
    });
}
