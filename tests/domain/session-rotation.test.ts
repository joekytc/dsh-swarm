import { describe, expect, it } from 'vitest';
import { hostSessionId, isTaskSessionIncarnation, taskIdFromRoleSessionId } from '../../src/domain/session-rotation.js';

describe('host session id normalization', () => {
  it('strips the Mira `dsh:` key-space prefix and keeps DSH-native ids intact', () => {
    expect(hostSessionId('dsh:kbn-t_1-r2')).toBe('kbn-t_1-r2');
    expect(hostSessionId(' kbn-t_1 ')).toBe('kbn-t_1');
    expect(hostSessionId('dsh:')).toBeNull();
    expect(hostSessionId('   ')).toBeNull();
    expect(hostSessionId(null)).toBeNull();
  });

  it('keeps role-card identity checks compatible with prefixed ids', () => {
    expect(taskIdFromRoleSessionId('dsh:kbn-t_2-r1')).toBe('t_2');
    expect(taskIdFromRoleSessionId('dsh:kbn-v-chain-a')).toBeNull();
    expect(isTaskSessionIncarnation('t_2', 'dsh:kbn-t_2-r1')).toBe(true);
    expect(isTaskSessionIncarnation('t_2', 'dsh:kbn-t_3')).toBe(false);
  });
});
