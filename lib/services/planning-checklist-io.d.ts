export declare function withPlanningChecklistWrite<Result>(ref: string, operation: () => Promise<Result>): Promise<Result>;
export declare function replaceTemporaryChecklist(ref: string, body: string, signal?: AbortSignal): Promise<void>;
