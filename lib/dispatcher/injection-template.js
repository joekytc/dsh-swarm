const ALL = ['initial', 'rework', 'resume'];
const FIRST = ['initial', 'rework'];
export const LINE_RULES = [
    { kind: 'identity', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false },
    { kind: 'focus', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false },
    { kind: 'task-entries', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false },
    { kind: 'current-target', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false },
    { kind: 'recovery', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false },
    { kind: 'basis-upstream', section: 'basis', roles: 'all', scenarios: FIRST, stateConditional: false },
    { kind: 'basis-entries', section: 'basis', roles: 'all', scenarios: FIRST, stateConditional: false },
    { kind: 'basis-references', section: 'basis', roles: 'all', scenarios: FIRST, stateConditional: false },
    { kind: 'current-issues', section: 'basis', roles: 'all', scenarios: ALL, stateConditional: false },
    { kind: 'bindings', section: 'basis', roles: 'all', scenarios: ALL, stateConditional: false },
    { kind: 'active-revisions', section: 'basis', roles: 'all', scenarios: ALL, stateConditional: false },
    { kind: 'pending-revisions', section: 'basis', roles: 'all', scenarios: ALL, stateConditional: false },
    { kind: 'delivery-entries', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: false },
    { kind: 'delivery-mount', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: false },
    { kind: 'delivery-keys', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: false },
    { kind: 'shape-example', section: 'delivery', roles: 'all', scenarios: FIRST, stateConditional: false },
    { kind: 'delivery-rules', section: 'delivery', roles: 'all', scenarios: FIRST, stateConditional: false },
    { kind: 'condition-routes', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: true },
    { kind: 'dt-package-assessment', section: 'delivery', roles: ['dt'], scenarios: ALL, stateConditional: true },
    { kind: 'stable-p', section: 'delivery', roles: ['p'], scenarios: FIRST, stateConditional: true },
    { kind: 'stable-pt', section: 'delivery', roles: ['pt'], scenarios: FIRST, stateConditional: true },
    { kind: 'stable-d', section: 'delivery', roles: ['d'], scenarios: FIRST, stateConditional: true },
    { kind: 'stable-w3-failclosed', section: 'delivery', roles: ['w3'], scenarios: FIRST, stateConditional: true },
    { kind: 'stable-w2-w3-publication', section: 'delivery', roles: ['w2', 'w3'], scenarios: FIRST, stateConditional: true },
    { kind: 'heartbeat', section: 'tail', roles: 'all', scenarios: FIRST, stateConditional: true },
];
export const INJECTION_ROLES = ['v', 'p', 'pt', 'w2', 'd', 'dt', 'w3'];
export const INJECTION_SCENARIOS = ['initial', 'rework', 'resume'];
export const KERNEL_BY_ROLE = {
    v: 'kanban-v', p: 'kanban-p', pt: 'kanban-pt',
    w2: 'kanban-w', w3: 'kanban-w', d: 'kanban-d', dt: 'kanban-dt',
};
export function resolveCell(role, scenario) {
    return {
        role,
        scenario,
        kinds: LINE_RULES
            .filter(rule => rule.scenarios.includes(scenario))
            .filter(rule => rule.roles === 'all' || rule.roles.includes(role))
            .map(rule => rule.kind),
    };
}
export function effectiveScenario(viewScenario, resume) {
    return resume === true || viewScenario === 'resume' ? 'resume' : viewScenario;
}
export function allowedKinds(role, scenario) {
    return new Set(resolveCell(role, scenario).kinds);
}
export function assertTemplateInvariants() {
    const kinds = LINE_RULES.map(rule => rule.kind);
    if (new Set(kinds).size !== kinds.length)
        throw new Error('duplicate LineRule kind');
    if (INJECTION_ROLES.length !== 7)
        throw new Error('expected 7 roles');
    if (INJECTION_SCENARIOS.length !== 3)
        throw new Error('expected 3 scenarios');
    for (const role of INJECTION_ROLES) {
        for (const scenario of INJECTION_SCENARIOS) {
            const cell = resolveCell(role, scenario);
            if (cell.kinds.length === 0)
                throw new Error('empty cell ' + role + '/' + scenario);
            if (new Set(cell.kinds).size !== cell.kinds.length)
                throw new Error('duplicate kind in cell ' + role + '/' + scenario);
        }
    }
    const firstOnly = LINE_RULES.filter(rule => !rule.scenarios.includes('resume'));
    for (const rule of firstOnly) {
        for (const role of INJECTION_ROLES) {
            if (allowedKinds(role, 'resume').has(rule.kind))
                throw new Error('first-only kind leaks into resume: ' + rule.kind);
        }
    }
    if (KERNEL_BY_ROLE.w2 !== 'kanban-w' || KERNEL_BY_ROLE.w3 !== 'kanban-w') {
        throw new Error('w2/w3 must share kanban-w');
    }
}
