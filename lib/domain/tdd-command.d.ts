export type ParseArgvResult = {
    ok: true;
    bin: string;
    args: string[];
} | {
    ok: false;
    reason: string;
};
/** 命令 argv 化：拒绝 shell 元字符/重定向与换行，产出 { bin, args }（仅用于可核验性判定，不执行）。 */
export declare function parseArgvCommand(cmd: string): ParseArgvResult;
