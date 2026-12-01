---
name: bifang-git-release
description: 为 Harness 下游项目提供 Git 推送与发布能力。单元测试通过后推送工作分支并创建描述本次改动内容的 PR，禁止直推非空远端的 main/master，并配合发布流程提交、打标签与复核远端引用。
---

# 下游项目 Git 源码发布与分支推送

Harness 下游 Monorepo 的 Git 操作从 Workspace 根执行。用 `finalize --root <Workspace> --project <ID>` 预览成员初始化提交，尚未提交登记的成员可同批选择。

## 下游项目推送与 PR

1. **主分支保护**。下游项目仅在远端为空仓库时可以直接推送 `main` 或 `master`，用于首次初始化。非空远端必须使用独立工作分支。
2. **推送并创建 PR**。当开发人员提出推送下游代码时，通过 `push --root <Workspace> --project <ID> --remote <远端名> [--base <目标基线分支>] [--pr-title <标题>] [--pr-body <正文>]` 预览本次影响范围与自动生成的 PR 描述，应用时执行单元测试、推送当前工作分支并复读远端引用，随后向目标基线分支创建（或更新已存在的）Pull Request，在 PR 标题与正文中清晰描述本次改动内容（分支、提交记录与变更文件）。

## 与下游发布流程联动

正式发布由 `release.workflow` 编排并由开发人员调用，从干净的 `main` 或 `master` 创建发布提交。Git 驱动将选定的本地渠道分支快进到该提交，并在同一事务中绑定发布标签。

已选发布推送动作通过 `ship` 执行。只推送本次标签与所选的 `test`、`beta` 或 `release` 渠道，随后复读远端引用。Monorepo 默认按成员打标签，例如 `portal/v1.0.0-20261130`，渠道分支由所有成员共用。普通工作分支通过 `push` 推送并创建 PR。

Harness 从已选计划加载本 Skill 的 [Git 仓库驱动](scripts/repository.mjs)。
