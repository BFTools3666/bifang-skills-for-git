import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootstrapIdentity, checkInstallation, install, resolveRepository, runGit, validateCommitMessage } from '../../desktop-configure-git-commits/scripts/configure_git_commit.mjs';

const protectedBranches = new Set(['main', 'master']);
const releaseChannels = new Set(['test', 'beta', 'release']);

/** 去掉会把命令重定向到其他仓库的 GIT_* 变量。 */
function isolatedEnvironment(env = process.env) {
  const isolated = { ...env };
  for (const name of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX']) delete isolated[name];
  return isolated;
}

function isolatedGit(root, args) {
  return spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    '-C', root, ...args], { env: isolatedEnvironment(), encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, windowsHide: true });
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * 读取项目本地仓库的 HEAD、分支、索引与工作区状态摘要，供迁移在预览和应用之间复核。
 * moving 为 true 时项目目录将整体下移，须为独立 .git 目录且没有外部工作树或对象库。
 */
export function repositoryIdentity(root, moving) {
  const dotGit = path.join(root, '.git');
  const entry = fs.lstatSync(dotGit, { throwIfNoEntry: false });
  if (!entry) {
    if (moving && isolatedGit(root, ['rev-parse', '--show-toplevel']).status === 0) {
      throw new Error('项目属于外层 Git 工作区，请选择独立项目的 Git 根');
    }
    return null;
  }
  if (!entry.isDirectory()) {
    if (moving) throw new Error('目录迁移需要本地 .git 目录，当前项目由外部 Git 工作区管理');
    return null;
  }
  const worktree = isolatedGit(root, ['config', '--local', '--get', 'core.worktree']);
  if (moving && (worktree.status === 0 || ['commondir', 'worktrees', 'objects/info/alternates']
    .some(relative => fs.existsSync(path.join(dotGit, relative))))) {
    throw new Error('Git 项目声明了外部工作树或对象库，需先处理这些路径再迁移目录');
  }
  const head = isolatedGit(root, ['rev-parse', '--verify', 'HEAD']);
  const branch = isolatedGit(root, ['symbolic-ref', '--quiet', 'HEAD']);
  const status = isolatedGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all']);
  if (status.status !== 0) throw new Error('无法读取项目 Git 状态：' + String(status.stderr || status.error?.message));
  const index = path.join(dotGit, 'index');
  return {
    head: head.status === 0 ? String(head.stdout).trim() : null,
    branch: branch.status === 0 ? String(branch.stdout).trim() : null,
    indexSha256: fs.existsSync(index) ? sha256(fs.readFileSync(index)) : null,
    statusSha256: sha256(status.stdout),
  };
}

export function initializeWorkspaceRepository(root) {
  const env = isolatedEnvironment();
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

  function releaseChannelHead(channel, sourceHead) {
    if (!releaseChannels.has(channel)) throw new Error('无效的发布渠道分支：' + channel);
    const ref = 'refs/heads/' + channel;
    if (run(['symbolic-ref', '--quiet', ref], { check: false }).returncode === 0) {
      throw new Error('发布渠道须为直接引用：' + channel);
    }
    const previous = oid(ref);
    if (previous && previous !== sourceHead && run(['merge-base', '--is-ancestor', previous, sourceHead], { check: false }).returncode !== 0) {
      throw new Error('本地渠道分支无法快进：' + channel);
    }
    if (run(['worktree', 'list', '--porcelain', '-z']).stdout.split('\0').includes('branch ' + ref)) {
      throw new Error('其他工作树已检出发布渠道分支：' + channel);
    }
    return previous;
  }

  function releaseTagObject(name, head) {
    if (run(['config', '--bool', '--get', 'tag.gpgSign'], { check: false }).stdout.trim() !== 'true') return head;
    // Let git create the signed object without publishing its final ref ahead of the channel.
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'bifang-release-tag-'));
    try {
      const format = run(['rev-parse', '--show-object-format']).stdout.trim();
      run(['init', '--bare', '--template=', '--object-format=' + format, temporary]);
      const args = ['--git-dir=' + temporary, '-c', 'include.path=' + path.join(repo.commonDir, 'config')];
      const objects = run(['rev-parse', '--path-format=absolute', '--git-path', 'objects']).stdout.trimEnd();
      const options = { env: { ...env, GIT_OBJECT_DIRECTORY: objects } };
      run([...args, 'tag', '-s', '-m', name, '--', name, head], options);
      return run([...args, 'rev-parse', 'refs/tags/' + name], options).stdout.trim();
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }

  function finishRelease(branch, channel, name, head, previous) {
    if (!protectedBranches.has(branch)) throw new Error('发布来源须为 main 或 master');
    if (releaseChannelHead(channel, head) !== previous) throw new Error('本地发布渠道已变化，请重新预览');
    const tagRef = 'refs/tags/' + name;
    run(['check-ref-format', tagRef]);
    const existing = oid(tagRef);
    if (existing && oid(tagRef + '^{commit}') !== head) throw new Error('同名标签指向其他提交：' + name);
    const zero = '0'.repeat(head.length);
    const tagUpdate = existing ? 'verify ' + tagRef + ' ' + existing : 'create ' + tagRef + ' ' + releaseTagObject(name, head);
    run(['update-ref', '--no-deref', '--stdin'], { input: [
      'verify refs/heads/' + branch + ' ' + head,
      'update refs/heads/' + channel + ' ' + head + ' ' + (previous ?? zero),
      tagUpdate, '',
    ].join('\n') });
  }

  function remoteKnown(remote) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/u.test(remote) ||
        !run(['remote']).stdout.trim().split(/\r?\n/u).includes(remote)) {
      throw new Error('需要显式指定已配置的 Git 远端');
    }
  }

  function remoteUrl(remote) {
    remoteKnown(remote);
    return run(['remote', 'get-url', '--', remote]).stdout.trim();
  }

  function isRemoteEmpty(remote) {
    remoteKnown(remote);
    return run(['ls-remote', '--', remote]).stdout.trim().length === 0;
  }

  function assertPushAllowed(remote, branch) {
    remoteKnown(remote);
    if (protectedBranches.has(branch) && !isRemoteEmpty(remote)) {
      throw new Error(`远端 ${remote} 非空仓库，禁止直接向 ${branch} 推送；请切换到工作分支后再推送并创建 PR`);
    }
  }

  function remoteRefs(remote, refs) {
    remoteKnown(remote);
    const queried = run(['ls-remote', '--refs', '--', remote, ...refs]).stdout.trim();
    return new Map(queried.split(/\r?\n/u).filter(Boolean).map(line => line.split(/\s+/u).reverse()));
  }

  function remoteDefaultBranch(remote) {
    remoteKnown(remote);
    const symref = run(['ls-remote', '--symref', '--', remote, 'HEAD'], { check: false }).stdout.trim();
    const match = symref.match(/^ref:\s+refs\/heads\/([^\s]+)\tHEAD$/mu);
    const heads = remoteRefs(remote, ['refs/heads/*']);
    if (match && heads.has('refs/heads/' + match[1])) return match[1];
    for (const candidate of ['main', 'master']) {
      if (heads.has('refs/heads/' + candidate)) return candidate;
    }
    const first = [...heads.keys()].sort()[0];
    return first ? first.slice('refs/heads/'.length) : null;
  }

  function githubRepoSlug(url) {
    const https = url.match(/^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/iu);
    if (https) return https[1];
    const ssh = url.match(/^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/iu);
    return ssh ? ssh[1] : null;
  }

  function describePullRequest(remote, { branch, head, base, title, body } = {}) {
    if (isRemoteEmpty(remote)) return null;
    const targetBase = base ?? remoteDefaultBranch(remote);
    if (!targetBase || targetBase === branch) return null;
    const remoteBaseHead = remoteRefs(remote, ['refs/heads/' + targetBase]).get('refs/heads/' + targetBase) ?? null;
    const localBase = (remoteBaseHead && oid(remoteBaseHead)) || oid(remote + '/' + targetBase) || oid(targetBase);
    let commits = [];
    let files = [];
    if (localBase && run(['merge-base', '--is-ancestor', localBase, head], { check: false }).returncode === 0) {
      const range = localBase + '..' + head;
      commits = run(['log', '--no-merges', '--format=%h %s', range]).stdout.trim().split(/\r?\n/u).filter(Boolean);
      if (!commits.length) {
        commits = run(['log', '--format=%h %s', range]).stdout.trim().split(/\r?\n/u).filter(Boolean);
      }
      files = run(['diff', '--name-status', localBase + '..' + head]).stdout.trim().split(/\r?\n/u).filter(Boolean);
    } else {
      commits = run(['log', '-n', '10', '--format=%h %s', head]).stdout.trim().split(/\r?\n/u).filter(Boolean);
      files = run(['diff-tree', '--no-commit-id', '--name-status', '-r', head]).stdout.trim().split(/\r?\n/u).filter(Boolean);
    }
    const firstSubject = commits[0]?.replace(/^[a-f0-9]+\s+/u, '') || branch;
    const prTitle = title?.trim() || (commits.length === 1 ? firstSubject : `${firstSubject}（${branch}）`);
    const commitLines = commits.length ? commits.map(line => `- ${line}`).join('\n') : `- ${head.slice(0, 7)}（无新增提交记录）`;
    const fileLines = files.length ? files.map(line => `- ${line}`).join('\n') : '- 无变更文件记录';
    const prBody = body?.trim() || [
      '## 本次改动内容',
      '',
      `- 源分支：\`${branch}\``,
      `- 目标分支：\`${targetBase}\``,
      '',
      '### 提交记录',
      commitLines,
      '',
      '### 变更文件',
      fileLines,
    ].join('\n');
    return { base: targetBase, head: branch, title: prTitle, body: prBody, commits, files };
  }

  function runPrCli(cli, args) {
    const result = spawnSync(cli, args, { cwd: repo.root, env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    if (result.error?.code === 'ENOENT') {
      throw new Error(`推送已完成，但未找到 PR 创建工具 ${cli}；请安装并登录 GitHub CLI（gh）后重试或手动创建 PR`);
    }
    if (result.error) throw new Error(`创建 PR 失败：${result.error.message}`);
    if (result.status !== 0) {
      throw new Error(`创建 PR 失败：${(result.stderr || result.stdout || '').trim() || '未知错误'}`);
    }
    return result.stdout.trim();
  }

  function createPullRequest(remote, pr) {
    if (!pr) {
      return { status: 'skipped', reason: '远端为空仓库首次初始化推送，无基线分支可创建 PR' };
    }
    const url = remoteUrl(remote);
    const repoSlug = githubRepoSlug(url);
    const customCli = env.BIFANG_PR_CLI;
    if (!customCli && !repoSlug) {
      return {
        status: 'manual-required',
        reason: '远端地址不是 GitHub 仓库且未配置 PR CLI，请使用以下改动描述手动创建 PR',
        base: pr.base,
        head: pr.head,
        title: pr.title,
        body: pr.body,
      };
    }
    const cli = customCli || 'gh';
    const repoArgs = repoSlug ? ['--repo', repoSlug] : [];
    const listed = runPrCli(cli, ['pr', 'list', ...repoArgs, '--head', pr.head, '--base', pr.base,
      '--state', 'open', '--json', 'url,number,title']);
    let existing = [];
    try { existing = listed ? JSON.parse(listed) : []; } catch { existing = []; }
    if (Array.isArray(existing) && existing.length > 0 && existing[0]?.url) {
      const target = String(existing[0].number ?? existing[0].url);
      runPrCli(cli, ['pr', 'edit', target, ...repoArgs, '--title', pr.title, '--body', pr.body]);
      return { status: 'updated', url: existing[0].url, number: existing[0].number,
        base: pr.base, head: pr.head, title: pr.title, body: pr.body };
    }
    const createdUrl = runPrCli(cli, ['pr', 'create', ...repoArgs, '--base', pr.base, '--head', pr.head,
      '--title', pr.title, '--body', pr.body]);
    return { status: 'created', url: createdUrl, base: pr.base, head: pr.head, title: pr.title, body: pr.body };
  }

  function publishRefs(remote, targets, { atomic = false } = {}) {
    remoteKnown(remote);
    const protectedTargets = targets
      .filter(({ ref }) => ref.startsWith('refs/heads/'))
      .map(({ ref }) => ref.slice('refs/heads/'.length))
      .filter(branch => protectedBranches.has(branch));
    if (protectedTargets.length && !isRemoteEmpty(remote)) {
      throw new Error(`远端 ${remote} 非空仓库，禁止直接向 ${protectedTargets.join('、')} 推送；请切换到工作分支后再推送并创建 PR`);
    }
    const push = run(['push', '--no-follow-tags', ...(atomic ? ['--atomic'] : []), '--', remote,
      ...targets.map(({ ref, expected }) => expected + ':' + ref)], { check: false });
    const actual = remoteRefs(remote, targets.map(({ ref }) => ref));
    const report = targets.map(item => ({ ...item, actual: actual.get(item.ref) ?? null }));
    if (report.some(item => item.actual !== item.expected)) {
      throw new Error('远端引用未完全对齐：' + JSON.stringify(report) + (push.returncode ? '\n' + push.stderr.trim() : ''));
    }
    return report;
  }

  function publish(remote, branch, channel, tagName, head) {
    if (!protectedBranches.has(branch) || !releaseChannels.has(channel)) {
      throw new Error('发布推送必须从 main 或 master 到 test、beta 或 release');
    }
    const ref = 'refs/tags/' + tagName;
    const tagOid = oid(ref);
    if (!tagOid || oid(ref + '^{commit}') !== head) throw new Error('标签与待推送源码提交不一致');
    return publishRefs(remote, [
      { ref: 'refs/heads/' + channel, expected: head },
      { ref, expected: tagOid },
    ], { atomic: true });
  }

  async function withLock(callback) {
    const directory = path.join(repo.commonDir, 'bifang-release.lock');
    fs.mkdirSync(directory);
    try { return await callback(); }
    finally { fs.rmdirSync(directory); }
  }

  return { inspect, inspectShip, inspectBranch, commit, tag, releaseChannelHead, finishRelease, remoteKnown, isRemoteEmpty, assertPushAllowed,
    checkRefFormat: ref => run(['check-ref-format', ref]),
    remoteDefaultBranch, describePullRequest, createPullRequest, publish, withLock, oid, baseline, assertScopeUnstaged,
    inspectBaseline: () => branchPosition(undefined, { baseline: true }),
    baselineFiles, changedBaselinePaths,
    readCommitted: (head, file) => run(['show', head + ':' + file]).stdout,
    // 一次 ls-tree 返回给定路径中已在提交里的条目，替代逐个 rev-parse。
    committedPaths: (head, paths) => new Set(paths.length ? run(['--literal-pathspecs', 'ls-tree', '--name-only', '-z', head, '--',
      ...paths]).stdout.split('\0').filter(Boolean) : []),
    remoteBranch: (remote, branch) => remoteRefs(remote, ['refs/heads/' + branch]).get('refs/heads/' + branch) ?? null,
    branchChanges: (base, head) => base && run(['merge-base', '--is-ancestor', base, head], { check: false }).returncode === 0
      ? run(['diff', '--name-only', '--no-renames', '-z', base, head]).stdout.split('\0').filter(Boolean)
      : null,
    pushBranch: (remote, { branch, head }) => {
      assertPushAllowed(remote, branch);
      return publishRefs(remote, [{ ref: 'refs/heads/' + branch, expected: head }]);
    },
    versionTags: (version, prefix = 'v') => run(['tag', '--list', prefix + version, prefix + version + '-*'])
      .stdout.trim().split(/\r?\n/u).filter(Boolean),
    unstage(paths) {
      if (!paths.length) return;
      const staged = stagedFiles(paths);
      if (staged.length) run(['--literal-pathspecs', 'restore', '--staged', '--', ...staged]);
    },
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
