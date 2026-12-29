export default class VerificationReporter {
    onTestRunEnd(...[modules, errors, reason]) {
        const report = {
            reason,
            unhandled: errors.length,
            modules: modules.map(module => ({
                file: module.moduleId,
                state: module.state(),
                errors: module.errors().length + [...module.children.allSuites()].reduce((sum, suite) => sum + suite.errors().length + Number(suite.options.mode === 'only'), 0),
                cases: [...module.children.allTests()].map(test => {
                    if (test.options.mode === 'only')
                        return 'focused';
                    const result = test.result();
                    if (result.state !== 'failed')
                        return result.state;
                    return result.errors.length && result.errors.every(error => error.name === 'AssertionError')
                        ? 'failed' : 'error';
                }),
            })),
        };
        process.stdout.write('DSH_VITEST_REPORT ' + JSON.stringify(report) + '\n');
    }
}
