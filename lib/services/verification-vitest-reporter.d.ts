import type { Reporter } from 'vitest/reporters';
export default class VerificationReporter implements Reporter {
    private version2;
    onInit(ctx: Parameters<NonNullable<Reporter['onInit']>>[0]): void;
    onFinished(...[files, errors]: Parameters<NonNullable<Reporter['onFinished']>>): void;
    onTestRunEnd(...[modules, errors, reason]: Parameters<NonNullable<Reporter['onTestRunEnd']>>): void;
}
