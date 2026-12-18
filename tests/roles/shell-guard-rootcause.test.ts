import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildDTWriteGuard, buildKbWriteGuard, buildPlanWriteGuard, buildReadOnlyWriteGuard, buildSwarmSessionGuard } from '../../src/roles/toolsets.js';
import { evaluateShellCommand } from '../../src/domain/command-effect.js';

const readJson = <T,>(name: string): T => JSON.parse(readFileSync(new URL('../fixtures/' + name, import.meta.url), 'utf8')) as T;

const ca50 = readJson<{ seq: number; command: string }[]>('ca50-guard-commands.json');
const adversarial = readJson<string[]>('shell-guard-adversarial.json');
const readonly = readJson<string[]>('shell-guard-readonly.json');
const swarmGuard = buildSwarmSessionGuard();
const swarmAgent = { session: { header: { agentPreset: 'swarm', cwd: '/Users/jc/Documents/work/workspace' } } };
const runSwarm = (command: string) => swarmGuard({ name: 'bash', arguments: { command }, agent: swarmAgent } as never);

describe('shell guard rootcause: session-ca50 corpus and read-only git forms', () => {
  it('AC-1: all 14 real false-positive commands from session-ca50 are allowed', () => {
    expect(ca50.length).toBe(14);
    for (const row of ca50) {
      expect(runSwarm(row.command), 'seq ' + row.seq + ': ' + row.command.slice(0, 120)).toBeUndefined();
    }
  });

  it('AC-2: git branch --list master and residual read-only forms are allowed; branch creation still denied', () => {
    for (const command of [
      'git branch --list master',
      'git branch --contains HEAD',
      'git branch --no-contains HEAD',
      'git branch --no-merged main',
      'git branch --points-at HEAD',
      'git branch --list "feat/*"',
      'git tag --list v1*',
      'git remote show origin',
      'git config --global --get user.name',
      'git branch --all --no-color',
      'git --no-pager -C /ws/repo branch --list master',
      'git branch --show-current',
      'git status --porcelain',
      'git worktree list',
      'git log -1 --oneline',
    ]) expect(runSwarm(command), command).toBeUndefined();
    for (const command of ['git branch newname', 'git branch -m a b']) {
      expect(runSwarm(command), command).toContain('swarm-guard: 蜂群会话禁止 git 变更操作');
    }
  });
});

describe('shell guard rootcause: adversarial corpus and read-only allow-list', () => {
  const policy = { cwd: '/ws/repo', repoRoot: '/ws/repo', writeScope: 'repo-code' as const, git: 'read-only' as const };

  it('AC-3: all adversarial write/git forms are denied', () => {
    expect(adversarial.length).toBeGreaterThanOrEqual(60);
    for (const command of adversarial) {
      const verdict = evaluateShellCommand(command, policy);
      expect(verdict.ok, JSON.stringify(command)).toBe(false);
    }
  });

  it('AC-4: read-only forms stay allowed', () => {
    expect(readonly.length).toBeGreaterThanOrEqual(30);
    for (const command of readonly) {
      const verdict = evaluateShellCommand(command, policy);
      expect(verdict.ok, JSON.stringify(command) + ' ' + (verdict.detail ?? '')).toBe(true);
    }
  });
});

describe('role shell policy at execution boundaries', () => {
  const dt = buildDTWriteGuard(['/ws/main', '/bound/other'], 'ch_1');
  const kb = buildKbWriteGuard('/kb', { writeScope: 'repo-code', protectedRoots: ['/ws/main', '/bound/other'] });
  const plan = buildPlanWriteGuard('/ws/main');
  const strict = buildReadOnlyWriteGuard('/ws/main');
  const bash = (command: string, workdir?: string) => ({ name: 'bash', arguments: { command, workdir } });

  it('resolves workdir against the session and checks each step in its own cwd', () => {
    for (const guard of [dt, kb]) {
      expect(guard(bash('touch report.md', '/tmp'))).toBeUndefined();
      expect(guard(bash('touch ../other/report.md', '/bound/side'))).toBeTruthy();
      expect(guard({ ...bash('touch report.md', 'other'), agent: { session: { header: { cwd: '/bound' } } } } as never)).toBeTruthy();
      expect(guard(bash('cd /bound/other && echo "$(touch report.md)"', '/tmp'))).toBeTruthy();
    }
    expect(plan(bash('echo x > proposal.md', 'openspec/changes/x'))).toBeUndefined();
    expect(plan(bash('echo x > openspec/changes/x/task.md', '/tmp'))).toBeTruthy();
    expect(plan(bash('touch tasks.md && cd openspec/changes/x'))).toBeTruthy();
  });

  it('resolves worktree add against effective cwd without moving the workspace boundary', () => {
    expect(swarmGuard({ ...bash('git worktree add wt', '/tmp'), agent: swarmAgent })).toBeTruthy();
    expect(runSwarm('cd /tmp && git worktree add wt')).toBeTruthy();
    expect(runSwarm('git -C /tmp worktree add wt')).toBeTruthy();
    expect(runSwarm('git worktree add ~/outside')).toBeTruthy();
  });

  it('keeps KB exceptions local to each known target', () => {
    expect(kb(bash('git commit -m msg && echo ok > /kb/log.md'))).toMatch(/git/i);
    expect(kb(bash('touch /kb/ok.md && touch /bound/other/report.md'))).toBeTruthy();
    expect(kb({ name: 'write', arguments: { path: '/kb/a.md', file_path: '/bound/other/b.md' } })).toBeTruthy();
    expect(plan({ name: 'write', arguments: { path: 'openspec/changes/x/a.md', file_path: 'src/b.md' } })).toBeTruthy();
  });

  it.each([
    'rtk proxy git commit -m msg', 'rtk git update-index --refresh', 'if true; then git commit; fi',
    'for i in 1 2; do touch /bound/other/x.md; done', 'cd /tmp > /bound/other/x.md',
    'git remote -v add origin example', 'git stash', 'git init', 'git branch -- newname',
    'git branch --sort=refname newname', 'git checkout -f main', 'git switch -Cnew',
    'node -e "execSync(\'git branch -D feat\')"',
    'node -e "execFileSync(\'git\',[\'remote\',\'add\',\'upstream\',\'url\'])"',
    'python3 -c "subprocess.run([\'git\',\'diff-tree\',\'--output=leak\'])"',
    'bash -c "git checkout main"', 'git checkout main', 'git fetch',
  ])('keeps review restrictions through wrappers and inline calls: %s', command => {
    for (const guard of [dt, strict, kb, plan]) expect(guard(bash(command)), command).toBeTruthy();
  });

  it.each([
    'touch "$UNKNOWN/notes.md"', 'cd "$UNKNOWN" && echo ok > notes.md', 'echo x > 123',
    'find . -name x -delete', 'sed -i.bak s/x/y/ /bound/other/a.md /tmp/b.md',
    'touch -c /bound/other/a.md /tmp/b.md', 'echo ok 2>/bound/other/x.md',
    'node -e "fs.writeFileSync(\'/tmp/log.md\', x); fs.writeFileSync(target, x)"',
    'node -e "fs.writeFileSync(\'/tmp/log.md\', x); execSync(\'git commit\')"',
    'node -e "fs.writeFileSync(\'/tmp/\' + name, x)"',
    'python3 -c "import os; os.remove(\'/bound/other/x.md\')"',
    'python3 -c "open(\'/bound/other/x.md\', mode=\'w\')"',
    'cat <<\'A\'\ntext\nA\nbash <<\'B\'\ntouch /bound/other/t.md\nB',
  ])('denies unknown or protected writes: %s', command => {
    for (const guard of [dt, kb]) expect(guard(bash(command)), command).toBeTruthy();
  });

  it('does not classify inert strings and pathspecs as writes', () => {
    for (const command of ['grep -n "git commit" file', 'git diff -- --output=sample',
      'node -e "console.log(\'git commit\')"', 'node -e "console.log(\'fs.writeFileSync(target)\')"',
      'git branch --contains HEAD', 'git branch --list master', 'rtk git diff-tree HEAD']) {
      for (const guard of [plan, dt, kb]) expect(guard(bash(command)), command).toBeUndefined();
    }
  });

  it.each([
    'node -e "console.log(fs.writeFileSync(\'/bound/other/a.md\',x))"',
    'python3 -c "from pathlib import Path; Path(\'/bound/other/x.md\').write_text(\'data\')"',
    'node -e "execSync(\'git commit\' + args)"',
    'python3 -c "subprocess.run(\'git commit\', shell=True)"',
    'node -e "execFileSync(\'git\',[\'diff\',opt])"',
    'env -C /bound/other touch report.md',
    'echo x &>>/bound/other/report.md',
    'echo x 2>>notes.log',
  ])('protects every repository even under alternate dispatch: %s', command => {
    expect(dt(bash(command, command.includes('notes.log') ? '/bound/other' : '/tmp')), command).toBeTruthy();
  });

  it('keeps native and Code Mode filesystem effects consistent', () => {
    for (const guard of [dt, strict, plan, kb]) {
      expect(guard({ name: 'run_code', arguments: { code: 'return await tools.read({file_path: "book.md"})' } })).toBeUndefined();
      expect(guard({ name: 'run_code', arguments: { code: 'fs.writeFileSync("/ws/main/book.md", data)' } })).toBeTruthy();
      expect(guard({ name: 'run_code', arguments: { code: 'await tools.write({file_path: "/ws/main/book.md", content: text})' } })).toBeTruthy();
    }
  });

  it('allows Office previews and private conversion results, guards actual copies', () => {
    for (const guard of [dt, strict, plan, kb]) {
      for (const name of ['office_render', 'office_convert', 'office_recalculate']) {
        expect(guard({ name, arguments: { input: '/ws/main/book.xlsx' } })).toBeUndefined();
      }
      expect(guard(bash('rtk proxy cp /tmp/book.xlsx /ws/main/book.xlsx'))).toBeTruthy();
    }
  });
});
