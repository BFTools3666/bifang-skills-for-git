import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { git } from '../.agents/skills/bifang-git-release/scripts/repository.mjs';

const url = 'https://git.example.test/alice/project/pulls/7';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bifang-pr-draft-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'source');
  fs.mkdirSync(root);
  const cli = path.join(directory, 'pr.mjs');
  const log = path.join(directory, 'commands');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(directory, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    BIFANG_PR_CLI: cli, BIFANG_TEST_DRAFT_LOG: log, BIFANG_TEST_DRAFT_LIST: '[]', BIFANG_TEST_DRAFT_VIEW: '{}' };
  const run = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const remote = path.join(directory, 'origin.git');
  run('init', '--bare', '--template=', '--initial-branch=main', remote);
  run('init', '--template=', '--initial-branch=main');
  run('config', 'user.name', 'Example Developer');
  run('config', 'user.email', 'developer@example.test');
  run('remote', 'add', 'origin', remote);
  run('commit', '--allow-empty', '-m', 'Initial version');
  run('push', 'origin', 'main');
  const branch = 'feature-20261210-ready-pr';
  run('switch', '-c', branch);
  run('commit', '--allow-empty', '-m', 'Ready change');
  const head = run('rev-parse', 'HEAD');
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const log = process.env.BIFANG_TEST_DRAFT_LOG;
fs.appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] !== 'pr') process.exit(1);
if (args[1] === 'list') {
  const pulls = JSON.parse(process.env.BIFANG_TEST_DRAFT_LIST);
  const base = args.indexOf('--base');
  console.log(JSON.stringify(base === -1 ? pulls : pulls.filter(pull => pull.baseRefName === args[base + 1])));
}
else if (args[1] === 'view') console.log(fs.existsSync(log + '.draft') ? '{"isDraft":true}' : process.env.BIFANG_TEST_DRAFT_VIEW);
else if (args[1] === 'create') console.log(${JSON.stringify(url)});
else if (args[1] === 'merge' && process.env.BIFANG_TEST_DRAFT_DURING_MERGE) {
  fs.writeFileSync(log + '.draft', '');
  if (process.env.BIFANG_TEST_DRAFT_DURING_MERGE === 'denied') {
    console.error('Pull request is not mergeable');
    process.exit(1);
  }
}
else if (!['edit', 'merge'].includes(args[1])) process.exit(1);
`, { mode: 0o755 });
  const driver = git({ root, env });
  const position = { branch, head };
  const commands = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { driver, env, position, commands, run, cli, log };
}

test('an existing draft or unknown draft status prevents sending the working branch', t => {
  const { driver, env, position, commands, run } = fixture(t);
  const pr = driver.describePullRequest('origin', position);
  assert.throws(() => driver.describePullRequest('origin', { ...position, title: '[WIP] update' }), /禁止提交草稿 PR/u);
  for (const [isDraft, message] of [[true, /禁止提交草稿 PR.*\/pulls\/7/u], [undefined, /无法确认 PR 是否为草稿/u]]) {
    env.BIFANG_TEST_DRAFT_LIST = JSON.stringify([
      { number: 8, url: url.replace(/7$/u, '8'), baseRefName: pr.base, isDraft: false },
      { number: 7, url, baseRefName: 'release', isDraft },
    ]);
    assert.throws(() => driver.pushBranch('origin', position, pr), message);
    assert.equal(run('ls-remote', '--refs', 'origin', 'refs/heads/' + position.branch), '');
  }
  assert.equal(commands().length, 2);
  assert.ok(commands().every(args => args[1] === 'list' && args.at(-1).split(',').includes('isDraft')));
});

test('a custom PR CLI cannot create a PR when the provider has no native ready-creation path', t => {
  const { driver, position, commands, run } = fixture(t);
  assert.equal(driver.readyPullRequestCreation, true);
  const pr = driver.describePullRequest('origin', position);
  driver.pushBranch('origin', position, pr);
  const result = driver.createPullRequest('origin', pr);
  assert.equal(result.status, 'skipped');
  assert.match(result.reason, /手动创建 PR 并直接设为可评审/u);
  assert.match(run('ls-remote', '--refs', 'origin', 'refs/heads/' + position.branch), new RegExp('^' + position.head + '\\s', 'u'));
  assert.deepEqual(commands().map(args => args[1]), ['list', 'list']);
});

test('GitHub PR creation and readiness verification bypass the configured wrapper', { skip: process.platform === 'win32' }, t => {
  const { driver, env, position, run, cli, log } = fixture(t);
  const pr = driver.describePullRequest('origin', position);
  run('remote', 'set-url', 'origin', 'https://github.com/alice/project.git');
  const githubUrl = 'https://github.com/alice/project/pull/7';
  const gh = path.join(path.dirname(cli), 'gh');
  const script = fs.readFileSync(cli, 'utf8').replace('process.env.BIFANG_TEST_DRAFT_LOG', 'process.env.BIFANG_TEST_DRAFT_LOG + ".gh"')
    .replace(JSON.stringify(url), JSON.stringify(githubUrl));
  fs.writeFileSync(gh, script, { mode: 0o755 });
  env.PATH = path.dirname(gh) + path.delimiter + process.env.PATH;
  env.BIFANG_TEST_DRAFT_VIEW = JSON.stringify({ isDraft: false });
  const created = driver.createPullRequest('origin', pr);
  assert.equal(created.url, githubUrl);
  assert.equal(fs.existsSync(log), false);
  const calls = fs.readFileSync(log + '.gh', 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.map(args => args[1]), ['list', 'create', 'view']);
  assert.equal(calls[1][calls[1].indexOf('--repo') + 1], 'github.com/alice/project');
  assert.ok(calls[1].includes('--draft=false'));
  env.BIFANG_TEST_DRAFT_VIEW = JSON.stringify({ isDraft: true });
  assert.throws(() => driver.createPullRequest('origin', pr), /工作分支已推送.*禁止提交草稿 PR.*\/pull\/7/u);
});

test('CLI checks updated PR readiness again before trying to merge', t => {
  const { driver, env, position, commands } = fixture(t);
  const pr = driver.describePullRequest('origin', position);
  env.BIFANG_TEST_DRAFT_LIST = JSON.stringify([
    { number: 8, url: url.replace(/7$/u, '8'), baseRefName: 'release', isDraft: false },
    { number: 7, url, baseRefName: pr.base, isDraft: false },
  ]);
  env.BIFANG_TEST_DRAFT_VIEW = JSON.stringify({ isDraft: false });
  const updated = driver.createPullRequest('origin', pr);
  assert.equal(updated.status, 'updated');
  assert.equal(updated.number, 7);
  env.BIFANG_TEST_DRAFT_VIEW = JSON.stringify({ isDraft: true });
  assert.throws(() => driver.mergePullRequest('origin', updated, { head: position.head }), /禁止提交草稿 PR/u);
  assert.deepEqual(commands().map(args => args[1]), ['list', 'edit', 'view', 'view']);
});

test('CLI rechecks a draft transition after server refusal before reporting a skipped merge', t => {
  const { driver, env, position, commands } = fixture(t);
  env.BIFANG_TEST_DRAFT_VIEW = JSON.stringify({ isDraft: false });
  env.BIFANG_TEST_DRAFT_DURING_MERGE = 'denied';
  assert.throws(() => driver.mergePullRequest('origin', { status: 'updated', url, number: 7 }, { head: position.head }), /禁止提交草稿 PR/u);
  assert.deepEqual(commands().map(args => args[1]), ['view', 'merge', 'view']);
});

test('compatible CLI success still requires remote confirmation before reporting merge', t => {
  const { driver, env, position } = fixture(t);
  const pr = { status: 'updated', url, number: 7 };
  env.BIFANG_TEST_DRAFT_VIEW = JSON.stringify({ state: 'OPEN', headRefOid: position.head, isDraft: false });
  assert.equal(driver.mergePullRequest('origin', pr, { head: position.head }).status, 'pending');
  env.BIFANG_TEST_DRAFT_DURING_MERGE = 'accepted';
  assert.throws(() => driver.mergePullRequest('origin', pr, { head: position.head }), /禁止提交草稿 PR/u);
});
