import type { Reporter } from 'vitest/reporters';
export default class VerificationReporter implements Reporter {
    onTestRunEnd(...[modules, errors, reason]: Parameters<NonNullable<Reporter['onTestRunEnd']>>): void;
}
