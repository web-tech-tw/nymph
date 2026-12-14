import { describe, test, expect, mock } from "bun:test";
import { LineProvider, stripLineGroupMention } from "./line";
import type { ChatContext } from "../types/provider";

function createMockClient() {
    const sentPayloads: Array<{ replyToken: string; messages: Array<Record<string, unknown>> }> = [];
    const replyMessage = mock(async (req: { replyToken: string; messages: Array<Record<string, unknown>> }) => {
        sentPayloads.push(req);
        return {};
    });
    const pushMessage = mock(async () => ({}));
    const showLoadingAnimation = mock(async () => ({}));
    const getProfile = mock(async () => ({ displayName: "TestUser" }));

    return {
        sentPayloads,
        replyMessage,
        pushMessage,
        showLoadingAnimation,
        client: {
            replyMessage,
            pushMessage,
            showLoadingAnimation,
            getProfile,
        } as unknown as Parameters<LineProvider["setClient"]>[0],
    };
}

describe("LineProvider", () => {
    test("stripLineGroupMention matches mention.mentionees (isSelf) and supported commands only", () => {
        expect(
            stripLineGroupMention("@Nymph hello", {
                mentionees: [{ type: "user", index: 0, length: 6, isSelf: true }],
            }),
        ).toEqual({ matched: true, content: "hello" });
        expect(
            stripLineGroupMention("hi @Nymph, how are you?", {
                mentionees: [{ type: "user", index: 3, length: 6, isSelf: true }],
            }),
        ).toEqual({ matched: true, content: "hi , how are you?" });
        expect(
            stripLineGroupMention("@OtherUser hello", {
                mentionees: [{ type: "user", index: 0, length: 10, isSelf: false }],
            }),
        ).toEqual({ matched: false, content: "@OtherUser hello" });
        expect(stripLineGroupMention("@Nymph hello")).toEqual({ matched: false, content: "@Nymph hello" });
        expect(stripLineGroupMention("寧芙，你好")).toEqual({ matched: false, content: "寧芙，你好" });
        expect(stripLineGroupMention("/help")).toEqual({ matched: true, content: "/help" });
        expect(stripLineGroupMention("/etc/nginx/nginx.conf")).toEqual({
            matched: false,
            content: "/etc/nginx/nginx.conf",
        });
        expect(stripLineGroupMention("unrelated chat")).toEqual({ matched: false, content: "unrelated chat" });
    });

    test("requires mention by default in LINE group chats and respects LINE_GROUP_REQUIRE_MENTION=false", async () => {
        const prev = Bun.env.LINE_GROUP_REQUIRE_MENTION;
        delete Bun.env.LINE_GROUP_REQUIRE_MENTION;

        try {
            const mockApi = createMockClient();
            const provider = new LineProvider({ token: "test-token", secret: "" });
            provider.setClient(mockApi.client);

            const received: string[] = [];
            provider.onMessage(async (ctx) => {
                received.push(ctx.content);
                await ctx.reply("ok");
            });

            // Unmentioned group message is ignored by default
            await provider.handleWebhookPayload(
                JSON.stringify({
                    events: [
                        {
                            type: "message",
                            webhookEventId: "evt-grp-1",
                            replyToken: "tok-grp-1",
                            source: { type: "group", groupId: "G1", userId: "U1" },
                            message: { type: "text", id: "m-grp-1", text: "都十幾年了" },
                        },
                    ],
                }),
                null,
                { awaitCompletion: true },
            );
            expect(received).toEqual([]);

            // Mentioned group message via mention.mentionees is processed
            await provider.handleWebhookPayload(
                JSON.stringify({
                    events: [
                        {
                            type: "message",
                            webhookEventId: "evt-grp-2",
                            replyToken: "tok-grp-2",
                            source: { type: "group", groupId: "G1", userId: "U1" },
                            message: {
                                type: "text",
                                id: "m-grp-2",
                                text: "@Nymph 你好",
                                mention: {
                                    mentionees: [{ type: "user", index: 0, length: 6, isSelf: true }],
                                },
                            },
                        },
                    ],
                }),
                null,
                { awaitCompletion: true },
            );
            expect(received).toEqual(["你好"]);

            // Opt-out via LINE_GROUP_REQUIRE_MENTION="false"
            Bun.env.LINE_GROUP_REQUIRE_MENTION = "false";
            await provider.handleWebhookPayload(
                JSON.stringify({
                    events: [
                        {
                            type: "message",
                            webhookEventId: "evt-grp-3",
                            replyToken: "tok-grp-3",
                            source: { type: "group", groupId: "G1", userId: "U1" },
                            message: { type: "text", id: "m-grp-3", text: "hi all" },
                        },
                    ],
                }),
                null,
                { awaitCompletion: true },
            );
            expect(received).toEqual(["你好", "hi all"]);
        } finally {
            if (prev === undefined) {
                delete Bun.env.LINE_GROUP_REQUIRE_MENTION;
            } else {
                Bun.env.LINE_GROUP_REQUIRE_MENTION = prev;
            }
        }
    });

    test("uses replyMessage exclusively, deduplicates webhookEventId, and sets deadlines", async () => {
        const mockApi = createMockClient();
        const provider = new LineProvider({ token: "test-token", secret: "" });
        provider.setClient(mockApi.client);

        const captured: { ctx?: ChatContext } = {};
        provider.onMessage(async (ctx) => {
            captured.ctx = ctx;
            await ctx.reply("response", { quickReplies: ["Follow up 1", "Follow up 2"] });
        });

        const payload = JSON.stringify({
            events: [
                {
                    type: "message",
                    webhookEventId: "evt-1",
                    replyToken: "tok-1",
                    source: { type: "user", userId: "U1" },
                    message: { type: "text", id: "m1", text: "hi" },
                },
            ],
        });

        const res = await provider.handleWebhookPayload(payload, null, { awaitCompletion: true });
        expect(res.success).toBe(true);
        expect(captured.ctx?.sender.nickname).toBe("TestUser");
        expect(captured.ctx?.softDeadlineMs).toBeGreaterThan(0);
        expect(captured.ctx?.hardDeadlineMs).toBeGreaterThan(captured.ctx!.softDeadlineMs!);

        expect(mockApi.replyMessage).toHaveBeenCalledTimes(1);
        expect(mockApi.pushMessage).toHaveBeenCalledTimes(0);
        expect(mockApi.sentPayloads[0]?.replyToken).toBe("tok-1");
        expect(mockApi.sentPayloads[0]?.messages[0]?.quickReply).toBeDefined();

        // Duplicate delivery must be ignored
        await provider.handleWebhookPayload(payload, null, { awaitCompletion: true });
        expect(mockApi.replyMessage).toHaveBeenCalledTimes(1);
    });

    test("renders arXiv reply as Flex Message with Quick Reply", async () => {
        const mockApi = createMockClient();
        const provider = new LineProvider({ token: "test-token", secret: "" });
        provider.setClient(mockApi.client);

        provider.onMessage(async (ctx) => {
            await ctx.reply(
                "<arxiv_reply><title>Paper</title><url>https://arxiv.org/abs/2501.00001</url><summary>Summary.</summary><comment>Note.</comment></arxiv_reply>",
            );
        });

        const payload = JSON.stringify({
            events: [
                {
                    type: "message",
                    webhookEventId: "evt-arxiv",
                    replyToken: "tok-arxiv",
                    source: { type: "user", userId: "U2" },
                    message: { type: "text", id: "m2", text: "https://arxiv.org/abs/2501.00001" },
                },
            ],
        });

        await provider.handleWebhookPayload(payload, null, { awaitCompletion: true });
        expect(mockApi.pushMessage).toHaveBeenCalledTimes(0);
        expect(mockApi.sentPayloads[0]?.messages[0]?.type).toBe("flex");
        expect(mockApi.sentPayloads[0]?.messages[0]?.quickReply).toBeDefined();
    });

    test("dispatches supported commands via onCommand", async () => {
        const mockApi = createMockClient();
        const provider = new LineProvider({ token: "test-token", secret: "" });
        provider.setClient(mockApi.client);

        let receivedCmd = "";
        provider.onCommand(async (cmd, _args, ctx) => {
            receivedCmd = cmd;
            await ctx.reply("ok", { helpCard: {} });
        });

        const payload = JSON.stringify({
            events: [
                {
                    type: "message",
                    webhookEventId: "evt-help",
                    replyToken: "tok-help",
                    source: { type: "user", userId: "U3" },
                    message: { type: "text", id: "m3", text: "/help" },
                },
            ],
        });

        await provider.handleWebhookPayload(payload, null, { awaitCompletion: true });
        expect(receivedCmd).toBe("help");
        expect(mockApi.sentPayloads[0]?.messages[0]?.type).toBe("flex");
    });
});
