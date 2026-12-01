import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { git } from '../.agents/skills/bifang-git-release/scripts/repository.mjs';

function fixture(t, base = 'master') {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bifang-branches-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', BIFANG_PR_CLI: '' };
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const root = path.join(scratch, 'alice');
  const remote = path.join(scratch, 'remote.git');
  run(scratch, 'init', '--bare', '--template=', '--initial-branch=' + base, remote);
  run(scratch, 'clone', '--template=', remote, root);
  const identity = cwd => {
    run(cwd, 'config', 'user.name', 'Developer');
    run(cwd, 'config', 'user.email', 'dev@example.test');
  };
  identity(root);
  const write = (cwd, file, message) => {
    fs.writeFileSync(path.join(cwd, file), message);
    run(cwd, 'add', '--', file);
    run(cwd, 'commit', '-m', message);
    return run(cwd, 'rev-parse', 'HEAD');
  };
  const driver = git({ root, env });
  write(root, 'initial', 'Initial version');
  assert.throws(() => driver.planBranch({ type: 'fixed', summary: '初始' }), /请先推送初始主分支/u);
  run(root, 'push', 'origin', base);
  const bob = path.join(scratch, 'bob');
  run(scratch, 'clone', '--template=', remote, bob);
  identity(bob);
  return { scratch, env, root, bob, remote, driver, write, run, base };
}

test('classified branch pulls remote primary, retains existing hooks, and describes the full diverged PR diff', t => {
  const { env, root, bob, driver, write, run, base } = fixture(t);
  const primary = write(bob, 'remote-change', 'Previously merged work');
  run(bob, 'push', 'origin', base);
  const source = { type: 'feature', summary: '导出 CSV', date: '2026-12-01' };
  const preview = driver.planBranch(source);
  assert.equal(preview.branch, 'feature-20261201-导出-CSV');
  assert.equal(preview.baseHead, primary);
  assert.equal(run(root, 'branch', '--show-current'), base);
  const supportsConfig = run(root, '--version').match(/git version (\d+)\.(\d+)/u);
  if (Number(supportsConfig[1]) > 2 || Number(supportsConfig[2]) >= 54) {
    const existing = path.join(root, '.git', 'hooks', 'prepare-commit-msg');
    fs.mkdirSync(path.dirname(existing), { recursive: true });
    fs.writeFileSync(existing, '#!/bin/sh\ntouch "$(git rev-parse --git-dir)/existing-hook-ran"\n', { mode: 0o755 });
  }
  const created = driver.createBranch(preview);
  assert.equal(created.base, 'master');
  assert.equal(created.head, primary);
  assert.equal(run(root, 'rev-parse', 'FETCH_HEAD'), primary);
  const featureHead = write(root, 'export', '支持导出');
  assert.match(run(root, 'log', '-1', '--format=%B'), /^支持导出\n\nBifang-Change-Type: feature$/u);
  if (fs.existsSync(path.join(root, '.git', 'bifang-classify-commit'))) assert.ok(fs.existsSync(path.join(root, '.git', 'existing-hook-ran')));
  write(bob, 'later', 'A different developer task');
  run(bob, 'push', 'origin', base);
  const pr = driver.describePullRequest('origin', { branch: created.branch, head: featureHead, body: '用户可以导出明细。' });
  assert.deepEqual(pr.files, ['A\texport']);
  assert.equal(pr.commits.length, 1);
  assert.match(pr.title, /^feat: 支持导出$/u);
  assert.match(pr.body, /用户可以导出明细。/u);
  assert.match(pr.body, /Bifang-Change-Type: feature/u);
  assert.throws(() => driver.pushBranch('origin', { branch: created.branch, head: featureHead }), /配置兼容 gh/u);
  assert.equal(run(root, 'ls-remote', 'origin', 'refs/heads/' + created.branch), '');
  assert.throws(() => driver.planBranch(source), /同名分支/u);
  assert.throws(() => driver.planBranch({ ...source, date: '2026-02-30' }), /日期/u);
  assert.throws(() => driver.describePullRequest('origin', { branch: created.branch, head: featureHead, base: created.branch }), /目标不能/u);
  env.BIFANG_PR_CLI = path.join(root, '.git', 'missing-cli');
  assert.throws(() => driver.pushBranch('origin', { branch: created.branch, head: featureHead }, pr), /未找到 PR 工具/u);
  assert.equal(run(root, 'ls-remote', 'origin', 'refs/heads/' + created.branch), '');
});

test('branch classification corrects a copied trailer, preserves body examples and rejects ambiguous duplicate trailers', t => {
  const { root, driver, run } = fixture(t);
  driver.createBranch(driver.planBranch({ type: 'feature', summary: 'export', date: '2026-12-01' }));
  run(root, 'config', 'trailer.separators', '=');
  const body = '示例中的分类行应完整保留。\nBifang-Change-Type: reconstructor\n这是示例的末尾。';
  const message = '支持导出\n\n' + body + '\n\nReviewed-by: Reviewer\nBifang-Change-Type: fixed';
  run(root, 'commit', '--allow-empty', '-m', message);
  assert.equal(run(root, 'log', '-1', '--format=%B'), message.replace(/fixed$/u, 'feature'));
  const trailer = '--format=%(trailers:key=Bifang-Change-Type,valueonly,separator=%x2C)';
  assert.equal(run(root, '-c', 'trailer.separators=:', 'log', '-1', trailer), 'feature');
  const head = run(root, 'rev-parse', 'HEAD');
  assert.throws(() => run(root, 'commit', '--allow-empty', '-m', message + '\nbifang-change-type: reconstructor'),
    /重复的 Bifang-Change-Type/u);
  assert.equal(run(root, 'rev-parse', 'HEAD'), head);
});

test('cleanup compares reviewed tips, keeps dirty/occupied and divergent branches, and proves exact squash PR before deletion', t => {
  const { scratch, env, root, bob, driver, write, run, base } = fixture(t, 'main');
  for (const branch of ['integrated', 'changed', 'mismatched', 'local-only', 'work/held', 'release', 'billing_server/beta', 'billing_server/release', 'cross-fork']) run(root, 'branch', branch);
  run(root, 'push', 'origin', 'integrated', 'changed', 'mismatched', 'work/held', 'release', 'HEAD:refs/heads/remote-only');
  run(root, 'switch', 'mismatched');
  write(root, 'local', 'Never pushed');
  run(root, 'switch', '-c', 'fixed-20261201-squashed', base);
  const tip = write(root, 'bug', 'Fix bug');
  run(root, 'push', 'origin', 'HEAD');
  run(root, 'switch', base);
  run(root, 'merge', '--squash', 'fixed-20261201-squashed');
  run(root, 'commit', '-m', 'Squash fix');
  run(root, 'push', 'origin', base);
  const merged = run(root, 'rev-parse', 'HEAD');
  run(root, 'branch', '-f', 'cross-fork', tip);
  const mock = path.join(scratch, 'pr-cli');
  fs.writeFileSync(mock, `#!/usr/bin/env node
const args = process.argv.slice(2);
const branch = args[args.indexOf('--head') + 1];
process.stdout.write(JSON.stringify([{ number: 8, baseRefName: 'main', headRefName: branch, headRefOid: ${JSON.stringify(tip)}, mergeCommit: { oid: ${JSON.stringify(merged)} }, isCrossRepository: branch === 'cross-fork' }]));
`, { mode: 0o755 });
  env.BIFANG_PR_CLI = mock;
  run(root, 'switch', 'work/held');
  fs.writeFileSync(path.join(root, 'initial'), 'uncommitted');
  const plan = driver.planCleanup('origin');
  assert.deepEqual(plan.candidates.map(item => item.branch), ['changed', 'fixed-20261201-squashed', 'integrated', 'local-only', 'remote-only']);
  assert.equal(plan.candidates.find(item => item.branch === 'fixed-20261201-squashed').mergedPr.mergeHead, merged);
  run(bob, 'fetch', 'origin');
  run(bob, 'switch', 'changed');
  const later = write(bob, 'unmerged', 'Second developer continues the task');
  run(bob, 'push', 'origin', 'changed');
  assert.throws(() => driver.cleanBranches(plan), /已变化/u);
  const finalPlan = driver.planCleanup('origin');
  const cleaned = driver.cleanBranches(finalPlan);
  assert.deepEqual(cleaned.deleted.map(item => item.branch), ['fixed-20261201-squashed', 'integrated', 'local-only', 'remote-only']);
  for (const branch of ['fixed-20261201-squashed', 'integrated', 'local-only', 'remote-only']) {
    assert.equal(run(root, 'branch', '--list', branch), '');
    assert.equal(run(root, 'ls-remote', 'origin', 'refs/heads/' + branch), '');
  }
  assert.equal(run(root, 'ls-remote', 'origin', 'refs/heads/changed').split(/\s/u)[0], later);
  assert.equal(fs.readFileSync(path.join(root, 'initial'), 'utf8'), 'uncommitted');
  assert.ok(run(root, 'branch', '--list', 'mismatched'));
  assert.ok(run(root, 'branch', '--list', 'cross-fork'));
});

test('cleanup leaves a branch owned by a detached bisect worktree intact', t => {
  const { root, driver, run, write } = fixture(t, 'main');
  const first = run(root, 'rev-parse', 'HEAD');
  write(root, 'second', 'Second revision');
  write(root, 'third', 'Third revision');
  run(root, 'push', 'origin', 'main');
  run(root, 'switch', '-c', 'in-use');
  run(root, 'push', 'origin', 'in-use');
  run(root, 'bisect', 'start', 'HEAD', first);
  assert.equal(run(root, 'branch', '--show-current'), '');
  assert.ok(driver.planCleanup('origin').skipped.some(item => item.branch === 'in-use' && item.reason === '工作树已检出'));
  driver.cleanBranches(driver.planCleanup('origin'));
  run(root, 'bisect', 'reset');
  assert.equal(run(root, 'branch', '--show-current'), 'in-use');
});

test('remote deletion is atomic when another developer advances a branch during push', t => {
  const { env, root, bob, driver, write, run } = fixture(t, 'main');
  for (const branch of ['merged-a', 'merged-b']) run(root, 'branch', branch);
  run(root, 'push', 'origin', 'merged-a', 'merged-b');
  const plan = driver.planCleanup('origin');
  assert.deepEqual(plan.candidates.map(x => x.branch), ['merged-a', 'merged-b']);
  run(bob, 'switch', '-c', 'continuation');
  const other = write(bob, 'concurrent', 'A new unmerged commit');
  const hook = path.join(root, '.git', 'hooks', 'pre-push');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  env.BIFANG_TEST_PEER = bob;
  fs.writeFileSync(hook, '#!/bin/sh\nexec git -C "$BIFANG_TEST_PEER" push origin HEAD:refs/heads/merged-b\n', { mode: 0o755 });
  assert.throws(() => driver.cleanBranches(plan), /failed|rejected|lock ref/u);
  assert.equal(run(root, 'ls-remote', 'origin', 'refs/heads/merged-b').split(/\s/u)[0], other);
  assert.ok(run(root, 'ls-remote', 'origin', 'refs/heads/merged-a'));
  assert.ok(run(root, 'branch', '--list', 'merged-a'));
  assert.ok(run(root, 'branch', '--list', 'merged-b'));
});
