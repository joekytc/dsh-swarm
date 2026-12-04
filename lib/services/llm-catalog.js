export async function buildLlmCatalog(llm) {
    const providers = llm.listProviders().map((p) => ({ id: p.id, name: p.name }));
    const models = {};
    for (const p of providers) {
        const list = await llm.listModels(p.id);
        const entries = [];
        for (const m of list) {
            let efforts = [];
            try {
                const info = await llm.resolveModelInfo(p.id, m.id);
                efforts = (info.reasoning?.efforts ?? []).map((e) => ({ id: e.id, name: e.name }));
            }
            catch { /* effort 解析失败 → 空 */ }
            entries.push({ id: m.id, name: m.name, efforts });
        }
        models[p.id] = entries;
    }
    return { providers, models };
}
/** 派发/保存前候选预校验：provider 已配置、model 属该 provider、reasoningEffort ∈ 模型声明集。
 *  fail-open 原则：运行时缺失、provider 枚举失败、单候选探测异常一律放行——只拦「确实查到
 *  不匹配」的组合，目录不可达（网络抖动）≠ 配置错误，不应阻断派发/保存。
 *  模型未声明任何 effort（如 magpie/trae-cn）→ 剥掉候选里的 effort，按模型能力发送。 */
export async function filterCandidatesByCatalog(runtime, candidates) {
    if (!runtime || candidates.length === 0)
        return { ok: [...candidates], rejected: [] };
    let providerIds;
    try {
        providerIds = new Set(runtime.listProviders().map((p) => p.id));
    }
    catch {
        return { ok: [...candidates], rejected: [] };
    }
    const ok = [];
    const rejected = [];
    for (const c of candidates) {
        try {
            if (!providerIds.has(c.provider)) {
                rejected.push({ candidate: c, reason: `provider "${c.provider}" 未配置` });
                continue;
            }
            const models = await runtime.listModels(c.provider);
            if (!models.some((m) => m.id === c.model)) {
                rejected.push({ candidate: c, reason: `provider "${c.provider}" 无模型 "${c.model}"` });
                continue;
            }
            const info = await runtime.resolveModelInfo(c.provider, c.model).catch(() => undefined);
            // 探测失败（info undefined）= 目录不可达 → fail-open，保持候选原样。
            if (info === undefined) {
                ok.push(c);
                continue;
            }
            const efforts = (info.reasoning?.efforts ?? []).map((e) => e.id);
            // 模型未声明任何思考等级 = 该模型不接受 effort：剥掉请求里的 effort，按模型能力发送。
            if (efforts.length === 0) {
                ok.push(c.reasoningEffort === undefined ? c : { ...c, reasoningEffort: undefined });
                continue;
            }
            if (c.reasoningEffort && !efforts.includes(c.reasoningEffort)) {
                rejected.push({ candidate: c, reason: `模型 "${c.model}" 不支持 reasoningEffort "${c.reasoningEffort}"（声明：${efforts.join('/')}）` });
                continue;
            }
            ok.push(c);
        }
        catch {
            ok.push(c); // 单候选探测异常 fail-open
        }
    }
    return { ok, rejected };
}
