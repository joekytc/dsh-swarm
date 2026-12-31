export default class VerificationReporter {
    version2 = false;
    onInit(ctx) {
        this.version2 = ctx.version.startsWith('2.');
    }
    // Vitest 2 exposes a task tree. Vitest 3 calls both hooks, so emit once.
    onFinished(...[files, errors]) {
        if (!this.version2)
            return;
        const modules = files.map(file => {
            const cases = [];
            let faults = 0;
            function visit(task) {
                if (task.mode === 'only')
                    faults++;
                if (task.type === 'suite') {
                    faults += task.result?.errors?.length ?? 0;
                    for (const child of task.tasks)
                        visit(child);
                    return;
                }
                const result = task.result;
                if (task.mode === 'skip' || task.mode === 'todo' || result?.state === 'skip')
                    cases.push('skipped');
                else if (result?.state === 'pass' && !result.errors?.length)
                    cases.push('passed');
                else if (result?.state === 'fail' && result.errors?.length
                    && result.errors.every(error => error.name === 'AssertionError'))
                    cases.push('failed');
                else
                    faults++;
            }
            visit(file);
            const state = file.result?.state === 'pass' ? 'passed' : file.result?.state === 'fail' ? 'failed' : 'unknown';
            return { file: file.filepath, state, errors: faults, cases };
        });
        const reason = modules.some(module => module.state === 'failed') ? 'failed' : 'passed';
        process.stdout.write('DSH_VITEST_REPORT ' + JSON.stringify({ reason, unhandled: errors.length, modules }) + '\n');
    }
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
