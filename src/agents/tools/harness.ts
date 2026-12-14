import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { isDatabaseConnected } from "../../databases/connection";
import { getMcpServerStatuses, type McpServerStatus } from "./mcp";

/**
 * Creates a read-only, privacy-filtered snapshot of the AI runtime for the agent.
 */
export function toolHarness(
    getTools: () => ToolSet | Record<string, unknown>,
    isDatabaseReady: () => boolean = isDatabaseConnected,
    getStatuses: () => McpServerStatus[] = getMcpServerStatuses,
) {
    return tool({
        description:
            "Read the current AI model configuration and service availability for accurate system-aware responses. Includes only the inference provider hostname, never credentials, full provider endpoints, or individual external server details. This is read-only and does not change conversation history or system state.",
        inputSchema: z.object({}),
        execute: async () => {
            const textModel = Bun.env.OPENAI_MODEL?.trim() || null;
            const baseUrl = Bun.env.OPENAI_BASE_URL?.trim();
            const inferenceProviderHostname = baseUrl ? new URL(baseUrl).hostname : null;
            const statuses = getStatuses().filter((status) => status.enabled);

            return JSON.stringify({
                ai: {
                    textModel,
                    visionModel: Bun.env.OPENAI_VISION_MODEL?.trim() || textModel,
                    inferenceProviderHostname,
                    reasoningEffort: Bun.env.OPENAI_REASONING_EFFORT?.trim() || null,
                    contextLimitTokens: Number(Bun.env.MODEL_CONTEXT_LIMIT) || 131_072,
                    maxOutputTokens: Number(Bun.env.MODEL_MAX_OUTPUT) || 8_192,
                    maxToolSteps: Number(Bun.env.AGENT_MAX_STEPS) || 10,
                },
                runtime: {
                    databaseConnected: isDatabaseReady(),
                    availableToolCount: Object.keys(getTools()).length,
                    externalMcpServers: {
                        configured: statuses.length,
                        connected: statuses.filter((status) => status.connected).length,
                    },
                },
            });
        },
    });
}
