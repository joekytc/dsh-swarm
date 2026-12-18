import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools';
export declare function noteToolFailure(name: string, callId: string | undefined, message: string, code: string): void;
export declare function observeToolResult(name: string, callId: string, next: () => Promise<ToolExecutionResult>): Promise<{
    result: import("@deepseek-ai/dsh-tools").ToolExecutionFailure;
    code: string | null;
} | {
    result: import("@deepseek-ai/dsh-tools").ToolExecutionSuccess;
    code: string | null;
}>;
