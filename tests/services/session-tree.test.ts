// tests/services/session-tree.test.ts
import { describe, expect, it } from 'vitest';
import {
  defaultSessionsRoot, encodeSessionDirName, sessionSlugForCwd,
} from '../../src/services/session-tree.js';

describe('slug / 目录名转义（对齐宿主落盘命名，T14）', () => {
  it('projectKey：ASCII 路径', () => {
    expect(sessionSlugForCwd('/Users/jc/Documents/awsome-dsh-plugins')).toBe('--Users-jc-Documents-awsome-dsh-plugins--');
    expect(sessionSlugForCwd('/private/tmp/dsh-ev-ask')).toBe('--private-tmp-dsh-ev-ask--');
  });
  it('projectKey：非 ASCII 码元转 ~HEX4（实测宿主目录名）', () => {
    expect(sessionSlugForCwd('/Users/jc/Documents/评估')).toBe('--Users-jc-Documents-~8BC4~4F30--');
  });
  it('projectKey：空格/点等非允许码元转义、连续分隔符折叠', () => {
    expect(sessionSlugForCwd('/tmp/a b.c')).toBe('--tmp-a~0020b.c--');
    expect(sessionSlugForCwd('//tmp//x')).toBe('--tmp-x--');
  });
  it('会话目录名：仅允许 [A-Za-z0-9._-]，其余转 ~HEX4', () => {
    expect(encodeSessionDirName('kbn-t_1_mswsuo4n')).toBe('kbn-t_1_mswsuo4n');
    expect(encodeSessionDirName('a/b')).toBe('a~002Fb');
  });
});

describe('defaultSessionsRoot（DSH_HOME 语义）', () => {
  it('读 $DSH_HOME/sessions（缺省 ~/.dsh/sessions）', () => {
    const prev = process.env.DSH_HOME;
    try {
      process.env.DSH_HOME = '/tmp/dsh-home-x';
      expect(defaultSessionsRoot()).toBe('/tmp/dsh-home-x/sessions');
      delete process.env.DSH_HOME;
      expect(defaultSessionsRoot().endsWith('/.dsh/sessions')).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prev;
    }
  });
});
