/**
 * 传输层类型还原。
 *
 * 2026-11-26 P 卡事故（README 徽章任务）：宿主逐字段传 metadata 时把数字与空数组
 * 字符串化——`checklistContractVersion:"1"`、`constraintIndex:"0"`、`bootstrap:""`、
 * `policyRef.revision:"1"`。13 条预检错误里 11 条来自这一个传输事实。
 *
 * 这是传输事实，不是模型判断，所以按 descriptor 的 `properties` 表还原一次；
 * 只在 schema 已声明该类型、且字符串可无损还原时还原。其余保持原样交给原校验器。
 */
export interface TransportCoercion {
    path: string;
    from: string;
    to: string;
}
/** 按 descriptor 的 `properties` 表还原一次；返回新对象与还原事实，不修改入参。 */
export declare function coerceTransportTypes(payload: unknown, properties: unknown): {
    value: unknown;
    coerced: TransportCoercion[];
};
