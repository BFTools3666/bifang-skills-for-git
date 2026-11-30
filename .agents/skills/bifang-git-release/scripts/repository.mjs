import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootstrapIdentity, checkInstallation, install, resolveRepository, runGit, validateCommitMessage } from '../../desktop-configure-git-commits/scripts/configure_git_commit.mjs';

export function initializeWorkspaceRepository(root) {
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX']) delete env[name];
  const enclosing = runGit(root, ['rev-parse', '--show-toplevel'], { env, check: false });
  if (enclosing.returncode === 0) throw new Error('新 Monorepo 不能创建在现有 Git 仓库内');
  runGit(root, ['init', '--initial-branch=main', '--template='], { env });
}

export function git({ root, initialization = false, env = process.env }) {
  if (initialization) return initializationDriver(root, env);
  const repo = resolveRepository(root);
  const run = (args, options) => runGit(repo.root, args, { env, ...options });
  const oid = ref => {
    const result = run(['rev-parse', '--verify', '--quiet', ref], { check: false });
    return result.returncode === 0 ? result.stdout.trim() : null;
  };

  function branchPosition(expected, { baseline = false, shippingChannel } = {}) {
    const ref = run(['symbolic-ref', '--quiet', 'HEAD'], { check: false }).stdout.trim();
    if (!ref.startsWith('refs/heads/') && (ref || shippingChannel === undefined)) {
      throw new Error('需要切换到 Git 工作分支');
    }
    const branch = ref ? ref.slice('refs/heads/'.length) : null;
    if (branch && expected !== undefined && branch !== expected && branch !== shippingChannel) {
      throw new Error('请切换到本次已确认的分支 ' + expected);
    }
    for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
      if (oid(name)) throw new Error('仓库有未完成的 Git 操作：' + name);
    }
    if (shippingChannel !== undefined) {
      const gitDirectory = run(['rev-parse', '--absolute-git-dir']).stdout.trimEnd();
      for (const name of ['rebase-merge', 'rebase-apply', 'sequencer']) {
        if (fs.lstatSync(path.join(gitDirectory, name), { throwIfNoEntry: false })) {
          throw new Error('仓库有未完成的 Git 操作：' + name);
        }
      }
    }
    if (!baseline && run(['status', '--porcelain=v1', '--untracked-files=all']).stdout) {
      throw new Error('推送或发布需要干净的工作区');
    }
    const head = oid('HEAD');
    if (!baseline && !head) throw new Error('推送或发布需要已提交源码');
    return { branch, head };
  }

  const inspectBranch = expected => branchPosition(expected);

  function inspect(branch, tag) {
    run(['check-ref-format', 'refs/heads/' + branch]);
    const { head } = inspectBranch(branch);
    return { head, parent: oid('HEAD^'), tagged: oid('refs/tags/' + tag + '^{commit}') };
  }

  function inspectShip(branch, channel, tag) {
    run(['check-ref-format', 'refs/heads/' + branch]);
    const { head } = branchPosition(branch, { shippingChannel: channel });
    // Shallow checkouts retain the parent in the commit object even when Git cannot resolve HEAD^.
    const headers = run(['--no-replace-objects', 'cat-file', 'commit', head]).stdout.split('\n\n', 1)[0];
    const parent = headers.split('\n').find(line => line.startsWith('parent '))?.slice('parent '.length) ?? null;
    return { head, parent, tagged: oid('refs/tags/' + tag + '^{commit}') };
  }

  function commit(paths, message) {
    validateCommitMessage(message);
    run(['--literal-pathspecs', 'add', '--', ...paths]);
    run(['--literal-pathspecs', 'commit', '-m', message, '--only', '--', ...paths]);
    return oid('HEAD');
  }

  function filesInScope(args, paths) {
    return run(['--literal-pathspecs', ...args, '--', ...paths]).stdout.split('\0').filter(Boolean);
  }

  function stagedFiles(paths) {
    return filesInScope(['diff', '--cached', '--name-only', '-z'], paths);
  }

  function baselineFiles(paths) {
    return [...new Set(filesInScope(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], paths))].sort();
  }

  function changedBaselinePaths(paths) {
    if (!paths.length) return [];
    if (!oid('HEAD')) return baselineFiles(paths);
    const tracked = filesInScope(['diff', '--name-only', '--no-renames', '-z', 'HEAD'], paths);
    const untracked = filesInScope(['ls-files', '--others', '--exclude-standard', '-z'], paths);
    return [...new Set([...tracked, ...untracked])].sort();
  }

  function assertScopeUnstaged(paths) {
    const staged = stagedFiles(paths);
    if (staged.length) throw new Error('本轮基线路径已有暂存改动，请先审阅：' + staged.join('、'));
  }

  function baseline({ paths, fallbackUsername, position }) {
    if (JSON.stringify(branchPosition(undefined, { baseline: true })) !== JSON.stringify(position)) {
      throw new Error('Workspace 基线准备后 Git 分支或提交发生变化');
    }
    assertScopeUnstaged(paths);
    bootstrapIdentity(root, { fallbackUsername });
    install(root, { replace: false });
    checkInstallation(root);
    try {
      return commit(paths, 'chore: 初始化 Workspace 子项目');
    } catch (error) {
      if (oid('HEAD') !== position.head) throw error;
      const staged = stagedFiles(paths);
      if (staged.length) {
        if (position.head) run(['--literal-pathspecs', 'restore', '--staged', '--', ...staged]);
        else run(['--literal-pathspecs', 'rm', '--cached', '--quiet', '-f', '--ignore-unmatch', '--', ...staged]);
      }
      throw error;
    }
  }

  function tag(ref, head) {
    const existing = oid('refs/tags/' + ref + '^{commit}');
    if (existing && existing !== head) throw new Error('同名标签指向其他提交：' + ref);
    if (!existing) run(['tag', ref, head]);
    if (oid('refs/tags/' + ref + '^{commit}') !== head) throw new Error('标签复读与本地提交不一致');
  }

  function remoteKnown(remote) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/u.test(remote) ||
        !run(['remote']).stdout.trim().split(/\r?\n/u).includes(remote)) {
      throw new Error('需要显式指定已配置的 Git 远端');
    }
  }

  function remoteRefs(remote, refs) {
    remoteKnown(remote);
    const queried = run(['ls-remote', '--refs', '--', remote, ...refs]).stdout.trim();
    return new Map(queried.split(/\r?\n/u).filter(Boolean).map(line => line.split(/\s+/u).reverse()));
  }

  function publishRefs(remote, targets) {
    remoteKnown(remote);
    const push = run(['push', '--no-follow-tags', '--', remote,
      ...targets.map(({ ref, expected }) => expected + ':' + ref)], { check: false });
    const actual = remoteRefs(remote, targets.map(({ ref }) => ref));
    const report = targets.map(item => ({ ...item, actual: actual.get(item.ref) ?? null }));
    if (report.some(item => item.actual !== item.expected)) {
      throw new Error('远端引用未完全对齐：' + JSON.stringify(report) + (push.returncode ? '\n' + push.stderr.trim() : ''));
    }
    return report;
  }

  function publish(remote, branch, channel, tagName, head, { includeBranch = true } = {}) {
    const ref = 'refs/tags/' + tagName;
    const tagOid = oid(ref);
    if (!tagOid || oid(ref + '^{commit}') !== head) throw new Error('标签与待推送源码提交不一致');
    return publishRefs(remote, [
      ...(includeBranch && branch !== channel ? [{ ref: 'refs/heads/' + branch, expected: head }] : []),
      { ref: 'refs/heads/' + channel, expected: head },
      { ref, expected: tagOid },
    ]);
  }

  async function withLock(callback) {
    const directory = path.join(repo.commonDir, 'bifang-release.lock');
    fs.mkdirSync(directory);
    try { return await callback(); }
    finally { fs.rmdirSync(directory); }
  }

  return { inspect, inspectShip, inspectBranch, commit, tag, remoteKnown, publish, withLock, oid, baseline, assertScopeUnstaged,
    inspectBaseline: () => branchPosition(undefined, { baseline: true }),
    baselineFiles, changedBaselinePaths,
    readCommitted: (head, file) => run(['show', head + ':' + file]).stdout,
    remoteBranch: (remote, branch) => remoteRefs(remote, ['refs/heads/' + branch]).get('refs/heads/' + branch) ?? null,
    branchChanges: (base, head) => base && run(['merge-base', '--is-ancestor', base, head], { check: false }).returncode === 0
      ? run(['diff', '--name-only', '--no-renames', '-z', base, head]).stdout.split('\0').filter(Boolean)
      : null,
    pushBranch: (remote, { branch, head }) => publishRefs(remote, [{ ref: 'refs/heads/' + branch, expected: head }]),
    versionTags: (version, prefix = 'v') => run(['tag', '--list', prefix + version, prefix + version + '-*'])
      .stdout.trim().split(/\r?\n/u).filter(Boolean),
    unstage: paths => run(['--literal-pathspecs', 'restore', '--staged', '--', ...paths]),
    commitFiles: head => run(['diff-tree', '--no-commit-id', '--name-only', '-z', '-r', head]).stdout.split('\0').filter(Boolean) };
}

function initializationDriver(root, env) {
  const location = path.join(root, '.git');
  const run = args => runGit(root, args, { env });
  function files() {
    if (fs.lstatSync(location, { throwIfNoEntry: false })) throw new Error('项目已存在 Git 仓库');
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'bifang-git-index-'));
    try {
      runGit(temporary, ['init', '--bare', '--template=']);
      const result = run(['--git-dir=' + temporary, '--work-tree=' + root,
        'ls-files', '--others', '--exclude-standard', '-z']);
      return result.stdout.split('\0').filter(Boolean).sort();
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
  function baseline({ paths, fallbackUsername }) {
    fs.mkdirSync(location);
    const created = fs.lstatSync(location);
    try {
      run(['init', '--initial-branch=main']);
      resolveRepository(root);
      bootstrapIdentity(root, { fallbackUsername });
      install(root, { replace: false });
      checkInstallation(root);
      const message = 'chore: 初始化项目';
      validateCommitMessage(message);
      run(['--literal-pathspecs', 'add', '--', ...paths]);
      run(['commit', '-m', message]);
      const head = run(['rev-parse', 'HEAD']).stdout.trim();
      if (run(['status', '--porcelain=v1', '--untracked-files=all']).stdout ||
          run(['rev-list', '--count', 'HEAD']).stdout.trim() !== '1' ||
          run(['remote']).stdout) throw new Error('Git 初始基线复核失败，HEAD 为 ' + head);
      return { branch: 'main', head };
    } catch (error) {
      if (runGit(root, ['rev-parse', '--verify', 'HEAD'], { check: false }).returncode === 0) throw error;
      const current = fs.lstatSync(location, { throwIfNoEntry: false });
      if (current?.dev === created.dev && current.ino === created.ino) fs.rmSync(location, { recursive: true, force: false });
      throw error;
    }
  }
  return { files, baseline };
}
