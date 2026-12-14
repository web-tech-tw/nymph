import { describe, expect, it } from "bun:test";
import { toolHarness } from "./harness";
import type { McpServerStatus } from "./mcp";

type AnyAsyncFn = (input: unknown) => Promise<string>;

describe("harness", () => {
    it("returns current runtime info without credentials or per-server details", async () => {
        const previousEnv = {
            OPENAI_MODEL: Bun.env.OPENAI_MODEL,
            OPENAI_VISION_MODEL: Bun.env.OPENAI_VISION_MODEL,
            OPENAI_REASONING_EFFORT: Bun.env.OPENAI_REASONING_EFFORT,
            MODEL_CONTEXT_LIMIT: Bun.env.MODEL_CONTEXT_LIMIT,
            MODEL_MAX_OUTPUT: Bun.env.MODEL_MAX_OUTPUT,
            AGENT_MAX_STEPS: Bun.env.AGENT_MAX_STEPS,
            OPENAI_API_KEY: Bun.env.OPENAI_API_KEY,
            OPENAI_BASE_URL: Bun.env.OPENAI_BASE_URL,
        };
        Object.assign(Bun.env, {
            OPENAI_MODEL: "test-text-model",
            OPENAI_VISION_MODEL: "test-vision-model",
            OPENAI_REASONING_EFFORT: "medium",
            MODEL_CONTEXT_LIMIT: "64000",
            MODEL_MAX_OUTPUT: "2048",
            AGENT_MAX_STEPS: "7",
            OPENAI_API_KEY: "test-secret",
            OPENAI_BASE_URL: "https://url-user:url-password@api.example.com:8443/v1",
        });

        const statuses: McpServerStatus[] = [
            {
                name: "connected-private-server",
                transport: "http",
                url: "https://private.example/mcp",
                enabled: true,
                required: false,
                connected: true,
                toolCount: 3,
                discoveredCount: 3,
                tools: ["private_tool"],
            },
            {
                name: "disabled-private-server",
                transport: "stdio",
                command: "private-command",
                enabled: false,
                required: false,
                connected: false,
                toolCount: 0,
                discoveredCount: 0,
                tools: [],
            },
        ];
        const harness = toolHarness(
            () => ({ one: {}, two: {} }),
            () => true,
            () => statuses,
        );

        try {
            const result = await (harness.execute as AnyAsyncFn)({});
            const parsed = JSON.parse(result);

            expect(parsed.ai).toEqual({
                textModel: "test-text-model",
                visionModel: "test-vision-model",
                inferenceProviderHostname: "api.example.com",
                reasoningEffort: "medium",
                contextLimitTokens: 64_000,
                maxOutputTokens: 2_048,
                maxToolSteps: 7,
            });
            expect(parsed.runtime).toEqual({
                databaseConnected: true,
                availableToolCount: 2,
                externalMcpServers: {
                    configured: 1,
                    connected: 1,
                },
            });
            expect(result).not.toContain("private");
            expect(result).not.toContain("https://");
            expect(result).not.toContain("test-secret");
            expect(result).not.toContain("url-user");
            expect(result).not.toContain("url-password");
            expect(result).not.toContain("8443");
            expect(result).not.toContain("/v1");
        } finally {
            for (const [name, value] of Object.entries(previousEnv)) {
                if (value === undefined) {
                    delete Bun.env[name];
                } else {
                    Bun.env[name] = value;
                }
            }
        }
    });
});
