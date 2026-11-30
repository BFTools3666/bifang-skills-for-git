---
name: bifang-git-release
description: 在单元测试通过后推送下游项目工作分支并创建描述本次改动内容的 PR，非空远端禁止直接推送 master/main，并配合发布流程提交、打标签与复核远端引用。
---

# Git 源码发布与分支推送

Monorepo 的 Git 操作从 Workspace 根执行。用 `finalize --root <Workspace> --project <ID>` 预览成员初始化提交，尚未提交登记的成员可同批选择。

## 推送代码与 PR 规则

1. **受保护主分支禁止直推**：当远端不是空仓库时，**严格禁止直接向 `main` 或 `master` 推送**。仅当远端为空仓库（首次初始化推送）时允许直接推送主分支；其余场景必须切换到独立工作分支再推送。
2. **推送并创建 PR**：当开发人员提出推送代码时，通过 `push --root <Workspace> --project <ID> --remote <远端名> [--base <目标基线分支>] [--pr-title <标题>] [--pr-body <正文>]` 预览本次影响范围与自动生成的 PR 描述，应用时执行单元测试、推送当前工作分支并复读远端引用，随后向目标基线分支创建（或更新已存在的）Pull Request，在 PR 标题与正文中清晰描述本次改动内容（分支、提交记录与变更文件）。

## 与发布流程联动

正式发布由 `release.workflow` 编排并由开发人员调用，决定将代码提交到哪个分支以及如何打 tag。Git 驱动在该流程中执行受检提交、绑定标签并复读远端引用。

已选发布推送动作通过 `ship` 执行。Monorepo 默认按成员渠道分支与标签发布（如 `portal/release` 与 `portal/v1.0.0-20261130`，或开发人员在发布请求中确认的目标分支与标签），工作分支通过 `push` 推送并创建 PR。Harness 复读远端引用，部分失败可沿原提交重试。

Harness 从已选计划加载本 Skill 的 [Git 仓库驱动](scripts/repository.mjs)。
