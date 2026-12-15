# Review 2 处置记录

分支：`feat/xiaohongshu-assistant`。主仓库基准：`07f01b5d65cbc96008bbf21ecf346a43c1a9e3be`。没有提交、合并或 push。

独立候选：`625906b59fb4e4dc0f03ff7dad602579c519260b`。Host 快照 baseline：`4a41742f4e2e80f57722d692d45cd22b43def3e9`。安装后实际工具 job：`claude-review-58318adacf614f77`，run：`bfbefa98-9392-4d29-8d50-e7ef78bb95e2`。

## 事实

本轮经 `web` Profile 的真实 `claude_review`、DSH jobs 和 subprocess 链路完成。运行状态 completed，sourceUnchanged=true。实际 responses 和最终 modelUsage 仅 `claude-sonnet-5-5`。SDK 记录 37 turns、432411 ms、totalCostUsd=1.3560388999999997；该字段不是订阅实际扣费确认。events 同时记录 managed-range cleanup-verified 和 isolation-removed。

Reviewer 没有修改 baseline source。它新增 7 个测试文件，提出 9 个 P2/P3 发现和 1 个假设，无报告的 P0/P1。主 Agent 在另一个禁网、非 root、只读 Git 的容器独立复跑其 27 项反例：8 passed、19 failed，exit 1。前后 24 个候选文件的 sha256 与 manifest 一致。

原始报告和测试保留在该 run 的 artifacts 中。主 Agent 的复跑证据保存在开发测试 artifact 的 `independent-round2-replay.json`。历史失败没有改写为通过。

## 精确处置

| 发现 | 处置 |
| --- | --- |
| F1：凭据文件名遗漏，P2 | 在 source/collector 两种 policy 中补充 `.htpasswd`、tfvars、旧 Docker/MySQL/Maven 配置、Firebase Admin SDK 文件、shell history、wp-config、kdbx/ovpn/ppk/gpg、`.env~` 等具体名称。新增原始清单和负向对照回归。仍明确这是 name-only 策略，不是内容扫描，不保证穷尽任意名称。 |
| F2：测试主题名范围过窄，P2/P3 | collector 支持任意层级 test/tests/spec/specs/__tests__、根目录明确 test/spec 命名、bats/sql 和 tests/auth。仅正常源码/fixture 绕过 generic topic 排除，固定私有目录和 credential 类型仍拒绝。source policy 不放宽。manifest 逐文件标注 policyExceptions。 |
| F3：源变化/未知仍显示完成，P3 | 完整模型输出和成果仍保留，但状态分别改为 source-changed/source-unverified，DSH job 不再显示 completed。只检测变化，不归责 Reviewer、不回滚用户文件。 |
| F4：deadline 等同用户取消，P3 | 区分首次停止原因。deadline 为 timed-out，用户取消为 cancelled，内部诊断上限为 failed。清理后再次核对，避免 deadline 在收集期间触发仍报成功。 |
| F5：序列化输出字节越界，P3 | 按实际 JSON UTF-8 字节数二分裁剪摘要，不分割 code point，处理 CJK/emoji/JSON escape。结果 JSON 最多 12000 bytes，为 DSH 的 16000-byte wrapper cap 留出 4000 bytes。大 artifact metadata 移入完整 evidence，返回 detailsOmitted。保留未裁剪报告。 |
| F6：pipe chunk 分割多字节，P3 | 在固定 raw-byte 上限内缓存两个流的 bytes，结束时各自解码。裁剪页尾残缺序列不生成替换字符，保留真实 BOM。新增真实分段 stdout/stderr、截断与 BOM 对照。 |
| F7：read 页损坏 UTF-8，P3 | 返回预算内完整 UTF-8 前缀，nextOffset 仅按真实返回字节推进。不对齐 offset、过小页、非法编码明确拒绝。没有额外 lookahead，单次仍不超过 8192 bytes。 |
| F8：source/label 无上限，P3 | admission 在创建 job 前拒绝超过 4096 UTF-8 bytes 的 source。schema 同时限制长度。label 仅使用 basename 的前 80 个 code points。 |
| F9：外部工具 block 静默通过，P3 防御项 | assistant/stream 采用 pinned SDK block allowlist；未知 server/mcp/computer/code-execution blocks 和外部结果一律停止。user/result 内嵌 block 也核对。正常 text/thinking/redacted_thinking 有正向对照。 |

## H1 的核查

H1 依赖一个延迟执行 `spec.run()` 的 mock。当前 DSH `jobs-local.start()` 在同一同步调用栈中直接执行 `spec.run(handle)`，再构造和登记 job。插件在该调用返回前登记 live item。因此该假设不适用于本次精确绑定的 DSH `0.2.2-alpha.2`，不将不符合当前实现的 mock 行为称为已确认漏洞。没有改动 DSH 源码。

F5 的附加假设已经核查：DSH tool-jobs 的 `boundSingleText()` 确实在完整输出上施加 producer cap，不能只限制 summary 的字符数。新的 12000-byte JSON 预算给状态包装留出余量。

## 验证范围

每个已接受发现都有先失败、修复后通过的回归。完整回归包含真实 Podman 和真实 DSH subprocess Service。最终计数及镜像见[构建验收记录](<../verification.md>)。

两轮独立 Claude Review 预算已用完。1.0.1 的精确修复通过离线回归验收；不宣称又获得一轮独立 Claude 批准。剩余第 6 次合成预检仅用于安装后小型算术 fixture 和 UTF-8/collector 链路，不再审阅本插件代码。

Review 1 的 F4b 整批拒绝非法成果仍保留。Host CLI 信任边界、unsupported Git layouts、保守名称策略和非零上游替代模型请求的不确定性仍适用。
