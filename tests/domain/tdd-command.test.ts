// tests/domain/tdd-command.test.ts
import { describe, expect, it } from 'vitest';
import { checkCommandSource, matchSessionRun, parseArgvCommand } from '../../src/domain/tdd-command.js';

describe('parseArgvCommand（① 语法可核验性，T1）', () => {
  it('argv 命令 → { bin, args }（语言无关：go / flutter 不受限）', () => {
    expect(parseArgvCommand('go test ./...')).toEqual({ ok: true, bin: 'go', args: ['test', './...'] });
    expect(parseArgvCommand('  npx --no-install vitest run tests/a.test.js '))
      .toEqual({ ok: true, bin: 'npx', args: ['--no-install', 'vitest', 'run', 'tests/a.test.js'] });
    expect(parseArgvCommand('flutter test integration_test/app_test.dart'))
      .toEqual({ ok: true, bin: 'flutter', args: ['test', 'integration_test/app_test.dart'] });
  });
  it('引号包裹的参数成组（不展开转义）', () => {
    expect(parseArgvCommand('go test -run "Test Foo" ./...'))
      .toEqual({ ok: true, bin: 'go', args: ['test', '-run', 'Test Foo', './...'] });
  });
  it('shell 元字符/重定向/换行 → 不可核验（bounce 口径）', () => {
    for (const cmd of [
      'a; b', 'a | tee log', 'a && b', 'a || b', 'a > out.txt', 'a < in.txt',
      'echo `date`', 'echo $(date)', 'f() { x; }', '{ x; }', 'a\nb',
    ]) {
      const r = parseArgvCommand(cmd);
      expect(r.ok, cmd).toBe(false);
      if (!r.ok) expect(r.reason.length).toBeGreaterThan(0);
    }
  });
  it('空串/纯空白 → 不可核验', () => {
    expect(parseArgvCommand('').ok).toBe(false);
    expect(parseArgvCommand('   ').ok).toBe(false);
  });
  it('引号未闭合 → 不可核验', () => {
    expect(parseArgvCommand('go test "unclosed').ok).toBe(false);
  });
});

describe('checkCommandSource（② source 出处锚，T2/T3）', () => {
  const wt = '/wt/feat';
  const readFrom = (map: Record<string, string>) => async (p: string): Promise<string | null> =>
    Object.prototype.hasOwnProperty.call(map, p) ? map[p]! : null;

  it('档 1：文件含完整命令串 → 锚成立', async () => {
    const r = await checkCommandSource(wt, 'scripts/test.sh#run', 'go test ./...',
      readFrom({ '/wt/feat/scripts/test.sh': '#!/bin/sh\ngo test ./...\n' }));
    expect(r.ok).toBe(true);
  });
  it('文件只含脚本名（命令首个 token）→ 锚成立', async () => {
    const r = await checkCommandSource(wt, 'Makefile#test', 'go test ./...',
      readFrom({ '/wt/feat/Makefile': 'test:\n\tgo test ./...\n' }));
    expect(r.ok).toBe(true);
  });
  it('档 2：只含 `bin + 首个非选项参数`（无完整命令串）→ 锚成立', async () => {
    const r = await checkCommandSource(wt, 'package.json#scripts.test', 'npx --no-install vitest run',
      readFrom({ '/wt/feat/package.json': '{"scripts":{"test":"npx vitest run --reporter=dot"}}' }));
    expect(r.ok).toBe(true);
  });
  it('档 3：bin 与 anchor 的**结构段**同现（无完整串/无 bin+子命令）→ 锚成立', async () => {
    const r = await checkCommandSource(wt, 'package.json#scripts.test', 'npx --no-install vitest run',
      readFrom({ '/wt/feat/package.json': '{"bin":{"npx":"x"},"scripts":{"test":"dsh-runner"}}' }));
    expect(r.ok).toBe(true);
  });
  it('包管理器 shim 命令可由 package.json 的 runner 依赖 source 证明', async () => {
    const r = await checkCommandSource(wt, 'package.json#devDependencies.vitest', 'pnpm vitest run tests/a.test.js',
      readFrom({ '/wt/feat/package.json': '{"devDependencies":{"vitest":"^3"}}' }));
    expect(r.ok).toBe(true);
  });
  it('source 核验允许冻结命令里的安全 testFile 占位符', async () => {
    const r = await checkCommandSource(wt, 'package.json#vitest', 'pnpm vitest run {testFile}',
      readFrom({ '/wt/feat/package.json': '{"devDependencies":{"vitest":"^3"}}' }));
    expect(r.ok).toBe(true);
  });
  it('Go 内置测试 runner 可由 go.mod module 锚与 go test 命令互证', async () => {
    const r = await checkCommandSource(wt, 'go.mod#module', 'go test ./...',
      readFrom({ '/wt/feat/go.mod': 'module example.com/app\n\ngo 1.23\n' }));
    expect(r.ok).toBe(true);
  });
  it('.NET 测试 runner 可由 csproj 包引用与 dotnet test 命令互证', async () => {
    const r = await checkCommandSource(wt, 'tests/App.Tests.csproj#Microsoft.NET.Test.Sdk', 'dotnet test tests/App.Tests.csproj',
      readFrom({ '/wt/feat/tests/App.Tests.csproj': '<PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.0.0" />\n<PackageReference Include="xunit" Version="2.0.0" />' }));
    expect(r.ok).toBe(true);
  });
  it('F5：仅有裸 `test` 单词（无 bin 落点）→ 不成立', async () => {
    const r = await checkCommandSource(wt, 'Makefile#test', 'go test ./...',
      readFrom({ '/wt/feat/Makefile': '# test\n' }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('锚不成立');
    expect(r.reason).toContain('go test');
  });
  it('T2 文件不存在 → bounce 口径（reason 带期望路径与实际）', async () => {
    const r = await checkCommandSource(wt, 'Makefile#test', 'go test ./...', readFrom({}));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('/wt/feat/Makefile');
    expect(r.reason).toContain('不可读');
  });
  it('T3 文件存在但文中不含命令/锚段 → 锚不成立（reason 写清期望的三种形态）', async () => {
    const r = await checkCommandSource(wt, 'Makefile#lint', 'flutter test integration_test',
      readFrom({ '/wt/feat/Makefile': 'build:\n\tgo build ./...\n' }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('锚不成立');
    expect(r.reason).toContain('flutter test integration_test');
    expect(r.reason).toContain('bin + 首个非选项参数');
  });
  it('source 路径逃逸（绝对路径 / .. 段）→ 拒绝', async () => {
    const read = readFrom({});
    expect((await checkCommandSource(wt, '../outside#x', 'go test ./...', read)).ok).toBe(false);
    expect((await checkCommandSource(wt, '/etc/hosts#x', 'go test ./...', read)).ok).toBe(false);
  });
  it('source 缺 # 锚 → 格式非法', async () => {
    const r = await checkCommandSource(wt, 'Makefile', 'go test ./...', readFrom({}));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('格式非法');
  });
});

describe('matchSessionRun（③ 会话日志实跑，H2/N4）', () => {
  const call = (command: string, callId: string, seq: number) => ({
    type: 'tool/call', seq, data: { name: 'bash', callId, arguments: JSON.stringify({ command }) },
  });
  const result = (callId: string, seq: number, text: string, isError = false) => ({
    type: 'tool/result', seq, data: { message: { toolCallId: callId, isError, content: [{ type: 'text', text }] } },
  });

  it('无该命令调用 → none', () => {
    expect(matchSessionRun([call('go build ./...', 'c1', 1)], 'go test ./...').state).toBe('none');
    expect(matchSessionRun([], 'go test ./...').state).toBe('none');
  });
  it('命中且无失败标记 → hit-ok（成功输出无 [exit code: 0] 标记也判通过）', () => {
    const events = [call('go test ./...', 'c1', 3), result('c1', 4, 'ok  \tgithub.com/x/store\t0.31s')];
    expect(matchSessionRun(events, 'go test ./...')).toMatchObject({ state: 'hit-ok', callId: 'c1', seq: 3 });
  });
  it('T5b 命中但结果带 [exit code: 1] → hit-failed（isError 仍为 false，H2 实证）', () => {
    const events = [call('go test ./...', 'c1', 3), result('c1', 4, 'FAIL\n[exit code: 1]', false)];
    const m = matchSessionRun(events, 'go test ./...');
    expect(m.state).toBe('hit-failed');
    expect(m.note).toContain('4');
  });
  it('isError=true → hit-failed', () => {
    const events = [call('go test ./...', 'c1', 3), result('c1', 4, 'boom', true)];
    expect(matchSessionRun(events, 'go test ./...').state).toBe('hit-failed');
  });
  it('N4 同命令多跑取最后一条：先失败后成功 → hit-ok；先成功后失败 → hit-failed', () => {
    const fail = [call('go test ./...', 'c1', 1), result('c1', 2, '[exit code: 1]')];
    const ok = [call('go test ./...', 'c2', 5), result('c2', 6, 'ok')];
    expect(matchSessionRun([...fail, ...ok], 'go test ./...')).toMatchObject({ state: 'hit-ok', callId: 'c2' });
    expect(matchSessionRun([...ok, ...fail], 'go test ./...')).toMatchObject({ state: 'hit-failed', callId: 'c1' });
  });
  it('仅有调用无结果（后台任务）→ 保守 hit-failed', () => {
    const m = matchSessionRun([call('go test ./...', 'c1', 7)], 'go test ./...');
    expect(m.state).toBe('hit-failed');
    expect(m.note).toContain('无结果');
  });
  it('命令逐字比对（trim 后相等）、非 bash 工具与异命令不计入', () => {
    const events = [
      { type: 'tool/call', seq: 1, data: { name: 'read', callId: 'x', arguments: JSON.stringify({ command: 'go test ./...' }) } },
      { type: 'tool/call', seq: 2, data: { name: 'bash', callId: 'y', arguments: JSON.stringify({ command: 'go test ./internal/...' }) } },
      { type: 'tool/call', seq: 3, data: { name: 'bash', callId: 'z', arguments: JSON.stringify({ command: '  go test ./...  ' }) } },
      result('z', 4, 'ok'),
    ];
    expect(matchSessionRun(events, 'go test ./...')).toMatchObject({ state: 'hit-ok', callId: 'z' });
  });
  it('兼容顶层展开形态（arguments 对象 / message.toolCallId）', () => {
    const events = [
      { type: 'tool/call', seq: 1, name: 'bash', arguments: { command: 'go test ./...' }, callId: 'top1' },
      { type: 'tool/result', seq: 2, message: { toolCallId: 'top1', content: 'ok' } },
    ];
    expect(matchSessionRun(events, 'go test ./...').state).toBe('hit-ok');
  });
});
