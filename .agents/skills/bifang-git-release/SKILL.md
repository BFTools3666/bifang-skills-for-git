---
name: bifang-git-release
description: 为 Harness 下游创建分类分支，推送工作分支并创建或更新 PR，从远端主分支发布标签和渠道分支。
---

# 下游项目 Git 开发与发布

Monorepo 的 Git 操作从 Workspace 根执行。用 `finalize --root <Workspace> --project <ID>` 预览成员初始化提交，尚未提交登记的成员可同批选择。

## 开始开发

先判断用户要解决的问题。新增或扩展功能使用 `feature`，纠正现有行为使用 `fixed`，保持行为的内部结构调整使用 `reconstructor`。咨询问题直接答复。在实施已确认的变更前，执行：

```text
node scripts/harness.mjs branch start --root <根目录> --project <成员> --type <类别> --summary <需求简述> --remote <远端>
```

日期默认取本地当天，也可用 `--date YYYY-MM-DD`。核对结果后凭 `--apply <sha256>` 创建分支。功能和修复分支分别为 `feature-YYYYMMDD-需求简述`、`fixed-YYYYMMDD-需求简述`，重构分支为 `reconstructor-YYYYMMDD`，可省略简述。已有同名任务先核对是否继续原分支。命令从所选远端主分支创建分支并在新分支上拉取该远端的 `main` 或 `master`。新项目须先有远端初始主分支。

每轮改代码前，运行 `branch sync --root <根目录> [--project <成员>] [--remote <远端>] [--base <main|master>]`，获取最新远端主线并合入当前本地分支。工作分支可以合并主线，当前 `main` 或 `master` 只允许快进更新。需要合并且有未提交改动时先保留和处理已有改动。发生拉取失败或合并冲突时先处理后再改代码。无远端或远端为空时，命令会报告没有可同步的主线。

新分支上的提交由仓库级 prepare-commit-msg hook 写入当前分支的 `Bifang-Change-Type` 尾注，使快进或 rebase 合并后也能判断类别。复制消息中已有一条分类尾注时自动纠正，存在多条时提示保留一条再提交。正文中的示例原样保留。支持配置式 hook 的 Git 与现有 hook 并存；旧版使用默认 hooks 目录中的空闲槽位。

## 提交、推送与 PR

用户说「提交」时，先核对本轮差异和工作分支，按 `git.commits` 规范提交本轮改动，保留无关改动。本轮变更已有本地提交时，核对待推送的提交后从推送继续。用户说「仅本地提交」时，完成本地提交即结束。

本地提交完成后，直接运行 `push --root <根目录> --project <成员> --remote <远端名> [--base <目标分支>] [--pr-title <标题>] [--pr-body <正文>]`，在同一次操作中完成现有门禁、预览及应用，无需再次询问。非空远端的 `main` 和 `master` 通过 PR 合并。单元测试通过后推送当前开发分支，核对远端提交并创建或更新该源分支和目标分支的 PR。GitHub 使用 gh，其他远端通过 `BIFANG_PR_CLI` 提供兼容命令。

让标题和说明反映本次实际行为变化，必要时通过上述选项补充。命令保留分类标题和正文中的提交与文件清单。使用 squash 合并时保留 PR 的分类标题或尾注。初始空仓推送没有可合并的目标分支。

## 发布与清理

开发人员调用 `release.workflow`，同步选定远端的 `main` 或 `master`，对同一个源码提交执行检查。通过后，将该提交的标签和用户选定的 `test`、`beta` 或 `release` 渠道一起推送，复读本地和远端引用。Monorepo 默认按成员打标签，例如 `portal/v1.0.0-20261130`，渠道分支由所有成员共用。旧版生成的发布提交在原标签下保留。现有渠道包含其他独立提交时，先核对其历史。

检查发现需要改动源码时，从本次发布检查的远端主分支提交建立 `fixed` 分支。完成修复和验证后提交、推送并创建 PR，本次发布到此结束。PR 合入后，从最新远端主分支重新运行发布。收到单独的打包要求时，按对应制品流程执行。

用户提出清理分支时调用 `git.cleanup`。Harness 从已选计划加载本 Skill 的 [Git 仓库驱动](scripts/repository.mjs)。
