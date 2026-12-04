/** 外部 CLI 项目本地安装：只由需求澄清阶段动作在人类显式同意后调用，
 *  角色会话与闸不得调用；固定版本、装后校验，失败不抛。 */
import { execFile } from 'node:child_process';
import type { CapabilityInstaller } from '../domain/capability.js';
export interface CapabilityInstallerDeps {
    execFileFn?: typeof execFile;
    exists?: (path: string) => boolean;
    installTimeoutMs?: number;
    versionTimeoutMs?: number;
}
export declare function createCapabilityInstaller(deps?: CapabilityInstallerDeps): CapabilityInstaller;
