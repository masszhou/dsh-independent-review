# Claude 隔离审阅

正式 DSH Host 插件。工具名 `claude_review`。现有 `subagent_claude_code` 路由保持不变。

## 使用

前提：发起 session 必须处于 Host Full access。插件不会替受限 session 自动提升权限。每个插件实例同时只运行 1 个 Review。`source` 最多 4096 UTF-8 bytes，`instructions` 最多 30000 字符。

1. 将绝对 Git 根目录填入 `source`。
2. 将审阅范围、关键契约和测试命令填入 `instructions`。
3. 使用 `job_output` 收集返回的 job ID。
4. 如需取消，使用 `job_kill`。
5. 根据结果中的 `evidencePath` 检查成果。

插件不会合并成果，不会提交原仓库，不会执行 stash/reset/checkout。Host 只在新建的独立审阅仓库生成内部快照 commit。Reviewer 不得提交。

## 验证式审阅

插件源码中的固定 `systemPrompt` 要求 Claude 按 `instructions` 给出的验收契约审阅。对关键契约，Claude 检查正常路径和最相关的失败路径，必要时编写最小反例。Claude 不以缺陷数量为目标，也不擅自扩大范围。

报告先列逐项契约结果：`PASS`、`FAIL` 或 `NOT VERIFIED`。Claude 写明预期行为、实际行为和证据。如果执行了测试，记录命令和实际退出码；如果只做静态核查，注明文件和行号。证据不足的疑点单列为假设，不算已确认缺陷。该规则约束审阅提示，不替代对报告证据的复核。

## 模型配置

独立插件的 Config 是 Review 的唯一模型来源，默认 `claude-sonnet-5-5`。工具调用者不能覆盖模型。每次结果明确记录 requested model。

此默认值与用户在 2026-11-19 确认的正式 Claude 配置一致。Review 不自动继承通用 provider 后续的模型更改，也不改写该 provider。

Config 的 `effort` 默认 `high`，可设为 `low`、`medium`、`high`、`xhigh` 或 `max`。插件通过 `CLAUDE_CODE_EFFORT_LEVEL` 请求该值。Claude Code 可按模型支持情况或组织限制调整实际 effort。`CLAUDE_CODE_ENABLE_CFC` 仍固定为 `0`。

如果要手动设置，在当前 Profile 的 `cordis.patch.yml` 顶层添加以下条目。如果已有 `id: claude-review` 条目，只修改其中 `config` 下的两个字段，保留其他字段。请等正在运行的 Review 结束后再保存：Profile 重载插件时会取消其未结束的 job。

```yaml
- id: claude-review
  name: dsh-claude-review
  config:
    model: claude-sonnet-5-5
    effort: medium
```

插件从唯一 `model` 派生 `ANTHROPIC_DEFAULT_HAIKU_MODEL`、`ANTHROPIC_DEFAULT_SONNET_MODEL` 和 `ANTHROPIC_DEFAULT_OPUS_MODEL`，防止辅助任务使用不同的默认模型。调用者不能覆盖这些值。SDK `availableModels` 和 `enforceAvailableModels` 同时约束本地选择。

插件禁止配置中的 fallback，拒绝交互 fallback，并核验 init、实际 assistant response 和 usage 的模型。真实预检曾检测到辅助 Haiku usage并拒绝结果；固定别名后的主动预检只记录 Sonnet。该事实不能证明所有自动 fallback 请求都能在发送前阻断。检测到不一致时停止，不声称替代模型从未收到请求。别名含义见[官方模型配置](https://code.claude.com/docs/en/model-config.md)。

## 执行边界

- Host 创建独立 Git 仓库及其 detached worktree。原仓库所有 Git 元数据都不共享。
- 原 checkout 不挂载到容器。容器只得到独占 worktree 可写视图，以及独立审阅 Git 元数据和 `.git` 文件的只读视图。
- 工具容器使用 `--network=none`、非 root、`--cap-drop=ALL`、`no-new-privileges`、seccomp、只读 rootfs 和独占 tmpfs。
- CPU 上限 2、内存上限 768 MiB、PID 上限 128、临时空间上限 128 MiB。每条命令最长 120 秒，捕获的 raw output 最多 64 KiB。
- 每次运行将镜像 tag 解析为固定 image ID。镜像必须已安装；不在 Review 中拉取镜像。
- 运行初始化失败时直接停止，不回退到 Host Shell。
- Host deadline 负责判断命令超时。超时或取消后先删除本次专属容器，再收集文件。清理结果未知时不读取 Reviewer 成果。
- 命令可以返回 124/125/137；只有容器仍处于 running 状态时，插件才保留这些结果。125 可能表示 Podman exec 自身失败，因此结果标记 `commandStartUncertain`，不把它当作已确认的脚本执行证据。
- Host 异常退出时，Podman server 仍会在配置运行上限加 30 秒后终止本次容器并自动删除。该机制不是即时崩溃检测。
- 容器不继承镜像环境或 Host proxy，禁用镜像附带 volumes 与 healthcheck。
- Native Claude tools 全部禁用。只开放插件定义的 MCP read/write/exec。所有这三类操作均在容器执行，不在 Host 解释 Reviewer Shell。
- Host Claude CLI 使用空的专属 cwd，关闭 filesystem settings、hooks、connectors、skills 和扩展工具入口。认证仍由 Claude CLI 在 Host 自行完成；插件不读取或导出认证缓存。

**工具隔离不等于整个 Claude CLI 的 OS 隔离。** Host CLI 仍需要网络及原生认证。容器不获得凭据、主仓库、浏览器 Profile、硬件或容器管理 socket。Host 本身、Podman、内核和官方 SDK/CLI 属于可信计算基。恶意 Host 进程或内核逃逸不在此边界内。

## 快照及成果

快照包含 tracked 当前内容和 eligible untracked 文件。插件在读取前剪除本地 Git ignore 目录，保留 ignore 规则覆盖的 tracked 文件。插件不加载全局 Git ignore 配置。

敏感文件名及依赖缓存排除并记录。保守文件名规则也可能排除名称含 `token`、`account` 等词的正常源码。它不是内容级 secret scanner；不能保证任意普通源码文件都不含硬编码凭据。Reviewer 必须根据只读 `/candidate/manifest.json` 声明排除范围。

source 与运行目录不得重叠。默认上限为 64 MiB、10,000 个文件。支持标准 Git root、index v2/v3/v4 和 unborn repository。首版拒绝 linked worktree、submodule、split/sparse index、symlink/hardlink 以及不支持的路径。详见 [workspace 模块](<src/workspace.mjs>) 和 [测试](<tests/workspace.test.mjs>)。

成果收集使用快照时冻结的 ignore 规则。Reviewer 修改 ignore 不能隐藏新增测试。成果中的常规 test/tests/spec/specs/__tests__ 目录、根目录明确 test/spec 命名文件和 bats 测试，可以保留 `token` 等普通主题名称。规则只适用于允许的源码/fixture 类型，manifest 会记录这些例外；固定 credential 类型和私有目录仍排除。

如果 eligible 成果包含非法路径、symlink、hardlink 或特殊文件，收集器拒绝整批成果。它不尝试部分恢复。原 worktree 和运行诊断仍保留，不能把这类运行称为成功。

成果保留在独立 run 目录。`evidence.json` 包含候选身份、模型事实、隔离证据、执行摘要、成果位置和原仓库检查。`events.json` 只保存有界诊断，不保存完整 SDK stream 或环境。报告、patch、新增测试与当前文件摘要由成果收集器保存。

原仓库前后检查仅用于检测变化。发现并发变化时，插件不归责 Reviewer，也不回滚用户文件。源变化和检查失败分别返回 `source-changed`、`source-unverified`，不再显示 completed。deadline 返回 `timed-out`，用户取消返回 `cancelled`。

返回 JSON 最多 12000 bytes，并为 DSH 的 16000-byte 输出上限留出包装余量。完整报告保留在 evidence 中。`summaryTruncated` 和 `detailsOmitted` 表示需要读取完整 evidence。

read 工具只读取 UTF-8 文本，按完整字符分页。使用返回的 `nextOffset` 续读。不对齐 offset、页不足以容纳一个字符或非法 UTF-8 都会明确报错。exec 可以运行项目自己的二进制解析程序。

## 安装及测试

以下命令用于含 lockfile 的开发目录。构建前须在可信 Host 准备好 Node base image。Review 期间不会拉取镜像或安装依赖。

```sh
podman build --pull=never -t localhost/dsh-claude-review-tools:1.0.0 -f Containerfile .
npm ci --ignore-scripts
npm test
npm run test:integration
```

通过 DSH `plugin_manager` 的 `install_bundle` 操作安装本包目录或发行 tgz。不要通过手工编辑 Profile 配置文件安装或卸载插件，也不要在 Profile 手工执行安装命令。如果管理器要求先 remove 再 install，先结束本插件的活跃 job；卸载会取消它们。默认 run 存储目录为 `~/.local/share/dsh-claude-review/runs`，可通过 Config 的 `runsRoot` 改变。测试生成物只放在本包的 `tests/artifacts/`。

插件使用官方 Claude Agent SDK `0.3.263`，不复制通用 provider 私有实现。生命周期通过 DSH 公共 `subprocess` Service 管理。独立测试程序可使用自带的受管进程 adapter。

## 验证状态

[原 1.0.1 发行包的构建验收记录](<docs/verification.md>)记录了两轮独立审阅及当时的 103 项回归结果。当前源码包含后续的审阅提示和 effort 配置改动。运行 `npm ci` 和 `npm test` 可验证当前版本。默认跳过需要 Podman 镜像或 DSH subprocess 服务的集成测试，启用方法见验收记录的「回归」一节。

工具 schema 序列化为 990 字符。按 4 字符/token 加固定开销的 heuristic，新增 1 个工具约 252 tokens。它不是 provider tokenizer 的精确计数。

## 图标

本包[图标](<icon.svg>)为本任务原创 SVG，无外部素材依赖。
