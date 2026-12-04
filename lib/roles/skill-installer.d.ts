export declare function packageSkillDir(): string;
export declare function userSkillsRoot(): string;
/** 上报已安装 skill（只读目录，不改安装语义）；目录不可读 → 空列表。 */
export declare function listInstalledSkills(opts?: {
    dstRoot?: string;
}): string[];
export declare function installLlWikiSkill(opts?: {
    src?: string;
    dstRoot?: string;
}): 'installed' | 'exists' | 'skipped';
