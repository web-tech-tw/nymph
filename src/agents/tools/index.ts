import type { ToolSet } from "ai";
import { toolCurrentDateTime } from "./current-datetime";
import { toolKnowledgeDocs } from "./knowledge-docs";
import { toolSearchChatHistory } from "./search-chat-history";
import { toolReadReceivedImage } from "./read-received-image";
import { toolHackerNews } from "./hacker-news";
import { toolCodeExecution } from "./code-execution";
import { toolListSkills, toolReadSkill } from "./skills";
import { toolHarness } from "./harness";
import { loadMcpTools, closeMcpClients, getMcpServerStatuses, getMcpServerStatus, type McpServerStatus } from "./mcp";
import {
    toolDiscoverTools,
    toolGetToolInfo,
    toolInspectMcpServers,
    extractSchemaDetails,
} from "./tool-perception";

export {
    toolCurrentDateTime,
    toolKnowledgeDocs,
    toolSearchChatHistory,
    toolReadReceivedImage,
    toolHackerNews,
    toolCodeExecution,
    toolListSkills,
    toolReadSkill,
    toolHarness,
    toolDiscoverTools,
    toolGetToolInfo,
    toolInspectMcpServers,
    extractSchemaDetails,
    loadMcpTools,
    closeMcpClients,
    getMcpServerStatuses,
    getMcpServerStatus,
    type McpServerStatus,
};

let activeToolRegistry: ToolSet = {};

/**
 * Returns the currently active registry of all tools.
 * When sessionId is provided, binds searchChatHistory strictly to that session
 * to prevent cross-room history leakage.
 */
export function getActiveToolRegistry(sessionId?: string): ToolSet {
    if (!sessionId) {
        return activeToolRegistry;
    }
    return {
        ...activeToolRegistry,
        searchChatHistory: toolSearchChatHistory(undefined, sessionId),
    };
}

export const defaultTools: ToolSet = {
    currentDateTime: toolCurrentDateTime(),
    knowledgeDocs: toolKnowledgeDocs(),
    searchChatHistory: toolSearchChatHistory(),
    readReceivedImage: toolReadReceivedImage(),
    hackerNews: toolHackerNews(),
    codeExecution: toolCodeExecution(),
    listSkills: toolListSkills(),
    readSkill: toolReadSkill(),
    harness: toolHarness(() => activeToolRegistry),
    discoverTools: toolDiscoverTools(() => activeToolRegistry),
    getToolInfo: toolGetToolInfo(() => activeToolRegistry),
    inspectMcpServers: toolInspectMcpServers(),
};

/**
 * Load default built-in tools merged with configured MCP server tools and perception meta-tools.
 */
export async function getAllTools(
    mcpConfigs?: Parameters<typeof loadMcpTools>[0],
    mcpFilePath?: string,
): Promise<ToolSet> {
    const mcpTools = await loadMcpTools(mcpConfigs, mcpFilePath);

    const tools: ToolSet = {
        currentDateTime: toolCurrentDateTime(),
        knowledgeDocs: toolKnowledgeDocs(),
        searchChatHistory: toolSearchChatHistory(),
        readReceivedImage: toolReadReceivedImage(),
        hackerNews: toolHackerNews(),
        listSkills: toolListSkills(),
        readSkill: toolReadSkill(),
        harness: toolHarness(() => activeToolRegistry),
        discoverTools: toolDiscoverTools(() => activeToolRegistry),
        getToolInfo: toolGetToolInfo(() => activeToolRegistry),
        inspectMcpServers: toolInspectMcpServers(),
        ...mcpTools,
    };

    activeToolRegistry = tools;
    return tools;
}

