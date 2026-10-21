// tests/domain/verification.test.ts
import { describe, expect, it } from 'vitest';
import { validateVerificationDeclaration, formatVerificationCompact, formatVerificationFull, formatVerificationSummary } from '../../src/domain/verification.js';

const commandDecl = {
  version: 1 as const, mode: 'command' as const,
  command: 'go test ./...', source: 'Makefile#test', testFiles: ['internal/store/store_test.go'],
};
const manualDecl = {
  version: 1 as const, mode: 'manual' as const,
  reason: '目标仓库无验证设施', manual: ['人工核对列表页刷新后计数正确'],
};

describe('validateVerificationDeclaration', () => {
  it('合法 command 声明通过并归一化', () => {
    const r = validateVerificationDeclaration({ ...commandDecl, command: '  go test ./...  ', source: ' Makefile#test ' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual(commandDecl);
  });

  it('合法 manual 声明通过', () => {
    const r = validateVerificationDeclaration(manualDecl);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual(manualDecl);
  });

  it('command 缺 source → 拒绝', () => {
    const r = validateVerificationDeclaration({ version: 1, mode: 'command', command: 'go test ./...' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(';')).toContain('source');
  });

  it('manual 缺 manual[] → 拒绝；缺 reason → 拒绝', () => {
    const noItems = validateVerificationDeclaration({ version: 1, mode: 'manual', reason: 'r' });
    expect(noItems.ok).toBe(false);
    if (!noItems.ok) expect(noItems.errors.join(';')).toContain('manual');
    const noReason = validateVerificationDeclaration({ version: 1, mode: 'manual', manual: ['x'] });
    expect(noReason.ok).toBe(false);
    if (!noReason.ok) expect(noReason.errors.join(';')).toContain('reason');
  });

  it('两态混写 → 拒绝', () => {
    const r = validateVerificationDeclaration({ ...manualDecl, command: 'go test ./...', source: 'Makefile#test' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(';')).toContain('command');
  });

  it('command 含 shell 元字符 → 拒绝', () => {
    for (const command of ['go test ./... && echo ok', 'go test ./... | tee log', 'go test $(date)']) {
      const r = validateVerificationDeclaration({ ...commandDecl, command });
      expect(r.ok, command).toBe(false);
    }
  });

  it('source 非 path#anchor / 非安全相对路径 → 拒绝', () => {
    for (const source of ['Makefile', '#test', '../Makefile#test', '/abs/Makefile#test', '-Makefile#test']) {
      const r = validateVerificationDeclaration({ ...commandDecl, source });
      expect(r.ok, source).toBe(false);
    }
  });

  it('testFiles 非安全相对路径 → 拒绝', () => {
    const r = validateVerificationDeclaration({ ...commandDecl, testFiles: ['../escape.test.ts'] });
    expect(r.ok).toBe(false);
  });

  it('未知字段 → 拒绝', () => {
    const r = validateVerificationDeclaration({ ...commandDecl, runner: 'vitest' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(';')).toContain('runner');
  });

  it('version / mode 非法 → 拒绝', () => {
    expect(validateVerificationDeclaration({ ...commandDecl, version: 2 }).ok).toBe(false);
    expect(validateVerificationDeclaration({ ...commandDecl, mode: 'auto' }).ok).toBe(false);
    expect(validateVerificationDeclaration(null).ok).toBe(false);
  });

  it('baselineRef/baselineSha 可选且原样保留', () => {
    const r = validateVerificationDeclaration({ ...commandDecl, baselineRef: 'main', baselineSha: 'deadbeef' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toMatchObject({ baselineRef: 'main', baselineSha: 'deadbeef' });
  });
});

describe('verification 投影文案', () => {
  it('D 紧凑块：mode/command/source/test_files + 两条固定约束', () => {
    const text = formatVerificationCompact(commandDecl);
    expect(text).toContain('## Verification declaration (must execute verbatim)');
    expect(text).toContain('mode=command command="go test ./..." source=Makefile#test test_files=internal/store/store_test.go');
    expect(text).toContain('kanban_block(reason=verification-unavailable)');
    expect(text).toContain('禁止新增依赖/scripts/测试配置/构建文件');
  });

  it('D 紧凑块 manual 形态', () => {
    const text = formatVerificationCompact(manualDecl);
    expect(text).toContain('mode=manual reason=目标仓库无验证设施 manual=人工核对列表页刷新后计数正确');
    expect(text).toContain('kanban_block(reason=verification-unavailable)');
  });

  it('W3 摘要只含 mode + manual 项', () => {
    const text = formatVerificationSummary(manualDecl);
    expect(text).toContain('mode=manual');
    expect(text).toContain('人工核对列表页刷新后计数正确');
    expect(text).not.toContain('## Verification declaration (must execute verbatim)');
  });

  it('完整声明含 mode/command/source/testFiles/reason', () => {
    expect(formatVerificationFull(commandDecl)).toContain('command=go test ./...');
    expect(formatVerificationFull(manualDecl)).toContain('reason=目标仓库无验证设施');
  });
});
