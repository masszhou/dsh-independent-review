# 独立 Review 第 1 轮处置

分支：`feat/xiaohongshu-assistant`。原仓库基准：`07f01b5d65cbc96008bbf21ecf346a43c1a9e3be`。独立导出候选：`ba7db7e7398989741d55ec46d92ed3c83534397f`。

Claude 已生成报告和 13 项反例测试。运行器最终仍标记 failed：SDK 对一个 write 请求返回 validation error，handler 没有执行，旧审计器却将它留在 unfinished 状态。没有把这次运行改写为成功。

主 Agent 在新的禁网 Podman 中复跑原候选的 13 项反例：6 passed、7 failed、exit 1，与报告相符。复跑前独立核对了 17 个候选文件的 sha256。原报告和测试保留，不用后续修复替换历史证据。

| 发现 | 处置与证据 |
| --- | --- |
| F1 P2：124/125/137 误判为容器超时 | 改由 Host deadline 判断超时；特殊退出码只有在容器仍 running 时才作为结果返回。125 可能来自 Podman 自身，因此标明 `exitCodeOrigin=podman-exec` 和 `commandStartUncertain=true`，不声称已确认脚本启动。真实 Podman 新回归先失败、修复后通过；真正超时仍销毁整个容器。 |
| F2 P2：敏感名称漏检 | 覆盖 `.env` 变体/后缀、kubeconfig、tfstate、数据库/云认证文件、jks/p8。新增精确反例先失败后通过；两类文件策略均保留固定敏感排除。 |
| F3 P2：auth 主题测试遗漏 | 仅成果收集允许根 `tests/` 中普通源码/fixture 绕过泛化主题名规则；source export 仍保守。manifest 记录 `pathPolicy` 和逐文件 `policyExceptions`。真实 credential 文件类型仍排除。精确反例先失败后通过。 |
| F4a P3：ignored 奇异名称阻止快照 | 将 eligible path 校验移到冻结 ignore 判断之后。ignored 大文件、symlink 和目录不读内容；eligible 非法名称继续拒绝。反例先失败后通过。 |
| F4b P3：一个非法成果使完整收集失败 | 保留 fail-closed 策略，不做部分信任或静默跳过。原 worktree 和运行证据仍保留。声明为已知限制，不标记已修复。 |
| F5 P3：相同参数的并发调用无法关联 | 对相同 name+raw input hash 使用一次性 FIFO；诊断显式标明 `fifo-identical`，不假称 SDK 提供了身份。未知/重用 ID 仍拒绝；zod 剥离未知字段仍不能绕过 raw hash。精确反例先失败后通过。 |
| F6 P3：参数超限在 job 创建后才拒绝 | 在 tool admission 前核验绝对 source、非空 instructions 和 30,000 字符上限。反例先失败后通过。 |
| H1：DSH subprocess 契约是假设 | 新增真实 Cordis + 已编译 DSH subprocess Service 测试，验证 argv、环境 replacement、SDK exit 适配和 `waitForExit`。1/1 passed，无模型调用。仍需当前 Profile 的真实工具验收。 |

额外运行器修正：明确 native error、没有 handler claim/attempt 的已知 proposal，只在关闭 handler admission、验证 CLI quiescence 并完成 drain 后结算为 `native-rejected-unexecuted`。它不是 executed。缺少 handler 的 native success、未知 ID、正在执行或失败的 handler、输入 fingerprint 变化仍失败。

Review 容器的 seccomp 拒绝创建 FIFO fixture，第一轮原测试因此出现 1 个环境失败。已把四种链接/特殊文件测试拆开；只有 Linux 明确返回 EPERM/EACCES 的 FIFO fixture creation 才标记 skip。Host 仍真实创建 FIFO 并验证拒绝。没有开放容器权限。

本轮之后新增了真实 DSH seam 测试、参数准入回归和分发测试资源。运行时改动只涉及上述发现及收尾审计状态机，没有新增业务功能。
