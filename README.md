# bifang-skills-for-git

毕方的 Git 工程能力包，适用于独立 Git 仓库及由 Harness 统一管理 Git 的 Monorepo。

- [`git.commits`](.agents/skills/desktop-configure-git-commits/SKILL.md) 提供仓库级提交身份、提交模板与中文提交消息校验。提交消息校验脚本可直接使用。
- [`git.release`](.agents/skills/bifang-git-release/SKILL.md) 为 Harness 下游项目提供基线提交、需求/修复/重构分类建分支（同时对齐本地与远端主分支）、同步主分支与推送并创建或更新 PR、尝试自动合并及切回主分支清理业务分支，并配合发布流程管理标签、目标分支及远端引用复核。下游项目的非空远端禁止直推 `main` 或 `master`，PR 描述本次改动内容。
  用户说「提交」时，提交本轮改动后直接运行 `push`。命令同步主分支，门禁通过后推送工作分支、创建或更新可供评审的 PR 并尝试自动合并。同仓工作分支发出的任意开放 PR 为草稿或状态无法确认时，停止推送并保留原 PR 和工作分支。GitHub 使用 `gh pr create --draft=false`，HTTPS Gitea 使用原生 API。其他远端由用户创建可评审的 PR，兼容 `gh` 的 `BIFANG_PR_CLI` 用于复用和合并。PR 的创建与合并不经过 GitHub Actions 或其他 CI/CD，检查在本机完成后直接合并。以 `pullRequest`、`merge` 和 `cleanup` 核对实际结果，服务端确认合并后才能清理远端工作分支。遇到文件合并冲突，解决后在原工作分支重跑同一个 `push`，沿用已有 PR。「仅本地提交」在本地提交后结束。

- [`git.cleanup`](.agents/skills/bifang-git-cleanup/SKILL.md) 预览并删除已完整合入远端主分支且没有独立改动的本地及远端分支。

Harness 及 NSH、Rust 能力包的源码仓由 Harness 在同步源码时安装独立的 `bifang-nsh` 提交检查。只对涉及 NSH 的暂存变更执行[本地从零回归](https://github.com/BFTools3666/bifang-harness/blob/main/GUIDE.md#nsh-从零验证)。跨仓改动应在首次提交前分别暂存，后续提交自动复用同一份通过记录。下游项目沿用原有检查。

支持配置式钩子的 Git 在普通源码仓中直接启动私有目录里的 Node 检查脚本，省去两次 Git 目录查询。特殊 Git 目录布局仍由 Git 定位。自动更新只接管本工具登记的命令和辅助文件，保留用户已有的钩子。

在同级 Harness 检出目录运行 `node scripts/harness.mjs load --packs-dir .. --select git.release` 查看发布 Skill 与前置能力。
