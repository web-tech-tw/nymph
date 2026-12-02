import {
    Client,
    EmbedBuilder,
    GatewayIntentBits,
    Partials,
    Events,
    PresenceUpdateStatus,
    ActivityType,
    type Message,
} from "discord.js";
import { PlatformName } from "../types/provider";
import type {
    BasePlatformProvider,
    MessageCallback,
    CommandCallback,
    ChatContext
} from "../types/provider";
import type { DiscordProviderParams } from "../types/discord";

import {
    buildMessageChunks,
    extractDiscordMessageLinks,
    formatRecentChannelMessages,
    parseSlashCommand,
    type RecentChannelMessageItem,
} from "../utils/text";
import { saveReceivedImage } from "../utils/media";
import { formatReplyBreadcrumb } from "../utils/prompts";
import { extractArxivUrls, parseArxivReplyCard, type ArxivReplyCard } from "../utils/arxiv";
import { convertMarkdownTablesToDiscordLists } from "../utils/markdown-table-ast";

export { parseSlashCommand };

const TYPING_REFRESH_INTERVAL_MS = 8_000;
const RECENT_CONTEXT_BUDGET_CHARS = 3000;
const LINKED_CONTEXT_BUDGET_CHARS = 1500;
const MAX_LINKED_MESSAGES = 3;

function getRecentContextLimit(): number {
    const raw = Number(Bun.env.DISCORD_CONTEXT_MESSAGES);
    if (!Number.isFinite(raw) || raw <= 0) return 15;
    return Math.min(Math.max(Math.floor(raw), 1), 50);
}

function toContextItem(msg: Message, selfUserId?: string): RecentChannelMessageItem {
    return {
        authorName:
            msg.member?.nickname ||
            msg.member?.displayName ||
            msg.author.displayName ||
            msg.author.username,
        isSelf: Boolean(selfUserId && msg.author.id === selfUserId),
        content: msg.cleanContent || msg.content,
        timestampMs: msg.createdTimestamp,
        attachments: Array.from(msg.attachments.values()).map((att) => att.name),
    };
}

async function fetchRecentChannelContext(message: Message, selfUserId?: string): Promise<string> {
    if (!("messages" in message.channel)) return "";
    try {
        const fetched = await message.channel.messages.fetch({
            limit: getRecentContextLimit(),
            before: message.id,
        });
        if (fetched.size === 0) return "";
        const items = Array.from(fetched.values()).map((m) => toContextItem(m, selfUserId));
        return formatRecentChannelMessages(items, RECENT_CONTEXT_BUDGET_CHARS);
    } catch (error) {
        console.warn("[DiscordProvider] Failed to fetch recent channel context:", error);
        return "";
    }
}

async function fetchLinkedMessagesContext(message: Message, client: Client): Promise<string> {
    if (!message.guildId) return "";
    const links = extractDiscordMessageLinks(message.content, MAX_LINKED_MESSAGES)
        .filter((link) => link.guildId === message.guildId);
    if (links.length === 0) return "";

    const selfUserId = client.user?.id;
    const fetchedItems = await Promise.all(
        links.map(async (link) => {
            try {
                const targetChannel =
                    client.channels.cache.get(link.channelId) ??
                    (await client.channels.fetch(link.channelId));
                if (!targetChannel || !("messages" in targetChannel)) return null;
                const targetMsg = await targetChannel.messages.fetch(link.messageId);
                return toContextItem(targetMsg, selfUserId);
            } catch (error) {
                console.warn(
                    `[DiscordProvider] Failed to fetch linked message ${link.channelId}/${link.messageId}:`,
                    error,
                );
                return null;
            }
        }),
    );

    const validItems = fetchedItems.filter(
        (item): item is RecentChannelMessageItem => item !== null,
    );
    return formatRecentChannelMessages(validItems, LINKED_CONTEXT_BUDGET_CHARS);
}

/**
 * Keeps Discord's typing indicator alive while an async task runs.
 * Discord automatically expires typing indicators after ~10 seconds.
 */
export async function withTypingIndicator<T>(
    channel: { isSendable?: () => boolean; sendTyping?: () => Promise<unknown> },
    task: () => Promise<T>,
    intervalMs = TYPING_REFRESH_INTERVAL_MS,
): Promise<T> {
    const canType = typeof channel.sendTyping === "function" &&
        (typeof channel.isSendable !== "function" || channel.isSendable());

    if (!canType) {
        return await task();
    }

    const triggerTyping = () => {
        channel.sendTyping?.().catch((err) => {
            console.warn("[DiscordProvider] Failed to send typing indicator:", err);
        });
    };

    triggerTyping();
    const timer = setInterval(triggerTyping, intervalMs);

    try {
        return await task();
    } finally {
        clearInterval(timer);
    }
}

export class DiscordProvider implements BasePlatformProvider {
    readonly name: PlatformName = PlatformName.Discord;
    readonly enabled: boolean;

    #token: string;
    #presence: string;
    #client: Client | null = null;
    #messageCallbacks: MessageCallback[] = [];
    #commandCallbacks: CommandCallback[] = [];

    constructor(params: DiscordProviderParams) {
        this.#token = params.token;
        this.#presence = params.presence || "萬眾一心";
        this.enabled = this.#token !== "";
    }

    async start(): Promise<void> {
        if (!this.enabled) return;
        if (this.#client) return;

        const client = new Client({
            partials: [Partials.Channel, Partials.Message],
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.DirectMessages,
                GatewayIntentBits.MessageContent,
            ],
        });

        client.on(Events.ClientReady, () => {
            console.info(`[DiscordProvider] Logged in as ${client.user?.tag}`);
            client.user?.setPresence({
                status: PresenceUpdateStatus.Online,
                activities: [{ type: ActivityType.Playing, name: this.#presence }],
            });
        });

        client.on(Events.MessageCreate, async (message) => {
            if (message.author.bot) return;

            const isDirectMessage = !message.guild;
            const isMentioned = client.user ? message.mentions.users.has(client.user.id) : false;

            let cleanContent = message.content;
            if (client.user) {
                const mentionRegex = new RegExp(`<@!?${client.user.id}>`, "g");
                cleanContent = cleanContent.replace(mentionRegex, "").trim();
            }

            // arxiv links trigger a paper read even without an explicit mention
            const hasArxivUrl = extractArxivUrls(cleanContent).length > 0;

            // Resolve the replied-to message once so direct replies to the bot also trigger
            const referenced = message.reference?.messageId
                ? await message.fetchReference().catch(() => null)
                : null;
            const isReplyingToBot = Boolean(client.user && referenced?.author.id === client.user.id);

            if (!isDirectMessage && !isMentioned && !isReplyingToBot && !hasArxivUrl) return;

            const isImageAttachment = (att: { contentType?: string | null; name?: string | null }) =>
                Boolean(att.contentType?.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp)$/i.test(att.name || ""));

            const imageAttachments = message.attachments.filter((att) => isImageAttachment(att));
            const nonImageAttachments = message.attachments.filter((att) => !isImageAttachment(att));

            if (!cleanContent && imageAttachments.size === 0 && nonImageAttachments.size === 0) return;

            const sender = {
                id: message.author.id,
                nickname: message.member?.displayName ?? message.author.displayName ?? message.author.username,
                username: message.author.username,
            };

            const replyFn = async (text: string) => {
                await this.sendReply(message.channel.id, text, message);
            };

            // Handle built-in slash commands (e.g. /help)
            if (cleanContent && imageAttachments.size === 0 && nonImageAttachments.size === 0 && !message.reference?.messageId) {
                const parsedCmd = parseSlashCommand(cleanContent);
                if (parsedCmd && this.#commandCallbacks.length > 0) {
                    const cmdCtx: ChatContext = {
                        platformName: PlatformName.Discord,
                        roomId: message.channel.id,
                        sender,
                        type: "text",
                        content: cleanContent,
                        reply: replyFn,
                    };
                    for (const cb of this.#commandCallbacks) {
                        try {
                            await cb(parsedCmd.command, parsedCmd.args, cmdCtx);
                        } catch (error) {
                            console.error("[DiscordProvider] Error executing command callback:", error);
                        }
                    }
                    return;
                }
            }

            await withTypingIndicator(message.channel, async () => {
                let replyTo: ChatContext["replyTo"];
                if (referenced) {
                    const refAuthor =
                        referenced.member?.displayName ?? referenced.author.displayName ?? referenced.author.username;
                    // breadcrumb stays with the stored content; full text only lives for this turn
                    cleanContent = `${formatReplyBreadcrumb(refAuthor, referenced.content)}\n${cleanContent}`.trim();
                    if (referenced.author.id !== client.user?.id) {
                        replyTo = { author: refAuthor, content: referenced.content };
                    }
                } else if (message.reference?.messageId) {
                    cleanContent = `回覆（原始訊息已不存在）\n${cleanContent}`.trim();
                }

                // Build turn-scoped ambient context (never persisted to chat history)
                const ephemeralContext: NonNullable<ChatContext["ephemeralContext"]> = {};
                if ("name" in message.channel && message.channel.name) {
                    ephemeralContext.channelName = message.channel.name;
                }
                if (message.channel.isThread()) {
                    ephemeralContext.threadName = message.channel.name;
                    const parent = message.channel.parent;
                    if (parent && "availableTags" in parent && message.channel.appliedTags.length > 0) {
                        const tagNames = message.channel.appliedTags
                            .map((tagId) => parent.availableTags.find((t) => t.id === tagId)?.name)
                            .filter((name): name is string => Boolean(name));
                        if (tagNames.length > 0) {
                            ephemeralContext.threadTags = tagNames.join(", ");
                        }
                    }
                }
                if (nonImageAttachments.size > 0) {
                    ephemeralContext.attachmentsSummary = Array.from(nonImageAttachments.values())
                        .map((att) => `${att.name} (${att.contentType || "file"}, ${att.url})`)
                        .join("; ");
                }

                const [recentMessages, linkedMessages] = await Promise.all([
                    isDirectMessage ? Promise.resolve("") : fetchRecentChannelContext(message, client.user?.id),
                    fetchLinkedMessagesContext(message, client),
                ]);
                if (recentMessages) {
                    ephemeralContext.recentMessages = recentMessages;
                }
                if (linkedMessages) {
                    ephemeralContext.linkedMessages = linkedMessages;
                }

                // Download all image attachments first so text + images are sent in a single multimodal turn
                const savedImageIds: string[] = [];
                for (const [, attachment] of imageAttachments) {
                    try {
                        const res = await fetch(attachment.url);
                        if (res.ok) {
                            const buffer = await res.arrayBuffer();
                            const id = await saveReceivedImage(buffer);
                            savedImageIds.push(id);
                        }
                    } catch (error) {
                        console.error("[DiscordProvider] Error processing image attachment:", error);
                    }
                }

                const firstImageId = savedImageIds[0];
                const effectiveText = cleanContent || (nonImageAttachments.size > 0 ? "（使用者傳送了附件，沒有額外文字）" : "");
                if (!effectiveText && !firstImageId) return;

                const hasEphemeral = Object.keys(ephemeralContext).length > 0;
                const ctx: ChatContext = effectiveText
                    ? {
                        platformName: PlatformName.Discord,
                        roomId: message.channel.id,
                        sender,
                        type: "text",
                        content: effectiveText,
                        images: savedImageIds.length > 0 ? savedImageIds : undefined,
                        replyTo,
                        ephemeralContext: hasEphemeral ? ephemeralContext : undefined,
                        reply: replyFn,
                    }
                    : {
                        platformName: PlatformName.Discord,
                        roomId: message.channel.id,
                        sender,
                        type: "image",
                        content: firstImageId!,
                        images: savedImageIds.length > 1 ? savedImageIds.slice(1) : undefined,
                        replyTo,
                        ephemeralContext: hasEphemeral ? ephemeralContext : undefined,
                        reply: replyFn,
                    };

                for (const cb of this.#messageCallbacks) {
                    try {
                        await cb(ctx);
                    } catch (error) {
                        console.error("[DiscordProvider] Error executing message callback:", error);
                    }
                }
            });
        });

        this.#client = client;
        await client.login(this.#token);
    }

    async stop(): Promise<void> {
        if (this.#client) {
            await this.#client.destroy();
            this.#client = null;
        }
    }

    onMessage(cb: MessageCallback): void {
        this.#messageCallbacks.push(cb);
    }

    onCommand(cb: CommandCallback): void {
        this.#commandCallbacks.push(cb);
    }

    isReady(): boolean {
        return Boolean(this.#client?.isReady());
    }

    /**
     * Sends an agent reply: arxiv card blocks render as an embed card,
     * everything else falls back to plain text.
     */
    async sendReply(roomId: string, content: string, replyToMessage?: Message): Promise<void> {
        const card = parseArxivReplyCard(content);
        if (!card) {
            await this.sendText(roomId, content, replyToMessage);
            return;
        }
        await this.sendArxivCard(roomId, card, replyToMessage);
    }

    private async sendArxivCard(roomId: string, card: ArxivReplyCard, replyToMessage?: Message): Promise<void> {
        const embed = new EmbedBuilder()
            .setColor(0xb31b1b)
            .setTitle(card.title.slice(0, 256))
            .setURL(card.url || null)
            .setDescription(card.summary.slice(0, 4096))
            .addFields({ name: "心得", value: card.comment.slice(0, 1024) || "—" })
            .setFooter({ text: "arXiv 論文速覽" })
            .setTimestamp();

        if (replyToMessage) {
            try {
                await replyToMessage.reply({
                    embeds: [embed],
                    allowedMentions: { repliedUser: false },
                });
                return;
            } catch (err) {
                console.warn("[DiscordProvider] Failed to reply with arxiv card, falling back to channel.send:", err);
            }
        }

        const channel = await this.#client?.channels.fetch(roomId).catch((err) => {
            console.error(`[DiscordProvider] Failed to fetch channel ${roomId}:`, err);
            return null;
        });
        if (!channel?.isSendable()) {
            console.error(`[DiscordProvider] Channel ${roomId} is not sendable, falling back to text`);
            await this.sendText(roomId, card.summary);
            return;
        }

        try {
            await channel.send({ embeds: [embed] });
        } catch (err) {
            console.error(`[DiscordProvider] Failed to send arxiv card to channel ${roomId}:`, err);
        }
    }

    async sendText(roomId: string, content: string, replyToMessage?: Message): Promise<void> {
        if (!this.enabled) {
            console.warn("[DiscordProvider] Cannot send text: Provider is disabled");
            return;
        }
        if (!this.#client) {
            console.warn("[DiscordProvider] Cannot send text: Discord client is not initialized");
            return;
        }

        const formattedContent = convertMarkdownTablesToDiscordLists(content);
        const chunks = buildMessageChunks(formattedContent, 1900);
        if (chunks.length === 0) return;

        const firstChunk = chunks[0];
        let startIndex = 0;
        if (replyToMessage && firstChunk) {
            try {
                await replyToMessage.reply({
                    content: firstChunk,
                    allowedMentions: { repliedUser: false },
                });
                startIndex = 1;
            } catch (err) {
                console.warn("[DiscordProvider] Failed to reply to message, falling back to channel.send:", err);
            }
        }

        if (startIndex >= chunks.length) return;

        const channel = await this.#client.channels.fetch(roomId).catch((err) => {
            console.error(`[DiscordProvider] Failed to fetch channel ${roomId}:`, err);
            return null;
        });
        if (!channel) {
            console.error(`[DiscordProvider] Channel ${roomId} not found`);
            return;
        }
        if (!channel.isSendable()) {
            console.error(`[DiscordProvider] Channel ${roomId} is not sendable`);
            return;
        }

        for (let i = startIndex; i < chunks.length; i++) {
            const chunk = chunks[i];
            if (!chunk) continue;
            try {
                await channel.send(chunk);
            } catch (err) {
                console.error(`[DiscordProvider] Failed to send message to channel ${roomId}:`, err);
            }
        }
    }
}