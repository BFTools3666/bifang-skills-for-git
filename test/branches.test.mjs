import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { branchDriver, installRustHook } from '../.agents/skills/bifang-git-release/scripts/branches.mjs';
import { git } from '../.agents/skills/bifang-git-release/scripts/repository.mjs';
import { runGit } from '../.agents/skills/desktop-configure-git-commits/scripts/configure_git_commit.mjs';

function fixture(t, base = 'master') {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bifang-branches-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const globalConfig = path.join(scratch, 'gitconfig');
  fs.writeFileSync(globalConfig, '');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', BIFANG_PR_CLI: '' };
  delete env.GIT_EDITOR;
  delete env.VISUAL;
  delete env.EDITOR;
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
  assert.equal(created.localBaseHead, primary);
  assert.equal(run(root, 'rev-parse', base), primary);
  assert.equal(run(root, 'rev-parse', 'origin/' + base), primary);
  assert.equal(run(root, 'rev-parse', 'FETCH_HEAD'), primary);
  const featureHead = write(root, 'export', '支持导出');
  assert.match(run(root, 'log', '-1', '--format=%B'), /^支持导出\n\nBifang-Change-Type: feature$/u);
  if (fs.existsSync(path.join(root, '.git', 'bifang-classify-commit'))) assert.ok(fs.existsSync(path.join(root, '.git', 'existing-hook-ran')));
  write(bob, 'later', 'A different developer task');
  run(bob, 'push', 'origin', base);
  const pr = driver.describePullRequest('origin', { branch: created.branch, head: featureHead, body: '用户可以导出明细。' });
  assert.deepEqual(pr.files, ['A\texport']);
  assert.deepEqual(driver.branchChanges(pr.baseHead, featureHead, { fromMergeBase: true }), ['export']);
  assert.equal(driver.branchChanges(pr.baseHead, featureHead), null);
  assert.equal(pr.commits.length, 1);
  assert.match(pr.title, /^feat: 支持导出$/u);
  assert.match(pr.body, /用户可以导出明细。/u);
  assert.match(pr.body, /Bifang-Change-Type: feature/u);
  // 非 GitHub 远端且未配置 PR CLI 时不拦截推送，PR 记为跳过并说明原因。
  assert.equal(driver.createPullRequest('origin', pr).status, 'skipped');
  assert.match(driver.createPullRequest('origin', pr).reason, /手动创建 PR/u);
  assert.equal(run(root, 'ls-remote', 'origin', 'refs/heads/' + created.branch), '');
  assert.throws(() => driver.planBranch(source), /同名分支/u);
  assert.throws(() => driver.planBranch({ ...source, date: '2026-02-30' }), /日期/u);
  assert.throws(() => driver.describePullRequest('origin', { branch: created.branch, head: featureHead, base: created.branch }), /目标不能/u);
  env.BIFANG_PR_CLI = path.join(root, '.git', 'missing-cli');
  assert.throws(() => driver.pushBranch('origin', { branch: created.branch, head: featureHead }, pr), /未找到 PR 工具/u);
  assert.equal(run(root, 'ls-remote', 'origin', 'refs/heads/' + created.branch), '');
});

test('oversized PR bodies retain change summaries and full preview metadata', t => {
  const { root, driver, run } = fixture(t, 'main');
  const branch = 'feature-20261211-large-change';
  run(root, 'switch', '-c', branch);
  for (let index = 0; index < 500; index++) {
    fs.writeFileSync(path.join(root, `file-${index}-${'a'.repeat(130)}`), '');
  }
  run(root, 'add', '.');
  run(root, 'commit', '-m', 'Import assets');
  const position = { branch, head: driver.oid('HEAD') };

  const pr = driver.describePullRequest('origin', { ...position, body: '增加资源。' });
  assert.ok(Buffer.byteLength(pr.body) <= 65_536);
  assert.equal(pr.files.length, 500);
  assert.match(pr.body, /增加资源。/u);
  assert.match(pr.body, /Import assets/u);
  assert.match(pr.body, /500 个文件/u);
  assert.match(pr.body, /Bifang-Change-Type: feature$/u);

  const expanded = driver.describePullRequest('origin', { ...position, body: '🎉'.repeat(20_000) });
  assert.ok(Buffer.byteLength(expanded.body) <= 65_536);
  assert.doesNotMatch(expanded.body, /\uFFFD/u);
  assert.match(expanded.body, /已省略正文末尾/u);
  assert.match(expanded.body, /Bifang-Change-Type: feature$/u);

  const message = path.join(root, '.git', 'long-message');
  fs.writeFileSync(message, 'x'.repeat(70_000));
  run(root, 'commit', '--allow-empty', '-F', message);
  const commitPr = driver.describePullRequest('origin', { branch, head: driver.oid('HEAD'), title: 'Import assets' });
  assert.ok(Buffer.byteLength(commitPr.body) <= 65_536);
  assert.equal(commitPr.commits.length, 2);
  assert.match(commitPr.body, /2 条提交/u);
});

test('Rust checks preserve existing pre-commit hooks and work with legacy file hooks', t => {
  const { root, env, run, driver } = fixture(t);
  const common = fs.realpathSync(path.join(root, '.git'));
  const hook = path.join(common, 'hooks', 'pre-commit');
  const existing = '#!/bin/sh\necho existing >> trace\n';
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, existing, { mode: 0o755 });
  const legacy = (args, options) => args.includes('hook') && args.includes('list')
    ? { returncode: 1, stdout: '' } : runGit(root, args, { ...options, env });
  const scripts = { 'deslop.mjs': Buffer.from("import { appendFileSync } from 'node:fs'; appendFileSync('trace', 'rust\\n');"),
    'lifecycle-io.mjs': Buffer.alloc(0), 'cargo_device_config.mjs': Buffer.alloc(0) };
  assert.throws(() => installRustHook(legacy, common, scripts), /已有提交 hook/u);
  assert.equal(fs.readFileSync(hook, 'utf8'), existing);
  const configured = runGit(root, ['hook', 'list', 'pre-commit'], { env, check: false }).returncode === 0;
  if (configured) {
    driver.installRustHook(scripts);
    driver.installRustHook(scripts);
    assert.equal(fs.readFileSync(hook, 'utf8'), existing);
  } else {
    fs.unlinkSync(hook);
    installRustHook(legacy, common, scripts);
  }
  fs.writeFileSync(path.join(root, 'probe.rs'), '');
  run(root, 'add', 'probe.rs');
  run(root, 'commit', '-m', 'Run both hooks');
  assert.deepEqual(fs.readFileSync(path.join(root, 'trace'), 'utf8').trim().split(/\r?\n/u).sort(),
    configured ? ['existing', 'rust'] : ['rust']);

  const next = path.join(root, 'other.git');
  run(root, 'init', '--template=', next);
  const older = (args, options) => args.includes('hook') && args.includes('list')
    ? { returncode: 1, stdout: '' } : runGit(next, args, { ...options, env });
  installRustHook(older, fs.realpathSync(path.join(next, '.git')), scripts);
  git({ root: next, env }).installRustHook(scripts);
  fs.writeFileSync(path.join(next, 'Cargo.toml'), '');
  run(next, 'add', 'Cargo.toml');
  run(next, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Upgraded Git');
  assert.equal(fs.readFileSync(path.join(next, 'trace'), 'utf8').trim(), 'rust');
});

test('source check installs once, refreshes in place and propagates failures', t => {
  const { root, run, driver } = fixture(t);
  const install = code => driver.installNshHook({
    'lifecycle-io.mjs': Buffer.from('export const status = ' + code + ';'),
    'nsh-pack-files.mjs': Buffer.from("export { status } from './lifecycle-io.mjs';"),
    'nsh-precommit.mjs': Buffer.from("import { status } from './nsh-pack-files.mjs'; import { appendFileSync } from 'node:fs'; appendFileSync('trace', 'nsh\\n'); process.exit(status);"),
    'sources.json': Buffer.from('{}'),
  });
  install(1);
  const key = 'hook.bifang-nsh.command';
  const configured = fs.existsSync(path.join(root, '.git/bifang-nsh'));
  if (configured) run(root, 'config', '--local', key, 'sh "$(git rev-parse --git-common-dir)/bifang-nsh"');
  install(1);
  if (configured) assert.match(run(root, 'config', '--get', key), /exec node \.git\/bifang-nsh-check\//u);
  const before = driver.oid('HEAD');
  assert.throws(() => run(root, 'commit', '--allow-empty', '-m', 'Rejected'));
  assert.equal(driver.oid('HEAD'), before);
  install(0);
  run(root, 'commit', '--allow-empty', '-m', 'Accepted');
  assert.equal(fs.readFileSync(path.join(root, 'trace'), 'utf8'), 'nsh\nnsh\n');
  if (configured) {
    run(root, 'config', '--local', key, 'echo custom');
    assert.throws(() => install(0), /配置已被占用/u);
    assert.equal(run(root, 'config', '--get', key).trim(), 'echo custom');
  }
});

test('branch creation uses the default file hook when configured hooks are unavailable', t => {
  const { root, env, driver, run, base } = fixture(t);
  const head = driver.oid('HEAD');
  const legacy = branchDriver({
    run: (args, options) => args.includes('hook') && args.includes('list')
      ? { returncode: 1, stdout: '' } : runGit(root, args, { ...options, env }),
    oid: driver.oid,
    inspectBranch: driver.inspectBranch,
    mainBranch: () => base,
    remoteRefs: () => new Map([['refs/heads/' + base, head]]),
    fetchObjects() {},
    commonDir: fs.realpathSync(path.join(root, '.git')),
  });
  const plan = legacy.planBranch({ type: 'feature', summary: 'legacy hook', date: '2026-12-01', sourceHead: head });
  legacy.createBranch(plan);
  assert.equal(run(root, 'branch', '--show-current'), plan.branch);
  assert.ok(fs.existsSync(path.join(root, '.git', 'hooks', 'prepare-commit-msg')));
  run(root, 'commit', '--allow-empty', '-m', 'Legacy hook');
  assert.match(run(root, 'log', '-1', '--format=%B'), /Bifang-Change-Type: feature/u);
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

test('large literal baselines roll back both sides of a rename and commit once without unrelated staging', t => {
  const { root, driver, run } = fixture(t);
  const position = driver.inspectBaseline();
  // 转义后的创建摘要也超过 spawnSync 默认的 1 MiB 输出上限。
  run(root, 'config', 'core.quotePath', 'true');
  const names = Array.from({ length: 1200 }, (_, index) => `member ${index} ${'长'.repeat(74)}`);
  const paths = ['initial', ...names, 'changed [1]'];
  assert.ok(paths.join(' ').length > 32_767);
  fs.renameSync(path.join(root, 'initial'), path.join(root, 'changed [1]'));
  for (const name of names) fs.writeFileSync(path.join(root, name), name);
  fs.writeFileSync(path.join(root, 'changed 1'), 'unrelated');
  run(root, 'add', '--', 'changed 1');
  assert.deepEqual(driver.baselineFiles(paths), [...paths].sort());
  assert.deepEqual(driver.changedBaselinePaths(paths), [...paths].sort());

  const hook = path.join(root, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho reject-large-baseline >&2\nexit 1\n', { mode: 0o755 });
  assert.throws(() => driver.baseline({ paths, position }), /reject-large-baseline/u);
  assert.deepEqual(driver.inspectBaseline(), position);
  assert.equal(run(root, 'diff', '--cached', '--name-only', '--no-renames'), 'changed 1');

  fs.unlinkSync(hook);
  const head = driver.baseline({ paths, position });
  assert.equal(driver.oid('HEAD^'), position.head);
  assert.deepEqual(driver.committedPaths(head, paths), new Set(paths.slice(1)));
  assert.equal(run(root, 'status', '--porcelain'), 'A  "changed 1"');
});

test('Windows baseline commits the exact renamed case and preserves staging on rejection and a branch race', {
  skip: process.platform !== 'win32',
}, t => {
  const { scratch, root, env, driver, run, write } = fixture(t);
  run(root, 'config', 'core.ignorecase', 'true');
  const plan = driver.planBranch({ type: 'feature', summary: 'agent-rules', date: '2026-12-01' });
  driver.createBranch(plan);
  const original = 'Original Agent rules\nPreserve project boundaries.\nKeep native test evidence.\n';
  const head = write(root, 'aGenTs.md', original);
  const previous = path.join(root, 'aGenTs.md');
  fs.renameSync(previous, path.join(scratch, 'old-rules'));
  const migrated = original + 'Migrated Agent rule\n';
  fs.writeFileSync(path.join(root, 'AGENTS.md'), migrated);
  fs.writeFileSync(path.join(root, 'unrelated'), 'Unrelated work\n');
  run(root, 'add', '--', 'unrelated');

  const hooks = path.join(root, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  const preCommit = path.join(hooks, 'pre-commit');
  fs.writeFileSync(preCommit, '#!/bin/sh\necho forced-baseline-refusal >&2\nexit 1\n', { mode: 0o755 });
  const caseSensitive = true;
  const paths = driver.baselineFiles(['aGenTs.md', 'AGENTS.md'], { caseSensitive });
  assert.deepEqual(paths, ['AGENTS.md', 'aGenTs.md']);
  const baseline = { paths, position: driver.inspectBaseline(), caseSensitive, caseRemovedPaths: ['aGenTs.md'] };
  assert.throws(() => driver.baseline(baseline), /forced-baseline-refusal/u);
  assert.equal(driver.oid('HEAD'), head);
  assert.equal(run(root, 'diff', '--cached', '--name-only'), 'unrelated');
  assert.equal(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), migrated);

  env.BIFANG_TEST_BASELINE_BRANCH = plan.branch;
  fs.writeFileSync(preCommit, '#!/bin/sh\ntest "$(git symbolic-ref --short HEAD)" = "$BIFANG_TEST_BASELINE_BRANCH"\n', { mode: 0o755 });
  assert.equal(driver.baseline(baseline), driver.oid('HEAD'));
  assert.equal(run(root, 'ls-tree', '--name-only', 'HEAD', '--', ...paths), 'AGENTS.md');
  assert.equal(run(root, 'show', 'HEAD:AGENTS.md'), migrated.trimEnd());
  assert.match(run(root, 'log', '-1', '--format=%B'), /Bifang-Change-Type: feature/u);
  assert.equal(run(root, 'status', '--porcelain'), 'A  unrelated');

  const position = driver.inspectBaseline();
  const advanced = run(root, 'commit-tree', 'HEAD^{tree}', '-p', position.head, '-m', 'Another developer advances HEAD');
  fs.renameSync(path.join(root, 'AGENTS.md'), path.join(scratch, 'finalized-rules'));
  fs.writeFileSync(previous, migrated);
  const staged = run(root, 'ls-files', '--stage', '-z');
  env.BIFANG_TEST_LIVE_GIT_DIR = run(root, 'rev-parse', '--absolute-git-dir');
  env.BIFANG_TEST_LIVE_REF = 'refs/heads/' + position.branch;
  env.BIFANG_TEST_LIVE_BEFORE = position.head;
  env.BIFANG_TEST_LIVE_ADVANCE = advanced;
  fs.writeFileSync(preCommit, '#!/bin/sh\nexec git --git-dir "$BIFANG_TEST_LIVE_GIT_DIR" update-ref ' +
    '"$BIFANG_TEST_LIVE_REF" "$BIFANG_TEST_LIVE_ADVANCE" "$BIFANG_TEST_LIVE_BEFORE"\n', { mode: 0o755 });
  assert.throws(() => driver.baseline({ ...baseline, position, caseRemovedPaths: ['AGENTS.md'] }), /无法更新已审阅/u);
  assert.equal(driver.oid('HEAD'), advanced);
  assert.equal(run(root, 'ls-tree', '--name-only', 'HEAD', '--', ...paths), 'AGENTS.md');
  assert.equal(run(root, 'ls-files', '--stage', '-z'), staged);
  assert.equal(fs.readFileSync(previous, 'utf8'), migrated);
});

test('sync folds the latest remote master into an existing classified branch without treating the merge as a feature', t => {
  const { root, driver, run, write, bob, base } = fixture(t);
  const { branch } = driver.createBranch(driver.planBranch({ type: 'feature', summary: 'export', date: '2026-12-01' }));
  const head = write(root, 'export', 'Support exports');
  const ownedHook = ['bifang-classify-commit', 'hooks/prepare-commit-msg'].map(file => path.join(root, '.git', file)).find(fs.existsSync);
  const currentHook = fs.readFileSync(ownedHook, 'utf8');
  fs.writeFileSync(ownedHook, '#!/bin/sh\n' + currentHook.slice(currentHook.indexOf('branch=$(')));
  const oldFetchHead = run(root, 'rev-parse', 'FETCH_HEAD');
  const upstream = write(bob, 'remote', 'Fix other behavior');
  run(bob, 'push', 'origin', base);
  const work = path.join(root, 'unfinished');
  fs.writeFileSync(work, 'keep my unsaved work');
  assert.throws(() => driver.syncPrimary({}), /需要干净的工作区/u);
  assert.equal(run(root, 'rev-parse', 'HEAD'), head);
  assert.equal(run(root, 'rev-parse', 'origin/master'), upstream);
  assert.equal(fs.readFileSync(work, 'utf8'), 'keep my unsaved work');
  fs.unlinkSync(work);
  const mergeConfig = 'branch.' + branch + '.mergeOptions';
  const customMerge = '--squash --no-commit -s ours';
  run(root, 'config', mergeConfig, customMerge);
  const result = driver.syncPrimary({});
  assert.deepEqual(result, { status: 'synchronized', branch, remote: 'origin', base, baseHead: upstream,
    head: run(root, 'rev-parse', 'HEAD') });
  assert.deepEqual(run(root, 'show', '-s', '--format=%P').split(' '), [head, upstream]);
  assert.equal(fs.readFileSync(path.join(root, 'remote'), 'utf8'), 'Fix other behavior');
  assert.equal(run(root, 'config', '--get', mergeConfig), customMerge);
  assert.equal(run(root, 'rev-parse', 'FETCH_HEAD'), oldFetchHead);
  assert.doesNotMatch(run(root, 'log', '-1', '--format=%B'), /Bifang-Change-Type/u);
  assert.equal(fs.readFileSync(ownedHook, 'utf8'), currentHook);
  const pr = driver.describePullRequest('origin', result);
  assert.equal(pr.title, 'feat: Support exports');
  assert.deepEqual(pr.files, ['A\texport']);
  assert.match(pr.body, /同步远端主分支 origin\/master/u);
  fs.writeFileSync(work, 'still in progress');
  assert.deepEqual(driver.syncPrimary({}), { ...result, status: 'up-to-date' });
  assert.equal(fs.readFileSync(work, 'utf8'), 'still in progress');
});

test('sync fast-forwards protected branches and preserves local history and merge conflict state', t => {
  const { root, driver, run, write, bob, base } = fixture(t, 'main');
  const reviewedMain = run(root, 'rev-parse', 'HEAD');
  const upstream = write(bob, 'fast-forward', 'Advance main');
  run(bob, 'push', 'origin', base);
  assert.throws(() => driver.syncPrimary({ expectedBaseHead: reviewedMain }), /目标分支已变化，请重新预览/u);
  assert.equal(run(root, 'rev-parse', 'HEAD'), reviewedMain);
  assert.equal(driver.syncPrimary({}).head, upstream);
  const { branch } = driver.createBranch(driver.planBranch({ type: 'fixed', summary: 'conflict', date: '2026-12-01' }));
  run(root, 'switch', base);
  const local = write(root, 'initial', 'Local edit');
  const later = write(bob, 'initial', 'Remote edit');
  run(bob, 'push', 'origin', base);
  assert.throws(() => driver.syncPrimary({}), /--ff-only/u);
  assert.equal(run(root, 'rev-parse', 'HEAD'), local);
  assert.equal(run(root, 'status', '--porcelain'), '');
  run(root, 'switch', branch);
  run(root, 'merge', '--ff-only', base);
  assert.throws(() => driver.syncPrimary({}), {
    code: 'BIFANG_MERGE_CONFLICT', conflicts: ['initial'], message: /保留本地合并现场.*\n- "initial"\n.*merge --continue/u,
  });
  assert.equal(run(root, 'rev-parse', 'HEAD'), local);
  assert.equal(run(root, 'rev-parse', 'MERGE_HEAD'), later);
  assert.match(run(root, 'status', '--porcelain'), /^UU initial$/u);
  fs.writeFileSync(path.join(root, 'initial'), 'Resolved remote and local edits');
  run(root, 'add', '--', 'initial');
  run(root, '-c', 'core.editor=true', 'merge', '--continue');
  assert.match(run(root, 'log', '-1', '--format=%s'), /^同步远端主分支 origin\/main$/u);
  assert.doesNotMatch(run(root, 'log', '-1', '--format=%B'), /Bifang-Change-Type/u);
});

test('sync reports an unconfigured or empty remote and rejects missing or unreachable primary branches', t => {
  const { scratch, root, driver, run, bob } = fixture(t);
  run(root, 'remote', 'remove', 'origin');
  assert.equal(driver.syncPrimary({}).status, 'no-remote');
  const remote = path.join(scratch, 'empty.git');
  run(root, 'init', '--bare', '--template=', '--initial-branch=main', remote);
  run(root, 'remote', 'add', 'upstream', remote);
  assert.equal(driver.syncPrimary({}).status, 'empty-remote');
  run(bob, 'push', remote, 'HEAD:refs/heads/experiment');
  assert.throws(() => driver.syncPrimary({}), /远端不存在所选 main 或 master/u);
  run(bob, 'push', remote, 'HEAD:refs/heads/master');
  assert.throws(() => driver.syncPrimary({ base: 'main' }), /远端不存在所选 main 或 master：main/u);
  run(root, 'remote', 'add', 'unreachable', path.join(scratch, 'missing.git'));
  assert.throws(() => driver.syncPrimary({}), /显式指定已配置/u);
  assert.throws(() => driver.syncPrimary({ remote: 'unreachable' }), /ls-remote.*failed/u);
  assert.equal(driver.syncPrimary({ remote: 'upstream', base: 'master' }).status, 'up-to-date');
});

test('sync refuses a symbolic tracking ref before it can change the local primary', t => {
  const { root, driver, run, write, bob, base } = fixture(t, 'main');
  const tracking = 'refs/remotes/origin/main';
  const head = run(root, 'rev-parse', 'HEAD');
  run(root, 'symbolic-ref', tracking, 'refs/heads/main');
  write(bob, 'upstream', 'Advance main');
  run(bob, 'push', 'origin', base);
  assert.throws(() => driver.syncPrimary({}), /当前为符号引用：refs\/remotes\/origin\/main/u);
  assert.equal(run(root, 'rev-parse', 'HEAD'), head);
  assert.equal(run(root, 'symbolic-ref', tracking), 'refs/heads/main');
  assert.equal(run(root, 'status', '--porcelain'), '');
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
  const mock = path.join(scratch, 'pr cli.mjs');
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

test('release publishes the exact remote master to each selected channel and keeps unrelated branches', t => {
  const { root, bob, driver, write, run, base } = fixture(t);
  const initial = run(root, 'rev-parse', base);
  run(root, 'switch', '-c', 'feature-local');
  const feature = write(root, 'feature', 'Unmerged feature');
  const remoteHead = write(bob, 'remote-change', 'A merged change');
  run(bob, 'push', 'origin', base);
  const source = driver.releaseSource();
  assert.deepEqual(source, { remote: 'origin', branch: 'master', head: remoteHead });
  assert.equal(run(root, 'rev-parse', 'HEAD'), feature);
  assert.equal(run(root, 'rev-parse', base), initial);
  assert.deepEqual(driver.syncReleaseSource(source), { branch: 'master', head: remoteHead });
  for (const channel of ['test', 'beta', 'release']) {
    const tag = 'v1.2.3-' + channel;
    const preview = driver.planReleaseRefs(source, channel, tag);
    const published = driver.publishRelease(source, channel, tag, preview);
    assert.equal(published.remoteSourceHead, remoteHead);
    assert.deepEqual(published.refs, ['refs/heads/' + channel, 'refs/tags/' + tag]
      .map(ref => ({ ref, expected: remoteHead, actual: remoteHead })));
    assert.equal(run(root, 'rev-parse', channel, tag), remoteHead + '\n' + remoteHead);
    assert.equal(run(root, 'status', '--porcelain'), '');
  }
  assert.equal(run(root, 'rev-parse', 'feature-local'), feature);
  assert.equal(run(root, 'rev-parse', 'origin/master'), remoteHead);
  assert.equal(run(bob, 'rev-parse', base), remoteHead);
  run(root, 'switch', '--detach', 'v1.2.3-release');
  assert.deepEqual(driver.inspectTaggedSource('v1.2.3-release'), { branch: null, head: remoteHead, tagged: remoteHead });
});

test('a fix branch uses the exact selected remote primary even when the default points elsewhere', t => {
  const { root, bob, driver, write, run, base } = fixture(t, 'main');
  run(bob, 'switch', '-c', 'master');
  const master = write(bob, 'master', 'Master has another change');
  run(bob, 'push', 'origin', 'master');
  const source = driver.releaseSource('origin', 'master');
  assert.equal(source.head, master);
  const request = { type: 'fixed', summary: 'release-check', date: '2026-12-01', remote: source.remote,
    base: source.branch, sourceHead: source.head };
  const preview = driver.planBranch(request);
  const fixed = driver.createBranch(preview);
  assert.equal(fixed.head, master);
  assert.equal(fixed.base, 'master');
  assert.equal(run(root, 'branch', '--show-current'), 'fixed-20261201-release-check');
  assert.equal(run(root, 'ls-remote', 'origin', 'refs/heads/' + fixed.branch), '');
  assert.throws(() => driver.planBranch(request), /同名分支/u);
  const newPreview = driver.planBranch({ ...request, summary: 'other-check' });
  write(bob, 'ahead', 'Master moved while preparing release');
  run(bob, 'push', 'origin', 'master');
  assert.throws(() => driver.createBranch(newPreview), /远端主分支已变化/u);
  assert.equal(run(root, 'branch', '--list', newPreview.branch), '');
  assert.notEqual(run(root, 'rev-parse', base), master);
});

test('release reuses an annotated remote tag byte for byte and rejects tags on other commits', t => {
  const { root, bob, driver, write, run, base } = fixture(t, 'main');
  const oldHead = run(root, 'rev-parse', base);
  const head = write(bob, 'ready', 'Ready for beta');
  run(bob, 'tag', '-a', '-m', 'Release announcement', 'v1.2.3-beta');
  run(bob, 'tag', 'other', oldHead);
  run(bob, 'push', 'origin', base, 'refs/tags/v1.2.3-beta', 'refs/tags/other');
  const source = driver.releaseSource('origin');
  driver.syncReleaseSource(source);
  assert.throws(() => driver.planReleaseRefs(source, 'beta', 'other'), /同名标签/u);
  const preview = driver.planReleaseRefs(source, 'beta', 'v1.2.3-beta');
  const tagObject = run(bob, 'rev-parse', 'refs/tags/v1.2.3-beta');
  assert.equal(preview.localTag, null);
  assert.equal(preview.remoteTag, tagObject);
  driver.publishRelease(source, 'beta', 'v1.2.3-beta', preview);
  assert.equal(run(root, 'rev-parse', 'refs/tags/v1.2.3-beta'), tagObject);
  assert.equal(run(root, 'rev-parse', 'refs/heads/beta'), head);
});

test('ordinary local commits on the release source stay protected', t => {
  const { root, driver, write, run, base } = fixture(t, 'main');
  const user = write(root, 'unmerged', 'A local application change');
  const source = driver.releaseSource('origin');
  assert.throws(() => driver.syncReleaseSource(source), /尚未合入/u);
  assert.equal(run(root, 'rev-parse', base), user);
});

test('a concurrent channel advance rejects the atomic push and leaves the local and remote tag absent', t => {
  const { env, root, bob, driver, write, run, base } = fixture(t, 'main');
  const initial = run(root, 'rev-parse', base);
  run(root, 'branch', 'beta');
  run(root, 'push', 'origin', 'beta');
  const head = write(bob, 'ready', 'Merged into main');
  run(bob, 'push', 'origin', base);
  run(bob, 'switch', '-c', 'concurrent', initial);
  const concurrentHead = write(bob, 'other-release', 'Concurrent release update');
  const source = driver.releaseSource('origin');
  const preview = driver.planReleaseRefs(source, 'beta', 'v1.2.3-beta');
  driver.syncReleaseSource(source);
  const hook = path.join(root, '.git', 'hooks', 'pre-push');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  env.BIFANG_TEST_PEER = bob;
  fs.writeFileSync(hook, '#!/bin/sh\nexec git -C "$BIFANG_TEST_PEER" push origin HEAD:refs/heads/beta\n', { mode: 0o755 });
  assert.throws(() => driver.publishRelease(source, 'beta', 'v1.2.3-beta', preview), /远端引用未完全对齐/u);
  assert.equal(run(root, 'ls-remote', 'origin', 'refs/heads/beta').split(/\s/u)[0], concurrentHead);
  assert.equal(run(root, 'ls-remote', 'origin', 'refs/tags/v1.2.3-beta'), '');
  assert.equal(run(root, 'rev-parse', 'refs/heads/beta'), initial);
  assert.equal(run(root, 'tag', '--list', 'v1.2.3-beta'), '');
  assert.equal(run(root, 'rev-parse', base), head);
});

test('reports primary advancing during push without changing which checked commit is tagged', t => {
  const { env, root, bob, driver, write, run, base } = fixture(t, 'main');
  const source = driver.releaseSource('origin');
  const next = write(bob, 'late', 'A concurrent merge');
  const preview = driver.planReleaseRefs(source, 'test', 'v1.2.3-test');
  driver.syncReleaseSource(source);
  const hook = path.join(root, '.git', 'hooks', 'pre-push');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  env.BIFANG_TEST_PEER = bob;
  fs.writeFileSync(hook, '#!/bin/sh\nexec git -C "$BIFANG_TEST_PEER" push origin main\n', { mode: 0o755 });
  const published = driver.publishRelease(source, 'test', 'v1.2.3-test', preview);
  assert.equal(published.remoteSourceHead, next);
  assert.equal(run(root, 'rev-parse', base, 'test', 'v1.2.3-test'), [source.head, source.head, source.head].join('\n'));
  assert.equal(run(root, 'ls-remote', 'origin', 'refs/heads/main').split(/\s/u)[0], next);
  assert.equal(run(root, 'ls-remote', 'origin', 'refs/heads/test').split(/\s/u)[0], source.head);
});

test('branch start aligns local primary from another work branch and refuses diverged local primary', t => {
  const { root, bob, driver, write, run, base } = fixture(t, 'main');
  const first = driver.createBranch(driver.planBranch({ type: 'feature', summary: 'first-task', date: '2026-12-01' }));
  write(root, 'first.txt', 'First task');
  const remoteHead = write(bob, 'upstream.txt', 'Upstream change');
  run(bob, 'push', 'origin', base);
  assert.notEqual(run(root, 'rev-parse', base), remoteHead);

  const second = driver.createBranch(driver.planBranch({ type: 'feature', summary: 'second-task', date: '2026-12-01' }));
  assert.equal(second.branch, 'feature-20261201-second-task');
  assert.equal(second.head, remoteHead);
  assert.equal(run(root, 'rev-parse', base), remoteHead);
  assert.equal(run(root, 'rev-parse', 'origin/' + base), remoteHead);
  assert.equal(run(root, 'branch', '--show-current'), second.branch);
  assert.ok(run(root, 'branch', '--list', first.branch));

  // 本地主分支包含未合入远端的提交时，创建新需求分支必须安全拒绝且不丢弃本地提交。
  run(root, 'switch', base);
  const localOnly = write(root, 'local-main.txt', 'Unmerged local main commit');
  assert.throws(() => driver.planBranch({ type: 'feature', summary: 'third-task', date: '2026-12-01' }), /尚未合入远端的提交/u);
  assert.equal(run(root, 'rev-parse', base), localOnly);
});

test('mergePullRequest falls back to squash when merge commits are disallowed, skips on permission denied, and finishPushCleanup cleans appropriately', t => {
  const { scratch, env, root, bob, driver, write, run, base } = fixture(t, 'main');
  const prDirectory = path.join(scratch, 'prs');
  fs.mkdirSync(prDirectory);
  const recordPath = path.join(prDirectory, 'pr.json');
  const seedReadyPr = ({ head, base: baseRefName }) => fs.writeFileSync(recordPath,
    JSON.stringify({ number: 42, url: 'https://example.invalid/pull/42', state: 'open', head, baseRefName, isDraft: false }));
  const mockCli = path.join(scratch, 'pr-cli.mjs');
  fs.writeFileSync(mockCli, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const [pr, action, ...args] = process.argv.slice(2);
if (pr !== 'pr') process.exit(2);
const dir = process.env.BIFANG_TEST_PR_DIR;
const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const file = path.join(dir, 'pr.json');
if (action === 'list') {
  const items = fs.existsSync(file) ? [JSON.parse(fs.readFileSync(file, 'utf8'))] : [];
  console.log(JSON.stringify(items.filter(item => item.state === opt('--state') && item.head === opt('--head'))));
} else if (action === 'edit' || action === 'view') {
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (String(record.number) !== args[0] && record.url !== args[0]) process.exit(2);
  if (action === 'edit') fs.writeFileSync(file, JSON.stringify({ ...record, title: opt('--title') }));
  else console.log(JSON.stringify({ ...record, state: record.state.toUpperCase() }));
} else if (action === 'merge') {
  if (process.env.BIFANG_TEST_MODE === 'denied') {
    console.error('GraphQL: Viewer does not have permission to merge this pull request (403 Forbidden)');
    process.exit(1);
  }
  if (process.env.BIFANG_TEST_MODE === 'squash-only' && args.includes('--merge')) {
    console.error('GraphQL: Merge commits are not allowed on this repository.');
    process.exit(1);
  }
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  const headRefOid = opt('--match-head-commit');
  fs.writeFileSync(file, JSON.stringify({ ...record, state: 'merged', headRefOid, mergeCommit: { oid: headRefOid } }));
  console.log('Merged');
} else process.exit(2);
`, { mode: 0o755 });
  env.BIFANG_PR_CLI = mockCli;
  env.BIFANG_TEST_PR_DIR = prDirectory;

  // 场景 1：无权限时略过合并，切回主分支、清理本地业务分支并保留远端业务分支。
  const task1 = driver.createBranch(driver.planBranch({ type: 'feature', summary: 'no-perm', date: '2026-12-01' }));
  const head1 = write(root, 'a.txt', 'Feature A');
  const pr1 = driver.describePullRequest('origin', { branch: task1.branch, head: head1 });
  driver.pushBranch('origin', { branch: task1.branch, head: head1 }, pr1);
  seedReadyPr(pr1);
  const updated1 = driver.createPullRequest('origin', pr1);
  assert.equal(updated1.status, 'updated');
  env.BIFANG_TEST_MODE = 'denied';
  const merge1 = driver.mergePullRequest('origin', updated1, { head: head1 });
  assert.equal(merge1.status, 'skipped');
  assert.match(merge1.reason, /不具备自动合并权限|403/u);
  const cleanup1 = driver.finishPushCleanup('origin', { branch: task1.branch, head: head1, base, merged: false });
  assert.equal(cleanup1.status, 'completed');
  assert.equal(cleanup1.switchedTo, base);
  assert.equal(cleanup1.localDeleted, true);
  assert.equal(cleanup1.remoteDeleted, false);
  assert.equal(run(root, 'branch', '--show-current'), base);
  assert.equal(run(root, 'branch', '--list', task1.branch), '');
  assert.equal(run(root, 'ls-remote', 'origin', 'refs/heads/' + task1.branch).split(/\s/u)[0], head1);

  // 场景 2：仓库仅允许 squash 时自动回退到 --squash 合并，切回并对齐主分支，同时清理本地和远端业务分支。
  fs.rmSync(recordPath, { force: true });
  const task2 = driver.createBranch(driver.planBranch({ type: 'fixed', summary: 'auto-merge', date: '2026-12-01' }));
  const head2 = write(root, 'b.txt', 'Fix B');
  const pr2 = driver.describePullRequest('origin', { branch: task2.branch, head: head2 });
  driver.pushBranch('origin', { branch: task2.branch, head: head2 }, pr2);
  seedReadyPr(pr2);
  const updated2 = driver.createPullRequest('origin', pr2);
  assert.equal(updated2.status, 'updated');
  env.BIFANG_TEST_MODE = 'squash-only';
  const merge2 = driver.mergePullRequest('origin', updated2, { head: head2 });
  assert.equal(merge2.status, 'merged');
  assert.equal(merge2.strategy, 'squash');
  // 模拟远端主分支合并推进。
  run(bob, 'fetch', 'origin');
  run(bob, 'switch', base);
  run(bob, 'merge', '--ff-only', 'origin/' + task2.branch);
  run(bob, 'push', 'origin', base);
  const mergedBaseHead = run(bob, 'rev-parse', base);
  const cleanup2 = driver.finishPushCleanup('origin', { branch: task2.branch, head: head2, base, merged: true });
  assert.equal(cleanup2.status, 'completed');
  assert.equal(cleanup2.switchedTo, base);
  assert.equal(cleanup2.head, mergedBaseHead);
  assert.equal(cleanup2.primaryAligned, true);
  assert.equal(cleanup2.localDeleted, true);
  assert.equal(cleanup2.remoteDeleted, true);
  assert.equal(run(root, 'branch', '--show-current'), base);
  assert.equal(run(root, 'rev-parse', base), mergedBaseHead);
  assert.equal(run(root, 'branch', '--list', task2.branch), '');
  assert.equal(run(root, 'ls-remote', 'origin', 'refs/heads/' + task2.branch), '');
});
