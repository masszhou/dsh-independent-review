# ADR 0001 · 用 DSH 原生子会话执行 Claude 独立审阅

2026-12-16 · 已采纳 · 适用于插件 2.x

审阅者需要亲自运行测试、构造反例，系统必须阻止它修改主仓库。主 Agent 应能异步取回证据、修复后复审。已有 LiteLLM 路由和每月 Claude API 赠送额度，希望先按实际消耗评估成本，保持关闭自动充值。

## 比较过的方案

- **Claude Code CLI / Agent SDK + MCP + Podman**。1.x 已实现。在宿主机能隔离验证工具，但需要维护另一套认证、工具转发、进程管理和模型核验。移入 Cell 还需要容器管理能力或外部服务。
- **同容器 Git worktree + 提示词或 CLI 权限**。只切换目录的对照实验中，文件工具和 Bash 都能写回模拟主仓库。关联 worktree 还共享 Git 元数据。单独设置 DSH `workspace-write` 后两条写入路径受阻，但仍能读取主仓库，临时目录也有额外写权限。
- **额外 Reviewer 容器、MCP 服务或嵌套 Bubblewrap**。讨论过这些方案。前两种增加部署和通信成本，后者依赖 Cell 中的命名空间权限。本轮没有把这些能力设为运行前提。

## 决策与后果

插件调用 DSH `startActivation`，使用全新 `spawn`、独立 preset 和副本目录，固定路由到 LiteLLM 的 Claude。保留独立 Git 快照、DSH Jobs 和证据收集。子会话屏蔽通用工具，仅能通过审阅工具操作副本。Linux Cell 用 [Landlock](https://docs.kernel.org/userspace-api/landlock.html) 限制文件读写，用 [seccomp](https://docs.kernel.org/userspace-api/seccomp_filter.html) 限制系统调用。只有模型请求需要联网。macOS 保留 Podman 验证后端。隔离失败即停止。

Cell 仍与主会话共享内核和部分资源，系统工具兼容性与宿主机容器不同。每轮审阅重新拍快照，主 Agent 负责判断修复及复审，不自动应用补丁。

一次小型合成审阅实测使用 2 次 Sonnet 请求，5,633 tokens，LiteLLM 计量 $0.0136649。按子会话 ID 可复核网关用量。该样本不足以预测真实项目月费，赠送额度是否抵扣以关联组织的账单为准。
