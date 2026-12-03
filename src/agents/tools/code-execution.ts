import { tool } from "ai";
import { z } from "zod";
import { getQuickJS, type QuickJSContext } from "quickjs-emscripten";

const DEFAULT_TIMEOUT_MS = 5000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 10000;
const MAX_OUTPUT_LENGTH = 10000;
const MAX_LOG_ENTRIES = 100;
const MAX_SINGLE_LOG_LENGTH = 2000;
const MAX_MEMORY_BYTES = 64 * 1024 * 1024; // 64MB
const MAX_STACK_SIZE = 1024 * 1024; // 1MB

export interface CodeExecutionResult {
    success: boolean;
    result?: string;
    error?: string;
    logs: string[];
    executionTimeMs: number;
}

function setupConsole(vm: QuickJSContext, logs: string[]): void {
    const consoleHandle = vm.newObject();

    const createLogFn = (prefix?: string) => {
        return vm.newFunction("log", (...args) => {
            if (logs.length >= MAX_LOG_ENTRIES) return;
            const parts: string[] = prefix ? [prefix] : [];
            for (const arg of args) {
                const value = vm.dump(arg);
                if (typeof value === "object" && value !== null) {
                    try {
                        parts.push(JSON.stringify(value, null, 2));
                    } catch {
                        parts.push(String(value));
                    }
                } else {
                    parts.push(String(value));
                }
            }
            const line = parts.join(" ");
            logs.push(
                line.length > MAX_SINGLE_LOG_LENGTH
                    ? `${line.slice(0, MAX_SINGLE_LOG_LENGTH)}... (truncated)`
                    : line,
            );
        });
    };

    const logFn = createLogFn();
    const warnFn = createLogFn("[WARN]");
    const errorFn = createLogFn("[ERROR]");
    const infoFn = createLogFn("[INFO]");

    vm.setProp(consoleHandle, "log", logFn);
    vm.setProp(consoleHandle, "warn", warnFn);
    vm.setProp(consoleHandle, "error", errorFn);
    vm.setProp(consoleHandle, "info", infoFn);
    vm.setProp(vm.global, "console", consoleHandle);

    logFn.dispose();
    warnFn.dispose();
    errorFn.dispose();
    infoFn.dispose();
    consoleHandle.dispose();
}

/**
 * Executes synchronous JavaScript code inside an isolated QuickJS WASM sandbox.
 * Enforces memory, stack, output, and wall-clock deadline limits (safely interrupting infinite loops).
 */
export async function executeInSandbox(
    code: string,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<CodeExecutionResult> {
    const clampedTimeout = Math.min(
        Math.max(Math.floor(timeoutMs || DEFAULT_TIMEOUT_MS), MIN_TIMEOUT_MS),
        MAX_TIMEOUT_MS,
    );
    const startTime = Date.now();
    const deadline = startTime + clampedTimeout;
    const logs: string[] = [];

    const QuickJS = await getQuickJS();
    const runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(MAX_MEMORY_BYTES);
    runtime.setMaxStackSize(MAX_STACK_SIZE);

    let timedOut = false;
    runtime.setInterruptHandler(() => {
        if (Date.now() > deadline) {
            timedOut = true;
            return true;
        }
        return false;
    });

    const vm = runtime.newContext();

    try {
        setupConsole(vm, logs);

        const wrappedCode = `
            (function() {
                const __result__ = (function() {
                    ${code}
                })();
                if (__result__ === undefined) return "undefined";
                if (typeof __result__ === "bigint") return __result__.toString();
                return JSON.stringify(__result__);
            })();
        `;

        const evalResult = vm.evalCode(wrappedCode);
        const executionTimeMs = Date.now() - startTime;

        if (evalResult.error) {
            const errorValue = vm.dump(evalResult.error);
            evalResult.error.dispose();

            if (timedOut) {
                return {
                    success: false,
                    error: `Execution timed out after ${clampedTimeout}ms`,
                    logs,
                    executionTimeMs,
                };
            }

            const errMsg = typeof errorValue === "object" && errorValue !== null && "message" in errorValue
                ? String((errorValue as { message: unknown }).message)
                : String(errorValue);

            return {
                success: false,
                error: errMsg,
                logs,
                executionTimeMs,
            };
        }

        const rawResult = vm.dump(evalResult.value);
        evalResult.value.dispose();

        let result: string | undefined;
        let error: string | undefined;

        if (typeof rawResult === "string") {
            try {
                const parsed: unknown = JSON.parse(rawResult);
                if (parsed && typeof parsed === "object" && "__error__" in parsed) {
                    error = String((parsed as { __error__: unknown }).__error__);
                } else {
                    result = rawResult;
                }
            } catch {
                result = rawResult;
            }
        } else {
            result = JSON.stringify(rawResult);
        }

        if (result && result.length > MAX_OUTPUT_LENGTH) {
            result = `${result.slice(0, MAX_OUTPUT_LENGTH)}\n... (output truncated)`;
        }

        return {
            success: !error,
            result,
            error,
            logs,
            executionTimeMs,
        };
    } finally {
        vm.dispose();
        runtime.dispose();
    }
}

function formatExecutionResult(res: CodeExecutionResult): string {
    const parts: string[] = [
        `Status: ${res.success ? "Success" : "Error"}`,
        `Execution Time: ${res.executionTimeMs}ms`,
    ];

    if (res.logs.length > 0) {
        parts.push("", "Console Output:", "```", res.logs.join("\n"), "```");
    }

    if (res.success && res.result !== undefined) {
        parts.push("", "Result:", "```json", res.result, "```");
    } else if (res.error) {
        parts.push("", "Error:", "```", res.error, "```");
    }

    return parts.join("\n");
}

export function toolCodeExecution() {
    return tool({
        description: [
            "Execute synchronous JavaScript (ES2023) inside an isolated QuickJS WASM sandbox (no network or filesystem access).",
            "Use this tool to verify math, BigInt arithmetic, bitwise/CIDR calculations, regular expressions, date/timestamp conversions, JSON transformations, and algorithm logic instead of estimating mentally.",
            "Return a value with `return ...` or print via `console.log(...)`. For integers exceeding 15 digits, use BigInt and convert to string.",
        ].join("\n"),
        inputSchema: z.object({
            code: z
                .string()
                .describe("JavaScript code body to execute. Use `return ...` or `console.log(...)` for output."),
            timeoutMs: z
                .number()
                .int()
                .min(MIN_TIMEOUT_MS)
                .max(MAX_TIMEOUT_MS)
                .optional()
                .default(DEFAULT_TIMEOUT_MS)
                .describe(`Execution timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS}, max: ${MAX_TIMEOUT_MS}).`),
        }),
        execute: async ({ code, timeoutMs = DEFAULT_TIMEOUT_MS }) => {
            if (!code || !code.trim()) {
                return "Error: No code provided to execute.";
            }
            const res = await executeInSandbox(code, timeoutMs);
            return formatExecutionResult(res);
        },
    });
}
