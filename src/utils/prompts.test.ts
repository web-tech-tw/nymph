import { describe, expect, it } from "bun:test";
import {
    parseAnthropicThinking,
    buildAnthropicProviderOptions,
    applyPromptCaching,
    formatUserProfileTag,
    formatUserProfileContext,
    formatImageMessageTag,
    formatReplyBreadcrumb,
    formatReplyToTag,
    formatEphemeralContext,
    ANTHROPIC_CACHE_CONTROL,
} from "./prompts";
import type { ModelMessage } from "ai";

describe("Anthropic Thinking & Provider Options Utilities", () => {
    describe("parseAnthropicThinking", () => {
        it("should return undefined for empty or undefined inputs", () => {
            expect(parseAnthropicThinking()).toBeUndefined();
            expect(parseAnthropicThinking("")).toBeUndefined();
            expect(parseAnthropicThinking("   ")).toBeUndefined();
        });

        it("should parse valid JSON string correctly for enabled thinking", () => {
            const jsonStr = JSON.stringify({ type: "enabled", budgetTokens: 2048 });
            const result = parseAnthropicThinking(jsonStr);
            expect(result).toEqual({ type: "enabled", budgetTokens: 2048 });
        });

        it("should parse valid JSON string for adaptive thinking", () => {
            const jsonStr = JSON.stringify({ type: "adaptive" });
            const result = parseAnthropicThinking(jsonStr);
            expect(result).toEqual({ type: "adaptive" });
        });

        it("should pass through object input directly", () => {
            const obj = { type: "enabled", budgetTokens: 4096 };
            expect(parseAnthropicThinking(obj)).toEqual(obj);
        });

        it("should return undefined and warn on invalid JSON string", () => {
            const invalidStr = "{ not-a-valid-json }";
            expect(parseAnthropicThinking(invalidStr)).toBeUndefined();
        });

        it("should return undefined if parsed JSON is not an object", () => {
            expect(parseAnthropicThinking("123")).toBeUndefined();
            expect(parseAnthropicThinking("\"just a string\"")).toBeUndefined();
        });
    });

    describe("buildAnthropicProviderOptions", () => {
        it("should return undefined when no options are provided", () => {
            expect(buildAnthropicProviderOptions()).toBeUndefined();
            expect(buildAnthropicProviderOptions({})).toBeUndefined();
        });

        it("should build options with cacheControl only", () => {
            const result = buildAnthropicProviderOptions({ cacheControl: true });
            expect(result).toEqual({
                anthropic: {
                    cacheControl: { type: "ephemeral" },
                },
            });
        });

        it("should build options with thinking JSON string", () => {
            const result = buildAnthropicProviderOptions({
                thinking: "{\"type\": \"enabled\", \"budgetTokens\": 2048}",
            });
            expect(result).toEqual({
                anthropic: {
                    thinking: { type: "enabled", budgetTokens: 2048 },
                },
            });
        });

        it("should build options with both thinking and cacheControl", () => {
            const result = buildAnthropicProviderOptions({
                thinking: { type: "adaptive" },
                cacheControl: true,
            });
            expect(result).toEqual({
                anthropic: {
                    cacheControl: { type: "ephemeral" },
                    thinking: { type: "adaptive" },
                },
            });
        });
    });

    describe("applyPromptCaching", () => {
        it("should return empty array for empty history", () => {
            expect(applyPromptCaching([])).toEqual([]);
        });

        it("should attach ephemeral cache breakpoint to the last message only", () => {
            const messages: ModelMessage[] = [
                { role: "user", content: "msg1" },
                { role: "assistant", content: "msg2" },
                { role: "user", content: "msg3" },
            ];

            const result = applyPromptCaching(messages);
            expect(result).toHaveLength(3);
            expect(result[0]?.providerOptions).toBeUndefined();
            expect(result[1]?.providerOptions).toBeUndefined();
            expect(result[2]?.providerOptions).toEqual(ANTHROPIC_CACHE_CONTROL);
        });
    });

    describe("formatUserProfileTag & formatUserProfileContext", () => {
        it("should return empty tag when sender is missing or empty", () => {
            expect(formatUserProfileTag()).toBe("");
            expect(formatUserProfileTag(null)).toBe("");
            expect(formatUserProfileTag({})).toBe("");
            expect(formatUserProfileContext("Hello")).toBe("Hello");
            expect(formatUserProfileContext("Hello", null)).toBe("Hello");
        });

        it("should format user profile tag with id and nickname", () => {
            const tag = formatUserProfileTag({ id: "user_123", nickname: "Alice" });
            expect(tag).toBe("<user_profile id=\"user_123\" nickname=\"Alice\" />");
        });

        it("should append user profile tag to message content", () => {
            const context = formatUserProfileContext("Hello world", { id: "user_123", nickname: "Alice" });
            expect(context).toBe("Hello world\n<user_profile id=\"user_123\" nickname=\"Alice\" />");
        });

        it("should handle partial profile with id only or nickname only", () => {
            expect(formatUserProfileTag({ id: "user_123" })).toBe("<user_profile id=\"user_123\" nickname=\"\" />");
            expect(formatUserProfileTag({ nickname: "Bob" })).toBe("<user_profile id=\"\" nickname=\"Bob\" />");
        });
    });

    describe("formatImageMessageTag", () => {
        it("should format image message XML tag with id", () => {
            const tag = formatImageMessageTag("6OXbPlS60-Zpo1eZdwPAW");
            expect(tag).toBe("<image id=\"6OXbPlS60-Zpo1eZdwPAW\">User sent an image.</image>");
        });
    });

    describe("formatReplyBreadcrumb", () => {
        it("should format a short breadcrumb with quoted preview", () => {
            expect(formatReplyBreadcrumb("Alice", "hello there")).toBe("回覆 Alice: \"hello there\"");
        });

        it("should truncate long content and add ellipsis", () => {
            const long = "x".repeat(200);
            const breadcrumb = formatReplyBreadcrumb("Alice", long);
            expect(breadcrumb).toBe(`回覆 Alice: "${"x".repeat(60)}…"`);
        });

        it("should collapse newlines into single spaces", () => {
            expect(formatReplyBreadcrumb("Alice", "line1\nline2\t tab")).toBe("回覆 Alice: \"line1 line2 tab\"");
        });

        it("should mark empty content explicitly", () => {
            expect(formatReplyBreadcrumb("Alice", "")).toBe("回覆 Alice: (無文字內容)");
            expect(formatReplyBreadcrumb("Alice", "   ")).toBe("回覆 Alice: (無文字內容)");
        });
    });

    describe("formatReplyToTag", () => {
        it("should wrap full content in a referenced_message tag", () => {
            expect(formatReplyToTag({ author: "Alice", content: "full text" })).toBe(
                "<referenced_message author=\"Alice\">full text</referenced_message>",
            );
        });

        it("should cap content at 500 characters", () => {
            const tag = formatReplyToTag({ author: "Bob", content: "y".repeat(600) });
            expect(tag).toBe(`<referenced_message author="Bob">${"y".repeat(500)}</referenced_message>`);
        });

        it("should trim surrounding whitespace", () => {
            expect(formatReplyToTag({ author: "Bob", content: "  padded  " })).toBe(
                "<referenced_message author=\"Bob\">padded</referenced_message>",
            );
        });
    });

    describe("formatEphemeralContext", () => {
        it("should return empty string when context is empty or undefined", () => {
            expect(formatEphemeralContext()).toBe("");
            expect(formatEphemeralContext({})).toBe("");
        });

        it("should format channel metadata, attachments, recent messages, and linked messages", () => {
            const output = formatEphemeralContext({
                channelName: "backend",
                threadName: "redis-oom",
                threadTags: "ops, cache",
                attachmentsSummary: "err.log (text/plain, https://cdn.example/err.log)",
                recentMessages: "[10:01] Alice: OOM again",
                linkedMessages: "[09:50] Bob: see config",
            });

            expect(output).toContain("<channel_context channel=\"backend\" thread=\"redis-oom\" tags=\"ops, cache\" />");
            expect(output).toContain("<attachments>err.log (text/plain, https://cdn.example/err.log)</attachments>");
            expect(output).toContain("<recent_channel_messages>\n[10:01] Alice: OOM again\n</recent_channel_messages>");
            expect(output).toContain("<linked_messages>\n[09:50] Bob: see config\n</linked_messages>");
        });
    });
});


