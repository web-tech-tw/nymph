import mongoose, { Schema } from "mongoose";
import type { ModelMessage } from "ai";
import type { UserProfile, MessageContentType } from "../../types/provider";
import { isDatabaseConnected } from "../connection";
import { formatUserProfileContext, formatImageMessageTag } from "../../utils/prompts";

export interface IToolCallRecord {
    toolName: string;
    toolCallId?: string;
    args?: Record<string, unknown>;
}

export interface IChatMessage {
    sessionId: string;
    role: ModelMessage["role"];
    type: MessageContentType;
    content: string;
    toolCalls?: IToolCallRecord[];
    sender?: {
        id?: string;
        nickname?: string;
    };
    createdAt?: Date;
}

const ChatMessageSchema = new Schema<IChatMessage>(
    {
        sessionId: { type: String, required: true, index: true },
        role: { type: String, required: true, enum: ["user", "assistant", "system", "tool"] },
        type: { type: String, required: true, enum: ["text", "image"] },
        content: { type: String, required: true },
        toolCalls: {
            type: [
                {
                    toolName: { type: String, required: true },
                    toolCallId: { type: String },
                    args: { type: Schema.Types.Mixed },
                },
            ],
            default: undefined,
        },
        sender: {
            id: { type: String },
            nickname: { type: String },
        },
    },
    {
        timestamps: { createdAt: true, updatedAt: false },
    },
);

ChatMessageSchema.index({ sessionId: 1, createdAt: 1 });

export const ChatMessageModel: mongoose.Model<IChatMessage> =
    (mongoose.models.ChatMessage as mongoose.Model<IChatMessage>) ||
    mongoose.model<IChatMessage>("ChatMessage", ChatMessageSchema);

const DEFAULT_WINDOW_MAX_MESSAGES = 40;
const DEFAULT_WINDOW_KEEP_MESSAGES = 20;
const MAX_TRACKED_SESSIONS = 1000;

const sessionWindowAnchors = new Map<string, string>();

function resolveHistoryWindowConfig(): { maxMessages: number; keepMessages: number } {
    const rawMax = Number(Bun.env.CONTEXT_WINDOW_MAX_MESSAGES);
    const rawKeep = Number(Bun.env.CONTEXT_WINDOW_KEEP_MESSAGES);
    const maxMessages = Number.isFinite(rawMax) && rawMax >= 2 ? Math.floor(rawMax) : DEFAULT_WINDOW_MAX_MESSAGES;
    const defaultKeep = Math.min(DEFAULT_WINDOW_KEEP_MESSAGES, maxMessages);
    const keepMessages =
        Number.isFinite(rawKeep) && rawKeep >= 1
            ? Math.min(Math.floor(rawKeep), maxMessages)
            : defaultKeep;
    return { maxMessages, keepMessages };
}

function touchAnchor(anchors: Map<string, string>, sessionId: string, anchorId: string): void {
    anchors.delete(sessionId);
    anchors.set(sessionId, anchorId);
    if (anchors.size > MAX_TRACKED_SESSIONS) {
        const oldestKey = anchors.keys().next().value;
        if (oldestKey !== undefined) {
            anchors.delete(oldestKey);
        }
    }
}

/**
 * Applies a hysteresis sliding window over oldest-first session messages so the
 * history prefix remains stable across turns (preserving KV prefix caches) until
 * the window exceeds `maxMessages`, at which point it advances once to `keepMessages`.
 */
export function applyHysteresisWindow<T extends { _id?: unknown }>(
    sessionId: string,
    docsOldestFirst: T[],
    options?: {
        maxMessages?: number;
        keepMessages?: number;
        anchors?: Map<string, string>;
    },
): T[] {
    if (docsOldestFirst.length === 0) {
        return [];
    }

    const defaults = resolveHistoryWindowConfig();
    const maxMessages = options?.maxMessages ?? defaults.maxMessages;
    const keepMessages = Math.min(options?.keepMessages ?? defaults.keepMessages, maxMessages);
    const anchors = options?.anchors ?? sessionWindowAnchors;

    const existingAnchor = anchors.get(sessionId);
    const anchorIdx = existingAnchor
        ? docsOldestFirst.findIndex((doc) => doc._id != null && String(doc._id) === existingAnchor)
        : -1;

    if (anchorIdx !== -1) {
        const windowDocs = docsOldestFirst.slice(anchorIdx);
        if (windowDocs.length <= maxMessages) {
            touchAnchor(anchors, sessionId, existingAnchor!);
            return windowDocs;
        }
    }

    const sliced = docsOldestFirst.length > keepMessages
        ? docsOldestFirst.slice(-keepMessages)
        : docsOldestFirst;

    const firstId = sliced[0]?._id;
    if (firstId != null) {
        touchAnchor(anchors, sessionId, String(firstId));
    }
    return sliced;
}

export async function getHistoryMessages(sessionId: string, limit?: number): Promise<ModelMessage[]> {
    if (!isDatabaseConnected()) {
        return [];
    }

    try {
        const useFixedLimit = typeof limit === "number" && limit > 0;
        const { maxMessages, keepMessages } = resolveHistoryWindowConfig();
        const fetchLimit = useFixedLimit ? limit : maxMessages + 1;

        const docs = await ChatMessageModel.find({
            sessionId,
            role: { $in: ["user", "assistant"] },
        })
            .sort({ createdAt: -1 })
            .limit(fetchLimit)
            .lean();

        const reversed = docs.reverse();
        const windowed = useFixedLimit
            ? reversed
            : applyHysteresisWindow(sessionId, reversed, { maxMessages, keepMessages });

        return windowed.map((doc) => {
            let content = doc.type === "image" ? formatImageMessageTag(doc.content) : doc.content;
            if (doc.role === "user") {
                content = formatUserProfileContext(content, doc.sender);
            }
            return {
                role: doc.role,
                content,
            } as ModelMessage;
        });
    } catch (error) {
        console.error("[Database] Failed to get chat history:", error);
        return [];
    }
}

export async function saveChatMessage(params: {
    sessionId: string;
    role: ModelMessage["role"];
    type: MessageContentType;
    content: string;
    toolCalls?: IToolCallRecord[];
    sender?: UserProfile;
}): Promise<void> {
    if (!isDatabaseConnected()) {
        return;
    }

    try {
        await ChatMessageModel.create({
            sessionId: params.sessionId,
            role: params.role,
            type: params.type,
            content: params.content,
            toolCalls: params.toolCalls?.length ? params.toolCalls : undefined,
            sender: params.sender
                ? {
                    id: params.sender.id,
                    nickname: params.sender.nickname,
                }
                : undefined,
        });
    } catch (error) {
        console.error("[Database] Failed to save chat message:", error);
    }
}

export interface SearchChatHistoryQueryOptions {
    query?: string;
    role?: "all" | "user" | "assistant" | string;
    sessionId?: string;
    limit?: number;
}

export interface ChatHistorySearchResult {
    total: number;
    returned?: number;
    messages: Array<{
        turn?: number;
        role: string;
        content: string;
        sessionId?: string;
        createdAt?: string;
        sender?: { id?: string; nickname?: string };
    }>;
    message?: string;
}

export async function searchChatHistoryMessages(
    options: SearchChatHistoryQueryOptions = {},
): Promise<ChatHistorySearchResult> {
    if (!isDatabaseConnected()) {
        return {
            total: 0,
            messages: [],
            message: "No conversation history available.",
        };
    }

    try {
        const { query = "", role = "all", sessionId, limit = 10 } = options;
        const sessionFilter: Record<string, unknown> = {};
        if (sessionId && sessionId.trim()) {
            sessionFilter.sessionId = sessionId.trim();
        }

        const totalInScope = await ChatMessageModel.countDocuments(sessionFilter);
        if (totalInScope === 0) {
            return {
                total: 0,
                messages: [],
                message: "No conversation history available.",
            };
        }

        const filter: Record<string, unknown> = { ...sessionFilter };
        const roleLower = (role || "all").trim().toLowerCase();
        if (roleLower === "user" || roleLower === "assistant") {
            filter.role = roleLower;
        } else {
            filter.role = { $in: ["user", "assistant"] };
        }

        const queryTrimmed = query.trim();
        if (queryTrimmed) {
            const escaped = queryTrimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            filter.content = { $regex: escaped, $options: "i" };
        }

        const effectiveLimit = Math.max(1, Math.min(limit, 50));
        const totalMatches = await ChatMessageModel.countDocuments(filter);

        if (totalMatches === 0) {
            return {
                total: 0,
                messages: [],
                message: queryTrimmed
                    ? `No messages matching query '${queryTrimmed}' were found.`
                    : "No matching messages found.",
            };
        }

        const docs = await ChatMessageModel.find(filter)
            .sort({ createdAt: -1 })
            .limit(effectiveLimit)
            .lean();

        const reversed = docs.reverse();
        const matches = reversed.map((doc, idx) => ({
            turn: idx + 1,
            role: doc.role,
            content: doc.type === "image" ? formatImageMessageTag(doc.content) : doc.content,
            sessionId: doc.sessionId,
            createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : undefined,
            sender: doc.sender?.nickname || doc.sender?.id ? doc.sender : undefined,
        }));

        return {
            total: totalMatches,
            returned: matches.length,
            messages: matches,
        };
    } catch (error) {
        console.error("[Database] Failed to search chat history:", error);
        return {
            total: 0,
            messages: [],
            message: "Failed to search chat history due to a database error.",
        };
    }
}
