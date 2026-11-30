---
name: bifang-git-release
description: 在单元测试通过后推送下游项目工作分支，或按 beta、release 门禁发布源码、打标签并验证远端引用。
---

# Git 源码发布

Monorepo 的 Git 操作从 Workspace 根执行。用 `finalize --root <Workspace> --project <ID>` 预览成员初始化提交，尚未提交登记的成员可同批选择。工作分支通过 `push --root <Workspace> --project <ID> --remote <远端名>` 预览，范围涵盖即将推送的成员变更，应用时执行单元测试并复核源码和远端引用。存量独立仓库继续使用成员根。

正式发布由 `release.workflow` 编排。Git 驱动在该流程中提交发布元数据、绑定标签并复读远端引用。发布流程按项目选择调用版本能力、阶段门禁和端侧构建。

已选发布推送动作通过 `ship` 执行。Monorepo 按成员发布，例如 `portal/release` 和 `portal/v1.0.0-20261130`，工作分支通过 `push` 发布。旧独立仓库的交付继续推送源码分支、渠道分支和标签。Harness 复读远端引用，部分失败可沿原提交重试。

Harness 从已选计划加载本 Skill 的 [Git 仓库驱动](scripts/repository.mjs)。
