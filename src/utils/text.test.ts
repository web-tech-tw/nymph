import { describe, expect, test } from "bun:test";
import {
    camelToSnakeCase,
    snakeToCamelCase,
    sliceContent,
    sanitizeChatReply,
    estimateTokens,
    truncateText,
    truncateToolResult,
    normalizeAndTruncateMcpResult,
    buildMessageChunks,
    formatRecentChannelMessages,
    extractDiscordMessageLinks,
} from "./text";

describe("Text Utilities", () => {
    describe("camelToSnakeCase", () => {
        test("converts camelCase to snake_case correctly", () => {
            expect(camelToSnakeCase("allowedTools")).toBe("allowed_tools");
            expect(camelToSnakeCase("maxRetries")).toBe("max_retries");
            expect(camelToSnakeCase("startupTimeout")).toBe("startup_timeout");
            expect(camelToSnakeCase("simple")).toBe("simple");
        });
    });

    describe("snakeToCamelCase", () => {
        test("converts snake_case to camelCase correctly", () => {
            expect(snakeToCamelCase("allowed_tools")).toBe("allowedTools");
            expect(snakeToCamelCase("disallowed_tools")).toBe("disallowedTools");
            expect(snakeToCamelCase("max_retries")).toBe("maxRetries");
            expect(snakeToCamelCase("retry_delay")).toBe("retryDelay");
            expect(snakeToCamelCase("startup_timeout")).toBe("startupTimeout");
            expect(snakeToCamelCase("simple")).toBe("simple");
        });

        test("converts kebab-case to camelCase correctly", () => {
            expect(snakeToCamelCase("allowed-tools")).toBe("allowedTools");
        });
    });

    describe("sliceContent", () => {
        test("returns empty array for empty string", () => {
            expect(sliceContent("")).toEqual([]);
        });

        test("returns single item if within limit", () => {
            expect(sliceContent("hello world", 100)).toEqual(["hello world"]);
        });

        test("closes and reopens Markdown fenced code blocks across chunks", () => {
            const input = [
                "說明文字",
                "```python",
                "line_1 = 'alpha'",
                "line_2 = 'bravo'",
                "line_3 = 'charlie'",
                "line_4 = 'delta'",
                "```",
                "結尾文字",
            ].join("\n");

            const chunks = sliceContent(input, 55);
            expect(chunks.length).toBeGreaterThanOrEqual(2);
            for (const chunk of chunks) {
                expect(chunk.length).toBeLessThanOrEqual(55);
                const fences = chunk.match(/^```/gm) ?? [];
                expect(fences.length % 2).toBe(0);
            }
            expect(chunks[0]).toContain("```python");
            expect(chunks[1]?.startsWith("```python\n")).toBe(true);
            expect(chunks.at(-1)?.endsWith("結尾文字")).toBe(true);
        });
    });

    describe("sanitizeChatReply", () => {
        test("returns empty string for empty input", () => {
            expect(sanitizeChatReply("")).toBe("");
        });

        test("replaces <br>, <br/>, <br /> with newlines", () => {
            expect(sanitizeChatReply("line1<br>line2<br/>line3<br />line4")).toBe("line1\nline2\nline3\nline4");
        });

        test("removes retrieval citation markers like 【1†L1-L5】", () => {
            expect(sanitizeChatReply("This is sourced【1†L1-L5】 and also here【2†source】.")).toBe("This is sourced and also here.");
        });

        test("handles combination of br tags and citation markers", () => {
            const raw = "• Feature 1<br>• Feature 2【1†L1-L3】<br/>• Feature 3";
            expect(sanitizeChatReply(raw)).toBe("• Feature 1\n• Feature 2\n• Feature 3");
        });
    });

    describe("estimateTokens", () => {
        test("returns 0 for empty string", () => {
            expect(estimateTokens("")).toBe(0);
        });

        test("estimates token count correctly (~4 chars per token)", () => {
            expect(estimateTokens("abcd")).toBe(2);
            expect(estimateTokens("a".repeat(400))).toBe(101);
        });
    });

    describe("truncateText", () => {
        test("returns short text unchanged", () => {
            expect(truncateText("hello world", 100)).toBe("hello world");
        });

        test("truncates text exceeding maxTokens and appends note", () => {
            const long = "a".repeat(500);
            const truncated = truncateText(long, 50); // 50 tokens = 200 chars
            expect(truncated.length).toBeLessThan(long.length);
            expect(truncated.startsWith("a".repeat(200))).toBe(true);
            expect(truncated).toContain("[輸出已省略");
        });
    });

    describe("normalizeAndTruncateMcpResult", () => {
        test("normalizes null and undefined to empty content object", () => {
            const resNull = normalizeAndTruncateMcpResult(null);
            expect(typeof resNull).toBe("object");
            expect("content" in resNull).toBe(true);
            expect(resNull.content[0]?.text).toBe("");

            const resUndef = normalizeAndTruncateMcpResult(undefined);
            expect(typeof resUndef).toBe("object");
            expect("content" in resUndef).toBe(true);
        });

        test("wraps raw strings into valid MCP content object without type regression", () => {
            const raw = "hello raw output";
            const res = normalizeAndTruncateMcpResult(raw, 100);
            expect(typeof res).toBe("object");
            expect("content" in res).toBe(true);
            expect(Array.isArray(res.content)).toBe(true);
            expect(res.content[0]?.text).toBe("hello raw output");
        });

        test("wraps numbers and primitives into valid MCP content object", () => {
            const res = normalizeAndTruncateMcpResult(12345, 100);
            expect(typeof res).toBe("object");
            expect("content" in res).toBe(true);
            expect(res.content[0]?.text).toBe("12345");
        });

        test("preserves existing MCP CallToolResult structure and truncates inner text", () => {
            const mcpObj = {
                content: [
                    { type: "text", text: "a".repeat(1000) },
                    { type: "image", data: "base64..." },
                ],
                isError: false,
            };
            const res = normalizeAndTruncateMcpResult(mcpObj, 50); // 200 chars limit
            expect(typeof res).toBe("object");
            expect("content" in res).toBe(true);
            expect(res.isError).toBe(false);
            expect(res.content.length).toBe(2);
            expect(res.content[0]?.text).toContain("[輸出已省略");
            expect(res.content[1]?.type).toBe("image");
        });
    });

    describe("truncateToolResult", () => {
        test("always returns an object with content array for MCP compatibility", () => {
            const long = "x".repeat(1000);
            const res = truncateToolResult(long, 100) as { content: Array<{ text: string }> };
            expect(typeof res).toBe("object");
            expect("content" in res).toBe(true);
            expect(Array.isArray(res.content)).toBe(true);
            expect(res.content[0]?.text.length).toBeLessThan(1000);
        });
    });

    describe("buildMessageChunks", () => {
        test("prefers paragraph and code block boundaries within maxLength", () => {
            const text = "Paragraph one.\n\n```ts\nconst a = 1;\n```\n\nParagraph two.";
            const chunks = buildMessageChunks(text, 35);
            expect(chunks.length).toBe(3);
            expect(chunks[0]).toBe("Paragraph one.");
            expect(chunks[1]).toBe("```ts\nconst a = 1;\n```");
            expect(chunks[2]).toBe("Paragraph two.");
        });

        test("falls back to balanced code fence slicing for oversized code blocks", () => {
            const bigCode = `\`\`\`ts\n${Array.from({ length: 10 }, (_, i) => `const x${i} = ${i};`).join("\n")}\n\`\`\``;
            const chunks = buildMessageChunks(bigCode, 60);
            expect(chunks.length).toBeGreaterThan(1);
            for (const chunk of chunks) {
                expect(chunk.length).toBeLessThanOrEqual(60);
                expect(chunk.startsWith("```ts\n")).toBe(true);
                expect(chunk.endsWith("\n```")).toBe(true);
            }
        });
    });

    describe("formatRecentChannelMessages", () => {
        test("sorts chronologically, tags self messages, and keeps newest within budget", () => {
            const formatted = formatRecentChannelMessages([
                {
                    authorName: "Nymph",
                    isSelf: true,
                    content: "checking",
                    timestampMs: Date.UTC(2026, 11, 2, 10, 2),
                },
                {
                    authorName: "Alice",
                    content: "redis down",
                    timestampMs: Date.UTC(2026, 11, 2, 10, 1),
                    attachments: ["err.log"],
                },
            ], 3000);

            expect(formatted).toBe(
                "[10:01] Alice: redis down [attachments: err.log]\n" +
                "[10:02] Nymph (you): checking",
            );

            const tight = formatRecentChannelMessages([
                { authorName: "Alice", content: "older message 123456", timestampMs: 1000 },
                { authorName: "Bob", content: "latest", timestampMs: 2000 },
            ], 25);
            expect(tight).toBe("[00:00] Bob: latest");
        });
    });

    describe("extractDiscordMessageLinks", () => {
        test("extracts deduplicated Discord links across subdomains up to maxLinks", () => {
            const input = [
                "https://discord.com/channels/1/2/3",
                "https://ptb.discord.com/channels/1/2/3",
                "https://canary.discordapp.com/channels/1/4/5",
                "https://discord.com/channels/1/6/7",
                "https://discord.com/channels/1/8/9",
            ].join(" ");

            expect(extractDiscordMessageLinks(input, 3)).toEqual([
                { guildId: "1", channelId: "2", messageId: "3" },
                { guildId: "1", channelId: "4", messageId: "5" },
                { guildId: "1", channelId: "6", messageId: "7" },
            ]);
        });
    });
});


