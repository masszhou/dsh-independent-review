# Claude 隔离审阅：1.0.1 构建验收记录

这是不可变发行包的构建记录，不提前宣称部署验收完成。实际安装版本、发行包 sha256 和最后一次真实合成预检结果在部署后单独交付。

分支：`feat/xiaohongshu-assistant`。主仓库基准：`07f01b5d65cbc96008bbf21ecf346a43c1a9e3be`。本任务没有提交、合并或 push 源码。

## 授权和环境

用户在实施前一次确认了隔离方案、当前 `web` Profile 正式安装、固定 Sonnet 5.5 和预算。真实合成预检最多 6 次，本插件独立 Claude Review 最多 2 轮。本构建时合成预检为 5/6，Review 为 2/2。第 6 次只用于安装后的合成算术 fixture，不再审阅插件代码。

本任务不操作舵机，不改 `.claude` 配置，不改业务插件或现有 Claude provider 路由。没有修改 DSH checkout。

| 项目 | 实际值 |
| --- | --- |
| DSH / Profile | `0.2.2-alpha.2` / `web` |
| GUI | `http://127.0.0.1:3080` |
| Host | macOS arm64，Node `25.4.0` |
| Podman Client / Server | `5.6.0` / `5.6.0` |
| SDK / bundled CLI | `0.3.263` / `2.1.263` |
| SDK peers | Anthropic API SDK `1.10.0`，MCP SDK `1.32.2`，zod `4.4.3` |
| 固定模型 / effort / CFC | `claude-sonnet-5-5` / `high` / `0` |
| 工具镜像 tag | `localhost/dsh-claude-review-tools:1.0.0` |
| 工具镜像 ID | `19622f1664be8715642cc536d21cae3743ad9da13908779d7b665ff45d0594a1` |

镜像包含公共工具和固定离线依赖，不包含本插件 runtime 代码，因此镜像版本与插件 patch 版本独立。每次运行解析固定 image ID，不在 Review 中拉取镜像。

## 安全矩阵

| 契约 | 观察与回归 |
| --- | --- |
| dirty snapshot | tracked 当前字节、staged、unstaged、删除和 eligible untracked 均纳入，原 index 不变 |
| 原 Git metadata | 原仓库不共享；独立仓库及 worktree `.git` 只读挂载；update-ref 等负例失败 |
| Host 执行隔离 | 仅 3 个 review MCP tools；所有读写和 Shell 都在容器；不回退 Host Shell |
| 文件越界 | Shell、symlink、hardlink、parent symlink、rename `.git` 和 traversal 反例拒绝 |
| 网络 | 同一 IP 的 control 成功，禁网实例得到 `ENETUNREACH`，不是 DNS 失败 |
| OS 约束 | uid1000、CapEff=0、NoNewPrivs=1、seccomp=2、只读 rootfs、无 sockets、独立 PID/IPC |
| 资源 | 2 CPU、768MiB、128 PID、128MiB tmpfs；命令 deadline 和 server-side lifetime 均实测 |
| 清理 | 先关闭 admission、排空 handler、等待 managed process range；再销毁容器、收集成果 |
| 原字节身份 | 禁止 attributes checkout 转换，逐文件校验完整集合、sha256、长度、mode |
| ignore | 使用冻结 baseline ignore；Reviewer 修改/删除 ignore 无法隐藏新增测试；剪枝忽略的大文件和链接 |
| 敏感文件 | 固定名称/类型排除，补充两轮反例；不是内容级 secret scanner |
| 成果测试 | 典型 test/spec 布局、auth/token 主题测试保留；固定 private 类型不放宽；manifest 标注例外 |
| 模型 | init、stream、assistant、最终 usage 全面核对；未知工具/content block 拒绝 |
| 状态 | source changed/unknown 不报 completed；deadline 与用户取消区分；清理未知不读成果 |
| 字符与输出 | UTF-8 pipe 和分页完整；结果 JSON ≤12000 bytes，为 16000-byte wrapper 留余量 |
| 调用权限 | live owner 和 Host Full access；不接受调用者 cwd/model/backend；长度在建 job 前限制 |

## 回归

最终 1.0.1 runtime 的完整命令：

```sh
DSH_REVIEW_PODMAN_TEST=1 \
DSH_REVIEW_SUBPROCESS_PACKAGE="${DSH_ROOT:?请设置 DSH 仓库的绝对路径}/packages/bundle/base/node_modules/@deepseek-ai/dsh-subprocess-local" \
npm test
```

结果：**103 passed、0 failed、0 skipped**。包含实际 Podman 边界、实际 DSH subprocess Service、FIFO Host 用例、UTF-8 和全部接受的 Review 回归。普通 `npm test` 没有配置 live integration 环境时会明确 skip 环境依赖项，不能与上述完整结果混淆。

## 真实模型预检历史

| 次数 | 结果与处置 |
| --- | --- |
| 1 | 内建注册 metadata 与旧 process-group EPERM 观察导致失败；区分注册和执行授权，并改用 numeric ps 观察 |
| 2 | 已主动写入并执行反例，最终 model mismatch；保留 failed，补充诊断 |
| 3 | 无代码/无工具 telemetry 通过；不能替代主动审阅准入 |
| 4 | response 为 Sonnet，但 usage 含 Haiku 4.5；严格拒绝，不静默换模 |
| 5 | 固定三个默认 alias 后完整完成，responses/usage 仅 Sonnet；原 source unchanged；报告和测试保留 |

第 5 次 run 为 `b20871aa-e045-4f7c-a439-189f36b148ca`。SDK 记录 8 turns、totalCostUsd=0.04189230000000001。脱敏事实见[fixture](<../tests/fixtures/model-preflight.json>)。这些价格字段不确认订阅实际扣费。

模型约束是 detect-and-stop。不能保证零上游替代模型请求；检测到不一致就停止。旧失败证据没有重标为成功。

## 两轮独立 Review

第 1 轮有有效报告和反例，但运行器最终因旧 native-validation 审计问题 failed。主 Agent 在新禁网容器重放 13 项反例，6 passed/7 failed，与报告一致。接受的修复已回归；F4b 整批拒绝非法成果保留。详见[第 1 轮处置](<reviews/round1-resolution.md>)。

第 2 轮由正式安装的工具经真实 DSH jobs/subprocess 完成。候选 `625906b59fb4e4dc0f03ff7dad602579c519260b`，run `bfbefa98-9392-4d29-8d50-e7ef78bb95e2`。状态 completed，sourceUnchanged=true；模型仅 Sonnet，managed-range cleanup 和容器删除均已核对。SDK 37 turns、432411ms、totalCostUsd=1.3560388999999997。

主 Agent 另起受保护容器重放第 2 轮 27 项反例，8 passed/19 failed；前后 24 个候选文件 hash 一致。9 个 P2/P3 发现均有精确处置和回归；H1 的延迟 jobs.start 假设与当前同步 Service 实现不符。详见[第 2 轮处置](<reviews/round2-resolution.md>)。两轮均无报告的 P0/P1，但这不是无漏洞证明。

## 安装经验与显示

1.0.0 曾通过正式管理器安装，返回 application=applied。live Config 和 Tool 注册、负面 admission、完整 Review2 都已经验证。SDK 两个必需 peer 已显式固定；剩余 Profile peer 警告属于其他现有插件，保持不动。

1.0.1 必须在安装后用剩余的一次合成预检确认实际加载的修正代码。不可仅凭源码测试宣称部署完成。发行包和部署后的记录分开，避免在打包前写入未发生的结果。

原创 SVG 已通过 XML/尺寸检查，中英文 locale 具备标题和描述。没有浏览器渲染截图，不宣称视觉验收。

工具 schema 序列化为 990 字符；按 ceil(chars/4)+4 的 heuristic 为 252 tokens。不是 provider tokenizer 的精确计数。

## 保留限制

- Host、Podman、内核、官方 SDK/CLI 属于可信计算基；Host CLI 不是完整 OS sandbox，仍使用原生认证和网络。
- Node 路径校验不等于 openat；并发恶意 Host 进程和内核逃逸不在边界内。
- source 必须标准 Git root；linked worktree/submodule/split/sparse index 不支持。64MiB/10000 文件上限。
- 敏感名称策略可能排除正常源码，也不能识别普通源码内的所有硬编码凭据。必须报告 manifest 的覆盖排除。
- eligible 非法路径、链接或特殊成果导致整批 collection 拒绝。原 worktree 留存，不承诺部分恢复。
- 相同原始工具输入用明确标注的一次性 FIFO 关联，不冒充 SDK 精确 handler ID。
- 离线镜像只预装 Node/Python/Git 等工具和本插件依赖。其他项目依赖需要可信 Host 提前准备，Review 不临时开网。
- 未自动删除 run、报告、patch 或失败证据；用户决定后续保留策略。
