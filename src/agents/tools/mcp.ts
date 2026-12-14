import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import type { ToolSet } from "ai";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { snakeToCamelCase, normalizeAndTruncateMcpResult } from "../../utils/text";

export interface McpHttpTransportConfig {
    type: "http" | "sse";
    url: string;
    headers?: Record<string, string>;
}

export interface McpStdioTransportConfig {
    type: "stdio";
    command: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
}

export type McpTransportConfig = McpHttpTransportConfig | McpStdioTransportConfig;

export interface McpServerConfig {
    name: string;
    enabled?: boolean;
    required?: boolean;
    transport: McpTransportConfig;
    allowedTools?: string[];
    disallowedTools?: string[];
    maxRetries?: number;
    retryDelay?: number;
    startupTimeout?: number;
    requestTimeout?: number;
}

export interface McpServerStatus {
    name: string;
    transport: "http" | "sse" | "stdio";
    url?: string;
    command?: string;
    enabled: boolean;
    required: boolean;
    connected: boolean;
    toolCount: number;
    discoveredCount: number;
    tools: string[];
    error?: string;
}

const activeMcpClients: MCPClient[] = [];
const mcpServerStatuses: Map<string, McpServerStatus> = new Map();

/**
 * Returns the status of all configured/loaded MCP servers.
 */
export function getMcpServerStatuses(): McpServerStatus[] {
    return Array.from(mcpServerStatuses.values());
}

/**
 * Returns the status of a specific MCP server by name.
 */
export function getMcpServerStatus(serverName: string): McpServerStatus | undefined {
    const target = serverName.trim().toLowerCase();
    for (const [name, status] of mcpServerStatuses.entries()) {
        if (name.toLowerCase() === target) {
            return status;
        }
    }
    return undefined;
}

/**
 * Reads and parses MCP server configurations strictly from a TOML file.
 */
export async function getMcpServerConfigsFromFile(filePath = Bun.env.MCP_CONFIG_PATH || "./mcp.toml"): Promise<McpServerConfig[]> {

    const file = Bun.file(filePath);
    const exists = await file.exists();

    if (!exists) {
        return [];
    }

    try {
        const content = await file.text();
        const parsed = Bun.TOML.parse(content);
        const parsedObj = parsed as Record<string, unknown>;
        const configs: McpServerConfig[] = [];

        const serversSource = parsedObj.mcp_servers || parsedObj.mcpServers || parsedObj.mcp || parsedObj;

        if (Array.isArray(serversSource)) {
            for (const item of serversSource) {
                if (item && typeof item === "object") {
                    configs.push(parseRawServerConfig(item.name || "unnamed", item as Record<string, unknown>));
                }
            }
        } else if (serversSource && typeof serversSource === "object") {
            for (const [serverName, serverDef] of Object.entries(serversSource)) {
                if (!serverDef || typeof serverDef !== "object") {
                    continue;
                }
                configs.push(parseRawServerConfig(serverName, serverDef as Record<string, unknown>));
            }
        }

        return configs;
    } catch (error) {
        console.error(`[MCP] Failed to read or parse '${filePath}':`, error);
        return [];
    }
}

function normalizeDefKeys(rawDef: Record<string, unknown>): Record<string, unknown> {
    const toCamel = (k: string) => (k.includes("_") || k.includes("-") ? snakeToCamelCase(k) : k);
    const normalized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawDef)) {
        const camelKey = toCamel(key);
        if (camelKey === "transport" && value && typeof value === "object" && !Array.isArray(value)) {
            const normalizedTransport: Record<string, unknown> = {};
            for (const [tKey, tVal] of Object.entries(value as Record<string, unknown>)) {
                normalizedTransport[toCamel(tKey)] = tVal;
            }
            normalized[camelKey] = normalizedTransport;
        } else {
            normalized[camelKey] = value;
        }
    }
    return normalized;
}

function parseRawServerConfig(serverName: string, rawDef: Record<string, unknown>): McpServerConfig {
    const def = normalizeDefKeys(rawDef);

    const enabled = def.enabled !== false;
    const required = def.required === true;
    const maxRetries = typeof def.maxRetries === "number" ? def.maxRetries : 2;
    const retryDelay = typeof def.retryDelay === "number" ? def.retryDelay : 1.5;
    const startupTimeout = typeof def.startupTimeout === "number" ? def.startupTimeout : undefined;
    const requestTimeout = typeof def.requestTimeout === "number" ? def.requestTimeout : undefined;

    const allowedTools = Array.isArray(def.allowedTools)
        ? def.allowedTools.filter((item): item is string => typeof item === "string")
        : undefined;

    const disallowedTools = Array.isArray(def.disallowedTools)
        ? def.disallowedTools.filter((item): item is string => typeof item === "string")
        : undefined;

    let transport: McpTransportConfig;

    if (def.transport && typeof def.transport === "object") {
        transport = def.transport as McpTransportConfig;
    } else if (typeof def.url === "string") {
        const transportType = def.type === "sse" ? "sse" : "http";
        transport = {
            type: transportType,
            url: def.url,
            headers: def.headers as Record<string, string> | undefined,
        };
    } else {
        transport = {
            type: "stdio",
            command: typeof def.command === "string" ? def.command : "node",
            args: Array.isArray(def.args) ? (def.args as string[]) : undefined,
            cwd: typeof def.cwd === "string" ? def.cwd : undefined,
            env: def.env as Record<string, string> | undefined,
        };
    }

    return {
        name: serverName,
        enabled,
        required,
        transport,
        allowedTools,
        disallowedTools,
        maxRetries,
        retryDelay,
        startupTimeout,
        requestTimeout,
    };
}

function withTimeout<T>(promise: Promise<T>, ms: number, errorMsg: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(errorMsg));
        }, ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
        if (timer) {
            clearTimeout(timer);
        }
    });
}

/**
 * Connect to a single MCP server with retry logic and exponential backoff.
 */
async function connectServerWithRetry(config: McpServerConfig): Promise<ToolSet> {
    const serverName = config.name;

    const transportType = config.transport.type;
    const url = "url" in config.transport ? config.transport.url : undefined;
    const command = "command" in config.transport ? config.transport.command : undefined;

    if (config.enabled === false) {
        console.info(`[MCP] Server '${serverName}' is disabled in configuration. Skipping.`);
        mcpServerStatuses.set(serverName, {
            name: serverName,
            transport: transportType,
            url,
            command,
            enabled: false,
            required: config.required === true,
            connected: false,
            toolCount: 0,
            discoveredCount: 0,
            tools: [],
        });
        return {};
    }

    const maxRetries = Math.max(0, config.maxRetries ?? 2);
    const attempts = maxRetries + 1;
    const baseDelayMs = Math.max(100, (config.retryDelay ?? 1.5) * 1000);
    const timeoutSec = config.startupTimeout ?? 10;
    const timeoutMs = Math.max(500, timeoutSec * 1000);

    let lastError: Error | unknown = null;

    for (let attempt = 0; attempt < attempts; attempt++) {
        let client: MCPClient | undefined;
        try {
            console.info(`[MCP] Connecting to server '${serverName}' (attempt ${attempt + 1}/${attempts}, timeout ${timeoutSec}s)...`);

            const connectPromise = (async () => {
                let mcpClient: MCPClient;
                if (config.transport.type === "http" || config.transport.type === "sse") {
                    mcpClient = await createMCPClient({
                        transport: {
                            type: config.transport.type,
                            url: config.transport.url,
                            headers: config.transport.headers,
                        },
                    });
                } else if (config.transport.type === "stdio") {
                    const stdioTransport = new StdioClientTransport({
                        command: config.transport.command,
                        args: config.transport.args,
                        cwd: config.transport.cwd,
                        env: config.transport.env,
                    });
                    mcpClient = await createMCPClient({
                        transport: stdioTransport,
                    });
                } else {
                    throw new Error("Unsupported transport type.");
                }

                client = mcpClient;
                const tools = await mcpClient.tools();
                return { client: mcpClient, tools };
            })();

            const result = await withTimeout(
                connectPromise,
                timeoutMs,
                `Connection timed out after ${timeoutSec}s`,
            );

            client = result.client;
            const tools = result.tools;
            const toolCount = Object.keys(tools).length;

            activeMcpClients.push(client);

            const allowedTools = config.allowedTools;
            const disallowedTools = config.disallowedTools;

            const allowedSet = Array.isArray(allowedTools) && allowedTools.length > 0
                ? new Set(allowedTools)
                : null;
            const disallowedSet = Array.isArray(disallowedTools) && disallowedTools.length > 0
                ? new Set(disallowedTools)
                : null;

            const scopedTools: ToolSet = {};
            for (const [toolName, toolObj] of Object.entries(tools)) {
                if (allowedSet && !allowedSet.has(toolName)) {
                    continue;
                }
                if (disallowedSet && disallowedSet.has(toolName)) {
                    continue;
                }
                const key = `${serverName}_${toolName}`;
                const rawTool = toolObj as unknown as {
                    execute?: (args: unknown, options?: { toolCallId?: string }) => Promise<unknown>;
                    toModelOutput?: (options: { output: unknown }) => unknown;
                };

                const origExecute = typeof rawTool.execute === "function" ? rawTool.execute.bind(rawTool) : undefined;
                const origToModelOutput = typeof rawTool.toModelOutput === "function" ? rawTool.toModelOutput.bind(rawTool) : undefined;

                const wrappedTool = {
                    ...toolObj,
                    ...(origExecute
                        ? {
                            execute: async (args: unknown, options?: { toolCallId?: string }) => {
                                try {
                                    const result = await origExecute(args, options);
                                    return normalizeAndTruncateMcpResult(result, 4000);
                                } catch (error) {
                                    console.error(
                                        `[MCP Tool Error] Server/Tool "${key}" failed (toolCallId: ${options?.toolCallId ?? "unknown"}):`,
                                        error,
                                    );
                                    throw error;
                                }
                            },
                        }
                        : {}),
                    ...(origToModelOutput
                        ? {
                            // Defensive wrapper against upstream @ai-sdk/mcp bug where !('content' in result)
                            // throws TypeError when output is a primitive.
                            toModelOutput: (options: { output: unknown }) => {
                                const safeOutput =
                                    options.output != null && typeof options.output === "object"
                                        ? options.output
                                        : normalizeAndTruncateMcpResult(options.output, 4000);
                                return origToModelOutput({ output: safeOutput });
                            },
                        }
                        : {}),
                };

                scopedTools[key] = wrappedTool as ToolSet[string];
            }

            const scopedCount = Object.keys(scopedTools).length;
            console.info(`[MCP] Server '${serverName}' connected successfully with ${scopedCount} tool(s) (total discovered: ${toolCount}).`);

            mcpServerStatuses.set(serverName, {
                name: serverName,
                transport: transportType,
                url,
                command,
                enabled: true,
                required: config.required === true,
                connected: true,
                toolCount: scopedCount,
                discoveredCount: toolCount,
                tools: Object.keys(scopedTools),
            });

            return scopedTools;
        } catch (error) {
            lastError = error;
            if (client) {
                try {
                    await client.close();
                } catch {
                    // ignore cleanup error on failure
                }
            }

            const errorMsg = error instanceof Error ? error.message : String(error);

            if (attempt < attempts - 1) {
                const delayMs = baseDelayMs * Math.pow(2, attempt);
                console.warn(
                    `[MCP] Failed to connect to MCP server '${serverName}' (attempt ${attempt + 1}/${attempts}): ${errorMsg}. Retrying in ${(delayMs / 1000).toFixed(1)}s...`,
                );
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
        }
    }

    const finalErrorMsg = lastError instanceof Error ? lastError.message : String(lastError);

    mcpServerStatuses.set(serverName, {
        name: serverName,
        transport: transportType,
        url,
        command,
        enabled: true,
        required: config.required === true,
        connected: false,
        toolCount: 0,
        discoveredCount: 0,
        tools: [],
        error: finalErrorMsg,
    });

    if (config.required) {
        console.error(`[MCP] Error: Required MCP server '${serverName}' failed to connect after ${attempts} attempt(s): ${finalErrorMsg}`);
        throw lastError;
    }

    console.warn(
        `[MCP] Warning: Optional MCP server '${serverName}' failed to connect after ${attempts} attempt(s): ${finalErrorMsg}. Skipping server to allow graceful startup.`,
    );

    return {};
}

/**
 * Initialize all configured MCP clients from TOML file and return a combined Record of tools.
 */
export async function loadMcpTools(
    configs?: McpServerConfig[],
    filePath = Bun.env.MCP_CONFIG_PATH || "./mcp.toml",
): Promise<ToolSet> {

    const serverConfigs = configs ?? (await getMcpServerConfigsFromFile(filePath));
    const combinedTools: ToolSet = {};

    if (serverConfigs.length === 0) {
        return combinedTools;
    }

    console.info(`[MCP] Initializing ${serverConfigs.length} MCP server client(s) from ${filePath}...`);

    for (const config of serverConfigs) {
        const tools = await connectServerWithRetry(config);
        Object.assign(combinedTools, tools);
    }

    return combinedTools;
}

/**
 * Gracefully close all active MCP clients.
 */
export async function closeMcpClients(): Promise<void> {
    if (activeMcpClients.length === 0) {
        mcpServerStatuses.clear();
        return;
    }
    console.info(`[MCP] Closing ${activeMcpClients.length} active MCP client(s)...`);
    await Promise.allSettled(
        activeMcpClients.map(async (client) => {
            try {
                await client.close();
            } catch (err) {
                console.error("[MCP] Error closing MCP client:", err);
            }
        }),
    );
    activeMcpClients.length = 0;
    mcpServerStatuses.clear();
}
