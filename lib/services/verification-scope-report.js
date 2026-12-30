import { isAbsolute, relative, sep } from 'node:path';
const unknown = { status: 'unknown', count: 0 };
const terminal = new Set(['passed', 'failed', 'skipped']);
const safeName = /^[\w./@+-]+$/;
export function scopeReport(scope, run, output, modulePath, requireExactFiles = false) {
    if (scope.kind === 'files')
        return vitestReport(scope.files, run, output, requireExactFiles);
    if (scope.kind === 'repository' && run.argv.at(-1)?.match(/[/\\]verification-vitest-reporter\.(?:js|ts)$/)) {
        return vitestReport(null, run, output);
    }
    if (scope.kind === 'go-packages' || (scope.kind === 'repository'
        && run.argv[0] === 'go' && run.argv[1] === 'test' && run.argv.includes('-json'))) {
        const selected = scope.kind === 'go-packages' ? scope.packages.map(path => path === '.' ? modulePath : modulePath + '/' + path.slice(2)) : null;
        if (selected && !modulePath)
            return unknown;
        return goReport(selected, run, output);
    }
    return unknown;
}
function vitestReport(files, run, output, requireExactFiles = false) {
    const lines = output.split(/\r?\n/).filter(line => line.startsWith('DSH_VITEST_REPORT '));
    if (lines.length !== 1)
        return unknown;
    let report;
    try {
        report = JSON.parse(lines[0].slice('DSH_VITEST_REPORT '.length));
    }
    catch {
        return unknown;
    }
    if (!report || report.unhandled !== 0 || !['passed', 'failed'].includes(report.reason)
        || !Array.isArray(report.modules))
        return unknown;
    const selected = files ? new Set(files) : null;
    const observed = new Set();
    const outside = [];
    let count = 0;
    let failed = false;
    let failedModules = 0;
    for (const module of report.modules) {
        if (!module || typeof module.file !== 'string' || !isAbsolute(module.file) || !terminal.has(module.state)
            || module.errors !== 0 || !Array.isArray(module.cases) || !module.cases.every(value => terminal.has(value)))
            return unknown;
        const file = relative(run.before.worktreeDir, module.file).split(sep).join('/');
        if ((!safeName.test(file) && !(requireExactFiles && selected?.has(file))) || file === '..' || file.startsWith('../') || observed.has(file))
            return unknown;
        observed.add(file);
        const hasFailures = module.cases.includes('failed');
        if ((module.state === 'failed') !== hasFailures)
            return unknown;
        if (hasFailures)
            failedModules++;
        if (selected && !selected.has(file)) {
            if (requireExactFiles)
                return unknown;
            if (hasFailures)
                outside.push(file);
            continue;
        }
        const executed = module.cases.filter(value => value !== 'skipped').length;
        if (!executed && selected)
            return unknown;
        count += executed;
        failed ||= hasFailures;
    }
    if (!count || files?.some(file => !observed.has(file))
        || report.reason !== (failedModules ? 'failed' : 'passed')
        || run.process.exitCode !== (failedModules ? 1 : 0))
        return unknown;
    return { status: failed ? 'fail' : 'pass', count, observedFiles: files?.slice(), outside };
}
function goReport(selected, run, output) {
    const packages = new Map();
    try {
        for (const line of output.trim().split(/\r?\n/)) {
            const event = JSON.parse(line);
            if (!event || event.FailedBuild || typeof event.Action !== 'string' || event.Action.startsWith('build-'))
                return unknown;
            if (typeof event.Package !== 'string' || !safeName.test(event.Package))
                return unknown;
            const pkg = packages.get(event.Package);
            if (event.Action === 'start' && !event.Test) {
                if (pkg)
                    return unknown;
                packages.set(event.Package, { state: 'running', active: new Set(), count: 0, failed: false });
                continue;
            }
            if (!pkg)
                return unknown;
            if (event.Action === 'output' || event.Action === 'pause' || event.Action === 'cont')
                continue;
            if (pkg.state !== 'running')
                return unknown;
            if (event.Test !== undefined) {
                if (typeof event.Test !== 'string' || !event.Test)
                    return unknown;
                if (event.Action === 'run') {
                    if (pkg.active.has(event.Test))
                        return unknown;
                    pkg.active.add(event.Test);
                }
                else if (['pass', 'fail', 'skip'].includes(event.Action)) {
                    if (!pkg.active.delete(event.Test))
                        return unknown;
                    if (event.Action !== 'skip')
                        pkg.count++;
                    pkg.failed ||= event.Action === 'fail';
                }
                else
                    return unknown;
            }
            else {
                if (!['pass', 'fail', 'skip'].includes(event.Action) || pkg.active.size)
                    return unknown;
                pkg.state = event.Action;
            }
        }
    }
    catch {
        return unknown;
    }
    if (selected && (selected.length !== packages.size || selected.some(name => !name || !packages.has(name))))
        return unknown;
    const units = [...packages.values()];
    if (!units.length || units.some(unit => unit.state === 'running'
        || (selected && !unit.count) || (unit.state === 'fail') !== unit.failed))
        return unknown;
    const count = units.reduce((sum, pkg) => sum + pkg.count, 0);
    const failed = units.some(pkg => pkg.failed);
    if (!count || run.process.exitCode !== (failed ? 1 : 0))
        return unknown;
    // An exact package scope rejects every extra package. For a full gate
    // every package belongs to the same obligation, so a reported failing
    // case is sufficient to fail that obligation.
    return { status: failed ? 'fail' : 'pass', count };
}
