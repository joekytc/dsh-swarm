import Schema from '@deepseek-ai/schemastery';
export const DEFAULT_PREFIX_ROUTES = {
    plan: '/plan:',
    openspec: '/openspec:',
    learning: '/learning',
    send: '/sms', // 手动投递斜杠命令
};
const modelItemSchema = () => Schema.object({
    provider: Schema.string().required(),
    model: Schema.string().required(),
    reasoningEffort: Schema.string().default('high'),
    fallbacks: Schema.array(Schema.object({
        provider: Schema.string().required(),
        model: Schema.string().required(),
        reasoningEffort: Schema.string().default('high'),
    })).max(2).default([]),
});
export const Config = Schema.object({
    storageDir: Schema.string().default('$DSH_HOME/storages/kanban'),
    wikiVault: Schema.object({
        baseUrl: Schema.string().default(''),
        pagePrefix: Schema.string().default('projects/'),
    }),
    contracts: Schema.object({
        v2Admission: Schema.union(['closed', 'acceptance', 'open']).default('closed'),
    }).default({ v2Admission: 'closed' }),
    roles: Schema.object({
        // 角色系统提示词经 personas/kanban-{v,p,w,d}/agent.cordis.yml 组合装配（agentPresets.mount），
        // 随包安装到 $DSH_HOME/.agent-presets/（preset-installer），不再经 config 引用 md 文本。
        models: Schema.dict(modelItemSchema()).default({}),
        // 官方兜底默认空（不启用）；部署经 bundle patch 配值（如官方账号路由 deepseek-account/deepseek-flash）。
        chainFallback: Schema.object({
            provider: Schema.string().default(''),
            model: Schema.string().default(''),
            reasoningEffort: Schema.string().default('high'),
        }).default({ provider: '', model: '', reasoningEffort: 'high' }),
    }),
    dispatcher: Schema.object({
        staleTimeoutSeconds: Schema.number().default(14400),
        maxRetries: Schema.number().default(3),
        heartbeatIntervalSeconds: Schema.number().default(300),
        maxProtocolViolations: Schema.number().min(1).default(2),
        maxReworksPerRole: Schema.object({
            pt: Schema.number().min(1).default(3),
            dt: Schema.number().min(1).default(3),
        }),
    }),
    prefixRoutes: Schema.object({
        plan: Schema.string().default(DEFAULT_PREFIX_ROUTES.plan),
        openspec: Schema.string().default(DEFAULT_PREFIX_ROUTES.openspec),
        learning: Schema.string().default(DEFAULT_PREFIX_ROUTES.learning),
        send: Schema.string().default(DEFAULT_PREFIX_ROUTES.send),
    }),
    memory: Schema.object({
        enabled: Schema.boolean().default(true),
        maxIndexEntries: Schema.number().min(1).max(20).default(8),
    }).default({ enabled: true, maxIndexEntries: 8 }),
    ui: Schema.object({
        sseHeartbeatSeconds: Schema.number().min(5).default(20),
    }),
    gates: Schema.object({
        enabled: Schema.boolean().default(true),
        timeoutMs: Schema.number().min(1000).default(600000),
        maxTrueGreenFailures: Schema.number().step(1).min(1).default(5),
        forbidden: Schema.array(Schema.string()).default(['rm -rf /', 'git push']),
    }).default({ enabled: true, timeoutMs: 600000, maxTrueGreenFailures: 5, forbidden: ['rm -rf /', 'git push'] }),
    evidenceReplay: Schema.object({
        enabled: Schema.boolean().default(false),
        timeoutMs: Schema.number().min(1000).default(600000),
        allowPrefixes: Schema.array(Schema.string()).default([
            'npx --no-install vitest', 'npm test', 'npm run build', 'npm run typecheck', 'tsc', 'eslint',
        ]),
    }).default({
        enabled: false, timeoutMs: 600000,
        allowPrefixes: ['npx --no-install vitest', 'npm test', 'npm run build', 'npm run typecheck', 'tsc', 'eslint'],
    }),
    imDelivery: Schema.object({
        enabled: Schema.boolean().default(false),
        botId: Schema.string().default(''),
        targetId: Schema.string().default(''),
        dmTargetId: Schema.string().default(''),
        fallbackBotId: Schema.string().default(''),
    }).default({ enabled: false, botId: '', targetId: '', dmTargetId: '', fallbackBotId: '' }),
    reviewEngine: Schema.object({
        mode: Schema.union(['delegate', 'managed']).default('delegate'),
        managed: Schema.object({
            provider: Schema.string().default(''),
            model: Schema.string().default(''),
        }),
    }).default({ mode: 'delegate', managed: { provider: '', model: '' } }),
    wikiWritePresets: Schema.array(Schema.string()).default(['swarm', 'kanban-w', 'ptc']),
    tddBootstrap: Schema.object({
        enabled: Schema.boolean().default(true),
        verifiedStacks: Schema.array(Schema.string()).default(['vite-vue', 'vite-react']),
    }).default({ enabled: true, verifiedStacks: ['vite-vue', 'vite-react'] }),
});
