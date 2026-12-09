/**
 * 落盘正文与发布回执的摘要比对口径：只容忍最多一个末尾换行差异。
 * 不 trim 空格、不忽略正文改动，避免掩盖真实内容变化。
 */
export declare function publicationBodyDigests(content: string): string[];
