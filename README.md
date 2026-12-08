# bifang-skills-for-git

毕方的 Git 工程能力包，适用于独立 Git 仓库及由 Harness 统一管理 Git 的 Monorepo。

- [`git.commits`](.agents/skills/desktop-configure-git-commits/SKILL.md) 提供仓库级提交身份、提交模板与中文提交消息校验。提交消息校验脚本可直接使用。
- [`git.release`](.agents/skills/bifang-git-release/SKILL.md) 为 Harness 下游项目提供基线提交、需求/修复/重构分类建分支（同时对齐本地与远端主分支）、同步主分支与推送并创建或更新 PR、尝试自动合并及切回主分支清理业务分支，并配合发布流程管理标签、目标分支及远端引用复核。下游项目的非空远端禁止直推 `main` 或 `master`，PR 描述本次改动内容。
  用户说「提交」时，提交本轮改动，运行 `push` 先拉取远端主分支最新代码，门禁通过后直接推送工作分支、创建或更新 PR 并尝试自动合并（不具备合并权限时略过合并），随后切回主分支并清理业务分支（PR 已合并时同时清理远端业务分支，未合并时保留远端业务分支）。已有本地提交时从推送继续。「仅本地提交」在本地提交后结束。

- [`git.cleanup`](.agents/skills/bifang-git-cleanup/SKILL.md) 预览并删除已完整合入远端主分支且没有独立改动的本地及远端分支。

在同级 Harness 检出目录运行 `node scripts/harness.mjs load --packs-dir .. --select git.release` 查看发布 Skill 与前置能力。
