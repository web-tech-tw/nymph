import type { EphemeralChatContext } from "../types/provider";

/**
 * Formats a user profile XML tag from user profile metadata.
 */
export function formatUserProfileTag(
    sender?: { id?: string; nickname?: string } | null,
): string {
    if (!sender || (!sender.id && !sender.nickname)) {
        return "";
    }
    return `<user_profile id="${sender.id ?? ""}" nickname="${sender.nickname ?? ""}" />`;
}

/**
 * Formats an image XML tag for image-type messages.
 */
export function formatImageMessageTag(id: string): string {
    return `<image id="${id}">User sent an image.</image>`;
}

/**
 * Appends a user profile XML tag to the message content if sender metadata is available.
 */
export function formatUserProfileContext(
    content: string,
    sender?: { id?: string; nickname?: string } | null,
): string {
    const tag = formatUserProfileTag(sender);
    return tag ? `${content}\n${tag}` : content;
}

/** Max length of the persistent reply breadcrumb preview (single line). */
const REPLY_BREADCRUMB_MAX_LENGTH = 60;

/** Max length of the full referenced message content injected into the current turn. */
const REPLY_TO_TAG_MAX_LENGTH = 500;

/**
 * Formats a short one-line breadcrumb identifying the message being replied to.
 * This snippet is persisted with the message content, so it must stay small.
 */
export function formatReplyBreadcrumb(author: string, content: string): string {
    const preview = content.replace(/\s+/g, " ").trim().slice(0, REPLY_BREADCRUMB_MAX_LENGTH);
    const suffix = preview.length < content.replace(/\s+/g, " ").trim().length ? "…" : "";
    const quote = preview ? `"${preview}${suffix}"` : "(無文字內容)";
    return `回覆 ${author}: ${quote}`;
}

/**
 * Formats a referenced-message XML tag carrying the full (length-capped) content.
 * Only attached to the current turn's prompt, never stored in chat history.
 */
export function formatReplyToTag(replyTo: { author: string; content: string }): string {
    const content = replyTo.content.trim().slice(0, REPLY_TO_TAG_MAX_LENGTH);
    return `<referenced_message author="${replyTo.author}">${content}</referenced_message>`;
}

/**
 * Formats turn-scoped ambient/environmental context as XML blocks.
 * Injected into the current turn's prompt only; never persisted to chat history.
 */
export function formatEphemeralContext(ctx?: EphemeralChatContext): string {
    if (!ctx) return "";

    const blocks: string[] = [];

    const metaAttrs: string[] = [];
    if (ctx.channelName) metaAttrs.push(`channel="${ctx.channelName}"`);
    if (ctx.threadName) metaAttrs.push(`thread="${ctx.threadName}"`);
    if (ctx.threadTags) metaAttrs.push(`tags="${ctx.threadTags}"`);
    if (metaAttrs.length > 0) {
        blocks.push(`<channel_context ${metaAttrs.join(" ")} />`);
    }

    if (ctx.attachmentsSummary) {
        blocks.push(`<attachments>${ctx.attachmentsSummary}</attachments>`);
    }

    if (ctx.recentMessages) {
        blocks.push(`<recent_channel_messages>\n${ctx.recentMessages}\n</recent_channel_messages>`);
    }

    if (ctx.linkedMessages) {
        blocks.push(`<linked_messages>\n${ctx.linkedMessages}\n</linked_messages>`);
    }

    return blocks.join("\n");
}
