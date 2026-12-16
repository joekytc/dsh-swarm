import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalWikiClient } from '../../src/wiki/local-kb-client.js';
import { localKbPageLocation } from '../../src/wiki/page-path.js';
import { buildDTWriteGuard, buildReadOnlyWriteGuard, installRoleTools } from '../../src/roles/toolsets.js';
import { ContractPublicationService } from '../../src/services/contract-publication.js';
import { markRoleComposition } from '../../src/dispatcher/session-identity.js';
import { reviewCompletionFixture } from '../helpers/contract-review-completion-fixture.js';
import { createDownstreamFixtureTask } from '../helpers/v2-admission-fixture.js';

/**
 * P0 工具层回归：§3.5 本地 KB 回执必须给出可直接读取的绝对路径，§3.4 只读 git 动词 diff-tree。
 * 用例只依赖真实组件（真实 LocalWikiClient、真实 ContractPublicationService、真实写护栏），
 * 不 mock 被测实现。
 */

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('§3.5 本地 KB 页面定位（相对路径 → 可读绝对路径）', () => {
  it('写完后定位到的绝对路径就是磁盘上那份文件', () => {
    const root = tempDir('p0-read-kb-');
    const client = new LocalWikiClient(join(root, 'kb'));
    const pagePath = 'wiki/sources/ch_p0/t_p0_w_a.md';
    return client.write(pagePath, '# published\n').then(async () => {
      const location = client.locate(pagePath);
      expect(location.pagePath).toBe(pagePath);
      expect(location.kbRoot).toBe(join(root, 'kb'));
      expect(location.absolutePath).toBe(join(root, 'kb', pagePath));
      expect(existsSync(location.absolutePath)).toBe(true);
      expect(readFileSync(location.absolutePath, 'utf8')).toBe('# published\n');
    });
  });

  it('相对路径越界与绝对路径都被拒绝（库根不可逃逸）', () => {
    const root = tempDir('p0-read-kb-escape-');
    expect(() => localKbPageLocation(root, 'wiki/../outside.md')).toThrow(/kb-rejected/);
    expect(() => localKbPageLocation(root, join(root, 'kb', 'wiki', 'x.md'))).toThrow(/kb-rejected/);
    expect(() => localKbPageLocation(root, 'projects/repo/x.md')).toThrow(/kb-rejected/);
  });
});

describe('§3.5 local_w_write 回执给出可直接 read 的绝对路径', () => {
  it('回执同时带相对 page_path 与真实可读的 page_path_absolute', async () => {
    const fixture = await reviewCompletionFixture({ phaseReady: true });
    cleanups.push(() => fixture.dispose());
    const p = [...fixture.service.snapshotSync().tasks.values()].find(task =>
      task.assignee === 'p' && task.mode === 'openspec')!;
    const w = await createDownstreamFixtureTask(fixture.service, {
      chainId: fixture.chainId,
      title: 'W2 local publication',
      assignee: 'w',
      mode: 'kb',
      parents: [p.id],
    }, 'v');
    await fixture.service.claimTask(w.id, 'system');

    const root = tempDir('p0-read-publish-');
    const wiki = new LocalWikiClient(join(root, 'kb'));
    const publication = new ContractPublicationService({
      kanban: fixture.service, artifacts: fixture.artifacts, mode: 'local',
    });
    const tools = new Map<string, { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }>();
    const ctx = {
      tools: {
        register: (tool: { name?: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) => {
          tools.set(tool.name ?? '', tool);
          return () => tools.delete(tool.name ?? '');
        },
      },
      get: (name: string) => name === 'kanban' ? { contractPublicationService: () => publication } : undefined,
    };
    await installRoleTools(ctx as never, 'w', {
      kanban: fixture.service,
      wiki: wiki as never,
      taskId: w.id,
      kbMode: 'local',
    });
    const agent = { session: { header: { id: 'kbn-' + w.id, cwd: root, agentPreset: 'kanban-w' } } };
    markRoleComposition(agent, { role: 'w', taskId: w.id });

    const receipt = await tools.get('local_w_write')!.execute(
      { pagePath: 'model-guess.md', content: '# local publication\n' },
      { agent } as never,
    ) as {
      path: string;
      page_path: string;
      page_path_absolute?: string;
      kb_root?: string;
    };

    // 合同记录仍是相对库根的路径（不可改成绝对路径，否则与持久记录对不上）。
    expect(receipt.page_path).toMatch(/^wiki\/sources\//);
    expect(receipt.path).toBe(receipt.page_path);
    // 回执必须给出模型能直接 read 的绝对路径。
    expect(receipt.page_path_absolute).toBe(join(root, 'kb', receipt.page_path));
    expect(receipt.kb_root).toBe(join(root, 'kb'));
    expect(existsSync(receipt.page_path_absolute!)).toBe(true);
    expect(readFileSync(receipt.page_path_absolute!, 'utf8')).toContain('# local publication');
  });
});

describe('§3.4 git diff-tree 是只读命令', () => {
  const repo = '/ws/repo';

  it('DT 与只读角色的写护栏都放行 diff-tree', () => {
    for (const guard of [buildReadOnlyWriteGuard(repo), buildDTWriteGuard(repo, 'ch_1')]) {
      expect(guard({ name: 'bash', arguments: { command: 'git diff-tree --no-commit-id --name-status -r 98a0e3c' } } as never)).toBeUndefined();
      expect(guard({ name: 'bash', arguments: { command: 'git -C ' + repo + ' diff-tree --no-commit-id --name-status -r 98a0e3c' } } as never)).toBeUndefined();
    }
  });

  it('diff-tree 带 --output 写文件时仍然被拒', () => {
    for (const guard of [buildReadOnlyWriteGuard(repo), buildDTWriteGuard(repo, 'ch_1')]) {
      expect(guard({ name: 'bash', arguments: { command: 'git diff-tree --no-commit-id --name-status -r 98a0e3c --output=/tmp/leak.txt' } } as never))
        .toMatch(/输出参数写文件/);
    }
  });

  it('内联脚本里的 diff-tree 写输出文件同样被拒（只读动词 + 输出选项 = 写）', () => {
    const strict = buildReadOnlyWriteGuard(repo);
    const dt = buildDTWriteGuard(repo, 'ch_1');
    const commands = [
      'node -e "execSync(\'git diff-tree --no-commit-id --name-status -r 98a0e3c --output=/tmp/leak.txt\')"',
      'python3 -c "subprocess.run([\'git\',\'diff-tree\',\'--output=/tmp/leak.txt\'])"',
    ];
    for (const command of commands) {
      expect(strict({ name: 'bash', arguments: { command } } as never), command).toMatch(/输出参数写文件/);
      expect(dt({ name: 'bash', arguments: { command } } as never), command).toMatch(/输出参数写文件/);
    }
    // 只读内联脚本在 DT 的 repo-code 写面仍然放行（护栏不许把只读探查误拒）。
    expect(dt({ name: 'bash', arguments: { command: 'node -e "execSync(\'git show --stat 98a0e3c\')"' } } as never)).toBeUndefined();
    expect(dt({ name: 'bash', arguments: { command: 'python3 -c "subprocess.run([\'git\',\'show\',\'--stat\'])"' } } as never)).toBeUndefined();
  });

  it('变更类 git 动词仍然被拒（白名单只加不改）', () => {
    const guard = buildReadOnlyWriteGuard(repo);
    for (const command of [
      'git commit -m x',
      'git checkout main',
      'git branch -f main',
      'git push origin main',
      'git stash push',
      'git merge main',
      'git reset --hard HEAD',
      'git rm --cached src/index.ts',
    ]) {
      expect(guard({ name: 'bash', arguments: { command } } as never), command).toMatch(/Git 只读护栏/);
    }
  });
});
