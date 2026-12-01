---
name: bifang-git-release
description: 为 Harness 下游的需求、Bug 和重构创建分类分支并同步远端主分支；用户要求推送时创建或更新 PR，发布时提交、打标签并复核远端引用。
---

# 下游项目 Git 开发与发布

Monorepo 的 Git 操作从 Workspace 根执行。用 `finalize --root <Workspace> --project <ID>` 预览成员初始化提交，尚未提交登记的成员可同批选择。

## 开始开发

先判断用户要解决的问题。新增或扩展功能使用 `feature`，纠正现有行为使用 `fixed`，保持行为的内部结构调整使用 `reconstructor`。咨询问题直接答复。在实施已确认的变更前，执行：

```text
node scripts/harness.mjs branch start --root <根目录> --project <成员> --type <类别> --summary <需求简述> --remote <远端>
```

日期默认取本地当天，也可用 `--date YYYY-MM-DD`。核对结果后凭 `--apply <sha256>` 创建分支。功能和修复分支分别为 `feature-YYYYMMDD-需求简述`、`fixed-YYYYMMDD-需求简述`，重构分支为 `reconstructor-YYYYMMDD`，可省略简述。已有同名任务先核对是否继续原分支。命令从所选远端主分支创建分支并在新分支上拉取该远端的 `main` 或 `master`。新项目须先有远端初始主分支。

新分支上的提交由仓库级 prepare-commit-msg hook 写入当前分支的 `Bifang-Change-Type` 尾注，使快进或 rebase 合并后也能判断类别。复制消息中已有一条分类尾注时自动纠正，存在多条时提示保留一条再提交。正文中的示例原样保留。支持配置式 hook 的 Git 与现有 hook 并存；旧版使用默认 hooks 目录中的空闲槽位。

## 推送与 PR

用户要求推送时，运行 `push --root <根目录> --project <成员> --remote <远端名> [--base <目标分支>] [--pr-title <标题>] [--pr-body <正文>]`。预览后凭摘要应用。非空远端禁止直推 `main` 或 `master`。单元测试通过后，仅推送当前开发分支，核对远端提交并创建或更新该源分支和目标分支的 PR。GitHub 使用 gh，其他远端通过 `BIFANG_PR_CLI` 提供兼容命令。

让标题和说明反映本次实际行为变化，必要时通过上述选项补充。命令保留分类标题和正文中的提交与文件清单。使用 squash 合并时保留 PR 的分类标题或尾注。初始空仓推送没有可合并的目标分支。

## 发布与清理

开发人员调用 `release.workflow`，从干净的主分支创建发布提交，在一个引用事务中更新本地渠道与标签。`ship` 只推送本次标签及选定的 `test`、`beta` 或 `release` 渠道，再复读远端引用。Monorepo 默认按成员打标签，例如 `portal/v1.0.0-20261130`，渠道分支由所有成员共用。

用户提出清理分支时调用 `git.cleanup`。Harness 从已选计划加载本 Skill 的 [Git 仓库驱动](scripts/repository.mjs)。
