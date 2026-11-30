# bifang-skills-for-git

毕方的 Git 工程能力包，适用于独立 Git 仓库及由 Harness 统一管理 Git 的 Monorepo。

- [`git.commits`](.agents/skills/desktop-configure-git-commits/SKILL.md) 提供仓库级提交身份、提交模板与中文提交消息校验。提交消息校验脚本可直接使用。
- [`git.release`](.agents/skills/bifang-git-release/SKILL.md) 为 Harness 下游项目提供基线提交、工作分支推送和自动创建 PR，并配合发布流程管理标签、目标分支及远端引用复核。下游项目的非空远端禁止直推 `main` 或 `master`，PR 描述本次改动内容。

在同级 Harness 检出目录运行 `node scripts/harness.mjs load --packs-dir .. --select git.release` 查看发布 Skill 与前置能力。
