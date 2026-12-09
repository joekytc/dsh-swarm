import { sha256Utf8 } from './tdd-plan-fingerprint.js';

/**
 * 落盘正文与发布回执的摘要比对口径：只容忍最多一个末尾换行差异。
 * 不 trim 空格、不忽略正文改动，避免掩盖真实内容变化。
 */
export function publicationBodyDigests(content: string): string[] {
  const digests = [sha256Utf8(content), sha256Utf8(`${content}\n`)];
  if (content.endsWith('\n')) digests.push(sha256Utf8(content.slice(0, -1)));
  return digests;
}
