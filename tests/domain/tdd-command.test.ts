// tests/domain/tdd-command.test.ts
import { describe, expect, it } from 'vitest';
import { parseArgvCommand } from '../../src/domain/tdd-command.js';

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
