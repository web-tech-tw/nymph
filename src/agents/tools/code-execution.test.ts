import { describe, expect, test } from "bun:test";
import { executeInSandbox, toolCodeExecution } from "./code-execution";

describe("codeExecution QuickJS WASM sandbox", () => {
    test("evaluates expressions, BigInt, and captures console logs", async () => {
        const res = await executeInSandbox(`
            console.log("step", 1);
            const sum = [1, 2, 3, 4].reduce((a, b) => a + b, 0);
            return { sum, big: (2n ** 100n).toString() };
        `);

        expect(res.success).toBe(true);
        expect(res.logs).toEqual(["step 1"]);
        expect(JSON.parse(res.result ?? "{}")).toEqual({
            sum: 10,
            big: "1267650600228229401496703205376",
        });
    });

    test("interrupts synchronous infinite loops within deadline", async () => {
        const started = Date.now();
        const res = await executeInSandbox("while (true) {}", 150);
        const elapsed = Date.now() - started;

        expect(res.success).toBe(false);
        expect(res.error).toContain("timed out");
        expect(elapsed).toBeLessThan(2000);
    });

    test("isolates host globals (no process, fetch, Bun, or require)", async () => {
        const res = await executeInSandbox(`
            return {
                hasProcess: typeof process !== "undefined",
                hasFetch: typeof fetch !== "undefined",
                hasBun: typeof Bun !== "undefined",
                hasRequire: typeof require !== "undefined",
            };
        `);

        expect(res.success).toBe(true);
        expect(JSON.parse(res.result ?? "{}")).toEqual({
            hasProcess: false,
            hasFetch: false,
            hasBun: false,
            hasRequire: false,
        });
    });

    test("reports runtime errors and enforces memory limit safely", async () => {
        const runtimeErr = await executeInSandbox("throw new Error('bad input');");
        expect(runtimeErr.success).toBe(false);
        expect(runtimeErr.error).toContain("bad input");

        const oomErr = await executeInSandbox("return new Uint8Array(128 * 1024 * 1024).length;", 2000);
        expect(oomErr.success).toBe(false);
        expect(oomErr.error).toBeDefined();
    });

    test("toolCodeExecution formats output and rejects empty code", async () => {
        const t = toolCodeExecution();
        const exec = t.execute as (args: { code: string; timeoutMs?: number }) => Promise<string>;

        const emptyRes = await exec({ code: "   " });
        expect(emptyRes).toContain("Error");

        const okRes = await exec({ code: "return 6 * 7;" });
        expect(okRes).toContain("Status: Success");
        expect(okRes).toContain("42");
    });
});
