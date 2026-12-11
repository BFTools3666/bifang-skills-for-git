import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { giteaOperation } from '../.agents/skills/bifang-git-release/scripts/gitea-pr.mjs';
import { git } from '../.agents/skills/bifang-git-release/scripts/repository.mjs';

const remote = 'https://git.example.test/forge/alice/project.git';
const endpoint = 'https://git.example.test/forge/api/v1';
const repoUrl = endpoint + '/repos/alice/project';
const pullUrl = repoUrl + '/pulls';
const link = 'https://git.example.test/forge/alice/project/pulls/7';
const head = 'a'.repeat(40);
const mergeHead = 'b'.repeat(40);
const pr = { base: 'main', head: 'feature', title: 'Feature', body: 'Details' };
const repository = { full_name: 'alice/project' };
const pull = { number: 7, state: 'open', draft: false, mergeable: true, head: { ref: pr.head, sha: head, repo: repository }, base: { ref: pr.base, repo: repository } };
const merged = { ...pull, state: 'closed', merged: true, merge_commit_sha: mergeHead };
const json = (data, status = 200) => Response.json(data, { status });

function simulate(...steps) {
  const calls = [];
  return {
    fetcher: async (url, options) => {
      calls.push({ url, method: options.method, body: options.body ? JSON.parse(options.body) : undefined });
      assert.equal(options.redirect, 'manual');
      if (url === endpoint + '/version') assert.equal(options.headers.Authorization, undefined);
      else assert.equal(options.headers.Authorization, 'Basic fixture');
      assert.ok(steps.length, 'unexpected Gitea API request');
      return steps.shift();
    },
    authorize: url => {
      assert.equal(url, remote);
      return 'Basic fixture';
    },
    calls,
  };
}

test('auto detection distinguishes signed-in-only Gitea, unsupported services and API outages without sending credentials', async () => {
  const action = 'detect';
  const detected = simulate(json({ message: 'Only signed in user is allowed to call APIs.' }, 403));
  assert.equal(await giteaOperation({ remote, action }, detected), true);
  assert.deepEqual(detected.calls, [{ url: endpoint + '/version', method: 'GET', body: undefined }]);
  assert.equal(await giteaOperation({ remote, action }, simulate(json({ message: 'Not found' }, 404))), false);
  await assert.rejects(giteaOperation({ remote, action }, simulate(new Response(null, { status: 530 }))), /HTTP 530/u);
  assert.equal(await giteaOperation({ remote: 'https://git.example.test/alice/project\npassword=wrong', action }, simulate()), null);
});

test('native Gitea uses only the same repository PR and confirms an SHA-guarded merge', async () => {
  const fork = { ...pull, number: 6, draft: true, head: { ...pull.head, repo: { full_name: 'bob/project' } } };
  const create = simulate(json([fork]), json(pull, 201));
  assert.deepEqual(await giteaOperation({ remote, action: 'upsert', pr }, create), { status: 'created', url: link, number: 7 });
  assert.deepEqual(create.calls[1], { url: pullUrl, method: 'POST', body: { title: pr.title, body: pr.body, base: pr.base, head: pr.head } });

  const createRace = simulate(json([fork]), json({ message: 'Already open' }, 409), json([fork, pull]), json(pull));
  assert.deepEqual(await giteaOperation({ remote, action: 'upsert', pr }, createRace), { status: 'updated', url: link, number: 7 });
  assert.deepEqual(createRace.calls[3], { url: pullUrl + '/7', method: 'PATCH', body: { title: pr.title, body: pr.body } });

  const mergeable = { allow_merge_commits: false, allow_squash_merge: true };
  const merge = simulate(json(pull), json(mergeable), new Response(null, { status: 204 }), json(merged));
  const input = { remote, action: 'merge', pr: { ...pr, number: 7 }, head };
  assert.deepEqual(await giteaOperation(input, merge), { status: 'merged', strategy: 'squash', url: link, number: 7 });
  assert.deepEqual(merge.calls[2], { url: pullUrl + '/7/merge', method: 'POST', body: {
    do: 'squash', head_commit_id: head, delete_branch_after_merge: false, merge_when_checks_succeed: false,
  } });
  assert.equal((await giteaOperation(input, simulate(json(pull), json(mergeable), new Response(null, { status: 202 }), json(pull)))).status, 'pending');

  const changedPull = { ...pull, head: { ...pull.head, sha: 'c'.repeat(40) } };
  const changed = simulate(json(changedPull));
  await assert.rejects(giteaOperation(input, changed), /源分支、提交或状态已变化/u);
  assert.equal(changed.calls.length, 1);
  const conflict = () => json({ message: 'head out of date' }, 409);
  assert.equal((await giteaOperation(input, simulate(json(pull), json(mergeable), conflict(), json(pull)))).status, 'skipped');
  await assert.rejects(giteaOperation(input, simulate(json(pull), json(mergeable), conflict(), json(changedPull))), /源分支、提交或状态已变化/u);
  const redirect = simulate(new Response(null, { status: 302, headers: { Location: 'https://other.example.test' } }));
  await assert.rejects(giteaOperation({ remote, action: 'open', pr }, redirect), /重定向/u);
  assert.equal(redirect.calls.length, 1);
});

test('native Gitea blocks draft titles, draft PRs and an unverifiable draft state', async () => {
  const title = simulate();
  await assert.rejects(giteaOperation({ remote, action: 'upsert', pr: { ...pr, title: '[WIP] In progress' } }, title), /草稿/u);
  assert.equal(title.calls.length, 0);

  const draft = { ...pull, draft: true, mergeable: false };
  for (const action of ['open', 'upsert']) {
    const existing = simulate(json([draft]));
    await assert.rejects(giteaOperation({ remote, action, pr }, existing), /草稿/u);
    assert.deepEqual(existing.calls.map(call => call.method), ['GET']);
  }
  await assert.rejects(giteaOperation({ remote, action: 'open', pr }, simulate(json([{ ...pull, draft: undefined }]))), /无法确认 PR 是否为草稿/u);

  const created = simulate(json([]), json(draft, 201));
  await assert.rejects(giteaOperation({ remote, action: 'upsert', pr }, created), /草稿/u);
  assert.deepEqual(created.calls.map(call => call.method), ['GET', 'POST']);
  const updated = simulate(json([pull]), json(draft));
  await assert.rejects(giteaOperation({ remote, action: 'upsert', pr }, updated), /草稿/u);
  assert.deepEqual(updated.calls.map(call => call.method), ['GET', 'PATCH']);

  const input = { remote, action: 'merge', pr: { ...pr, number: 7 }, head };
  const preflight = simulate(json(draft));
  await assert.rejects(giteaOperation(input, preflight), /草稿/u);
  assert.deepEqual(preflight.calls.map(call => call.method), ['GET']);
  const raced = simulate(json(pull), json({ allow_merge_commits: true }), new Response(null, { status: 405 }), json(draft));
  await assert.rejects(giteaOperation(input, raced), /草稿/u);
  assert.deepEqual(raced.calls.map(call => call.method), ['GET', 'GET', 'POST', 'GET']);

  for (const [draftState, message] of [[true, /禁止提交草稿 PR/u], [undefined, /无法确认 PR 是否为草稿/u]]) {
    const result = simulate(json(pull), json({ allow_merge_commits: true }), new Response(null, { status: 204 }),
      json({ ...merged, draft: draftState }));
    await assert.rejects(giteaOperation(input, result), message);
  }
});

test('native Gitea checks drafts on other bases before reusing a ready PR on the requested base', async () => {
  const otherBase = { ...pull, number: 8, base: { ...pull.base, ref: 'master' } };
  const opened = simulate(json([otherBase, pull]));
  assert.deepEqual(await giteaOperation({ remote, action: 'open', pr }, opened), { number: 7, url: link });
  const created = simulate(json([otherBase]), json(pull, 201));
  assert.deepEqual(await giteaOperation({ remote, action: 'upsert', pr }, created), { status: 'created', number: 7, url: link });

  const firstPage = Response.json([pull], { headers: { Link: `<${pullUrl}?page=2>; rel="next"` } });
  const draft = simulate(firstPage, json([{ ...otherBase, draft: true }]));
  await assert.rejects(giteaOperation({ remote, action: 'open', pr }, draft), /禁止提交草稿 PR.*\/pulls\/8/u);
  assert.deepEqual(draft.calls.map(call => {
    const { searchParams } = new URL(call.url);
    assert.equal(searchParams.has('base_branch'), false);
    return searchParams.get('page');
  }), ['1', '2']);
});

test('native HTTPS Gitea creates a ready PR without invoking the configured custom CLI', t => {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bifang-gitea-pr-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const stub = path.join(directory, 'fetch.mjs');
  fs.writeFileSync(stub, `import assert from 'node:assert/strict';
globalThis.fetch = async (url, { method, body, headers }) => {
  if (url === '${endpoint}/version') return Response.json({ version: '1.25.5' });
  assert.equal(headers.Authorization, 'Basic ' + Buffer.from('fixture:fixture').toString('base64'));
  if (method === 'GET' && url.startsWith('${pullUrl}?')) return Response.json([]);
  assert.equal(method, 'POST');
  assert.equal(url, '${pullUrl}');
  assert.deepEqual(JSON.parse(body), ${JSON.stringify(pr)});
  return Response.json(${JSON.stringify(pull)}, { status: 201 });
};
`);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(directory, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    BIFANG_PR_CLI: path.join(directory, 'unused-pr-cli'), NODE_OPTIONS: '--import=' + pathToFileURL(stub).href };
  const exec = (...args) => execFileSync('git', args, { cwd: directory, env, stdio: 'ignore' });
  exec('init', '--template=');
  exec('remote', 'add', 'origin', remote);
  exec('config', 'credential.helper', '!f() { printf "%s\\n" username=fixture password=fixture; }; f');
  const driver = git({ root: directory, env });
  assert.deepEqual(driver.createPullRequest('origin', pr), { status: 'created', url: link, number: 7, ...pr });
});

test('GitHub CLI reports pending until GitHub returns a real merge, including CLI overrides', { skip: process.platform === 'win32' }, t => {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bifang-github-pr-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const exec = (...args) => execFileSync('git', args, { cwd: directory, stdio: 'ignore' });
  exec('init', '--template=');
  exec('remote', 'add', 'origin', 'https://github.com/alice/project.git');
  fs.writeFileSync(path.join(directory, 'gh'), `#!/usr/bin/env node
const [, , category, action] = process.argv;
if (category !== 'pr' || !['merge', 'view'].includes(action)) process.exit(1);
if (action === 'view') console.log(JSON.stringify({ isDraft: false, state: process.env.BIFANG_TEST_PR_STATE, headRefOid: '${head}', mergeCommit: { oid: '${mergeHead}' } }));
`, { mode: 0o755 });
  const env = { ...process.env, BIFANG_PR_CLI: '', PATH: directory + path.delimiter + process.env.PATH, BIFANG_TEST_PR_STATE: 'OPEN' };
  const driver = git({ root: directory, env });
  const created = { status: 'created', url: 'https://github.com/alice/project/pull/7', number: 7 };
  assert.equal(driver.mergePullRequest('origin', created, { head }).status, 'pending');
  env.BIFANG_PR_CLI = path.join(directory, 'gh');
  assert.equal(driver.mergePullRequest('origin', created, { head }).status, 'pending');
  env.BIFANG_TEST_PR_STATE = 'MERGED';
  assert.equal(driver.mergePullRequest('origin', created, { head }).status, 'merged');
});
