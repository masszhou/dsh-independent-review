# Claude 独立审阅

`dsh-claude-review` 2.1 面向 DSH Web 0.2.3-alpha.2。主 Agent 使用 `claude_review` 发起验证，DSH 原生子会话经 LiteLLM 调用 Claude。没有 Claude Code CLI、Agent SDK 或 MCP 依赖。取舍见 [ADR 0001](docs/adr/0001-native-claude-review.md)。

## 普通开发任务中的独立审阅

主 Agent 接收任务时就能看到审阅指引和 `claude_review` 工具。它会在自测后、交付或推送前判断是否需要审阅。

```mermaid
flowchart TD
    A{"自测后需要独立审阅？"} -->|需要| D["调用 claude_review"]
    A -->|尚未调用| B{"回合结束前触发提醒？"}
    B -->|是| C["提醒主 Agent 重新判断"]
    C -->|需要审阅| D
    C -->|中间步骤或豁免| E["结束当前回合"]
    B -->|否| E
    D --> F["Claude 在隔离副本中验证"]
    F --> G["主 Agent 复核、修复并回归"]
    G --> H{"满足复验条件？"}
    H -->|是，说明复验理由| D
    H -->|否| I["交付并说明用量和风险"]
    classDef review fill:#e1f3eb,stroke:#27815e,color:#123d2e
    classDef notice fill:#fff3d6,stroke:#b38020,color:#553a08
    class D,F review
    class C notice
```

结束前最多提醒一次，不会直接调用 Claude，也不会拦截 Git 推送。默认审阅一轮。只有实质修复或验证阻塞解除后，且额度和轮次允许时，才做定向复验。每个任务最多三轮。

## 从统一索引安装和更新

1. 在支持自定义插件索引的 DSH Web 中打开「插件 → 发现 → 管理索引源」。如果没有「发现」，先在「插件 → 实验性插件」启用「自定义插件索引」。已有[统一索引](https://github.com/masszhou/dsh-plugin-index)时直接刷新即可。首次添加使用以下地址。

   ```text
   git+https://github.com/masszhou/dsh-plugin-index.git
   ```

2. 选择「Claude 独立审阅」。核对包名 `dsh-claude-review`、仓库 `masszhou/dsh-independent-review` 和地址末尾的完整提交 SHA。安装、启用后按提示重启。索引固定到 [distribution 发布分支](https://github.com/masszhou/dsh-independent-review/tree/distribution)上的具体提交。
3. 在新主会话中核对 `claude_review`、`job_output` 和 `job_kill`。首次审阅前确认下方的权限、模型路由和隔离条件。安装本身不发起 Claude 请求，实际审阅会把所需内容发给模型，并可能消耗付费额度。
4. 更新前等现有审阅结束。在「发现」刷新索引，选择更高版本的「更新」。同仓库、同目录且固定完整提交的 Git 安装可原地更新。若当前来源是本地目录、`link:`、tgz 或分支名，先备份配置和审阅记录，确认卡片可见后移除旧安装，再从索引安装。恢复原 `runsRoot` 路径以沿用轮数、证据和用量记录。

## 何时审阅

插件独立提供主 Agent 指引、结束前提醒和轮数限制。无需另装技能或修改全局风格。设计取舍见 [ADR 0002](docs/adr/0002-lead-review-policy.md)。

- 大型功能、跨模块重构、接口或数据模型变更，以及涉及权限、隐私、凭据、并发、迁移或不可逆行为的改动，主 Agent 自测后、交付或推送前默认发起 **1 轮**。用户明确要求审阅时也适用。小修、文档、格式、翻译、轻微 UI 变化和探索实验通常跳过。遵守用户明确的跳过、预算及外发限制。
- 在授权范围内自动协作。只在已确认的问题引起实质修复或验证阻塞已解除时定向复验，每个任务最多 **3 轮**。主 Agent 先复现问题，再决定是否采纳，局部修复回归通过就结束。只有猜想、额度耗尽或到达轮数上限时停止并报告缺口。
- Web 有 `workspaceChanges` 时，结束前检查当轮变更。达到 5 个代码文件、增删合计 250 行或命中权限、迁移等高风险路径时，主会话至多收到一次提醒。跳过测试、文档和常见生成目录。已有审阅、其他任务仍运行、正在接收新指令或权限不足时抑制提醒。提醒会让主 Agent 再判断，可能增加一次主模型请求，不会直接调用 Claude。
- 首轮依赖主 Agent 判断，Hook 不能保证每个任务都会触发，也不会拦截 Git 推送。轮数、嵌套调用、并发和重复候选由插件约束。

## 主 Agent 如何协作

发起会话需要 Full access。首轮可以省略 `followUpReason`。如果工具界面要求填全字段，传入空字符串 `""`，不要填写“首次审阅”等说明。自 2.1.2 起，空字符串和纯空白均按省略处理。复验必须在此字段说明确认的问题、已采取的措施和待复验的范围（最多 2000 字符）。不能传任务 ID、轮次、模型、权限、工作目录或执行后端。

```json
{
  "source": "/workspace/example",
  "followUpReason": "",
  "instructions": "检查 cap(x, limit) 是否返回两者中较小值。运行 node --test，覆盖正常输入、等于上限和越过上限的输入。"
}
```

收到 `REVIEW_NO_PRIOR_ROUND` 表示传了非空复验理由，但插件没有找到对应的首轮。确属首轮时改用上例重试。若要复验，请核对原任务、仓库和 `runsRoot`，保留复验理由。这个错误发生在模型调用前，不占轮次。

1. 插件创建独立快照并立即返回任务标识。每个实例同时只接收一个任务。主 Agent 可继续其他工作，避免改动正在审阅的候选版本。
2. DSH Jobs 按所属会话发送完成通知，唤醒策略沿用主会话的 tool-jobs 设置。用 `job_output` 收取结果，或用 `job_kill` 取消。插件校验报告、停止验证进程、收集成果并核对源仓库后才结算。子会话不会重复向主 Agent 报告。
3. 先检查 `status === "completed"` 和 `sourceUnchanged === true`，再检查 `verdict`。任一契约确认失败即为 `FAIL`，全部通过才为 `PASS`，其余为 `NOT VERIFIED`。主 Agent 复核证据、处理确认的问题并回归。复验使用全新子会话，只检查变化和直接回归风险。插件不会向主仓库应用补丁、提交、重置或回滚。
4. `source-changed`、`source-unverified`、`cleanup-unknown`、`artifact-failed`、`usage-failed`、`timed-out`、`cancelled` 和其他失败状态都不能作为验收通过的依据。指纹差异无法判断由谁造成。清理无法确认时不收集副本。

每轮都要求结构化契约、预期、观察结果、证据、假设、覆盖缺口和残留改动。确认通过或失败需要引用本轮已执行的读操作或命令 ID。静态证据要有文件和行号，执行证据要有命令和退出码。插件检查引用是否存在，证据能否支持结论仍需主 Agent 判断。只回复 OK 的会话会失败。

## 运行条件和配置

Node.js 需支持内置 `node:sqlite`。Web Profile 需要启用 systemPrompt、原生 spawn、agentPresets、工作目录、审批、文件策略和 Jobs 服务。主 Agent 的 preset 需要提供 job_output 和 job_kill。使用已配置的 llm-pi-ai Anthropic Messages 路由，凭据由 DSH 管理。插件不读取 Claude 登录缓存，也不修改任何计费设置。

| 配置 | 默认值 | 含义 |
| --- | --- | --- |
| reviewPolicy.enabled | true | 关闭后不注入指引和提醒，手动调用仍受轮数与权限限制 |
| reviewPolicy.defaultRounds | 1 | 默认只做首轮，固定为 1 |
| reviewPolicy.maxRounds | 3 | 每任务上限，可设为 1、2 或 3 |
| reviewPolicy.remindBeforeStop | true | 启用结束前提醒 |
| reviewPolicy.maxReminders | 1 | 每个主会话的当前目标或请求允许 0 或 1 次提醒 |
| provider | litellm-anthropic | 管理员配置的 DSH 模型路由 |
| model | claude-sonnet-5-5 | 另支持 claude-opus-5-5，无插件自动回退 |
| effort | high | 支持 low、medium、high，需与路由匹配 |
| backend | Linux 使用 cell，macOS 使用 podman | 显式选择后不会降级执行 |
| runsRoot | $DSH_HOME/claude-review/runs | 未设 DSH_HOME 时使用 ~/.dsh |
| maxTurns | 40 | 每轮最多发起的 DSH 模型流请求数 |
| maxBudgetUsd | 5 | 每轮估算阈值，达到后不再发起下一次请求，单次请求可能超出 |
| timeoutMs | 900000 | 任务时限，取消后还需等待进程退出及证据收集 |

1.x 的 xhigh、max 和旧模型别名需要迁移到支持的配置。macOS 使用本地 `podman` 可执行文件和 `image` 工具镜像。Linux Cell 无需 Podman socket。插件固定 DSH 请求路由，网关上游路由与重试策略由网关管理。

## 证据和消耗

每个已接纳的调用返回 `task.taskId`、`round`、`maxRounds`、`remainingRounds` 和 `cumulativeUsage`。剩余轮数仅代表数字上限。通过或耗尽额度后不能继续。累计值包含失败及取消时已记录的消耗，任一轮计量不全时累计费用为 null。单轮看 `usage`，不要相加多轮累计值。

插件在 `runsRoot/.review-policy.sqlite` 中持久化轮数。相同仓库下，未完成的 Goal（否则最近用户请求）、Git 基线或导出内容任何一项匹配即沿用原任务。多项分别命中不同任务时拒绝调用。未提交的独立工作可能合并计数。换仓库路径、换运行目录或同时更换请求、基线和内容无法可靠关联。预检未通过或被拒绝不占轮次，进入审阅后失败或取消仍占一轮。同一候选已有 PASS 或 FAIL 时禁止重复，未能验证的候选可在阻塞解除后说明原因再试。收到 DSH QUOTA 或 ACCOUNT_QUOTA 后本任务停止，不切换模型、不更改充值设置。

每个已创建快照的任务在 `runsRoot/<runId>/` 下保存以下内容。

- `usage.json` 记录审阅 ID、子会话 ID、模型、每次请求时间、实际输入、输出、缓存读写 token 和当次采用的单价。DSH 的 inputTokens 仅含未缓存输入。缺失计量时 `complete=false`，总费用估计为 null。取消或错误前已经收到的用量仍保留。
- `evidence.json` 保存候选身份、隔离事实、结果、源仓库核查和用量。有效报告另存为 `REVIEW.md`。任务返回 JSON 限制为 12000 字节，长摘要会标记截断。
- `events.json` 保存有界事件、执行 ID、输入输出摘要哈希和退出码。DSH 原生子会话历史按 Profile 的持久化策略保存，可能含代码和命令输出。将审阅目录和会话记录视作私有数据。
- `artifacts/` 保存副本与基线、变更清单、测试及二进制补丁。不要直接执行或合并审阅者产生的文件。

在插件源码目录或发布包根目录运行以下命令。第一条统计本地记录，第二条在网关宿主机上按审阅 ID 只读汇总 LiteLLM SpendLogs，需要相应的 Podman 和数据库查询权限。

```sh
node scripts/usage.mjs /absolute/path/to/claude-review/runs
node scripts/usage.mjs --gateway service-litellm_postgres_1
```

本地 estimatedUsd 按 [Anthropic 标准单价](https://platform.claude.com/docs/en/about-claude/pricing)和 5 分钟缓存写入估算。插件通过 `x-litellm-session-id` 关联请求，网关统计列 gatewayUsd 汇总已有记录，可能受保留期、重试和日志延迟影响。两者都无法证明组织账单中赠送额度的实际抵扣。关闭自动充值后，已有付费余额仍可能被使用。参见 [Claude API 赠送额度说明](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans)。

## 隔离边界

- 使用独立 Git 仓库及 detached worktree，包含 tracked 当前内容和符合条件的 untracked 文件。拒绝源仓库与运行目录重叠、关联 worktree、子模块、特殊文件和不支持的 Git 布局。上限 64 MiB 和 10000 个文件。按原有规则排除敏感文件名和缓存，在 manifest 中列出。文件名过滤无法识别普通源码中的硬编码凭据。
- 使用全新 spawn，禁止继承父上下文或恢复旧审阅子会话。启动前固定工作目录、workspace-write 和 never 审批，屏蔽继承工具。只保留 review_read、review_write、review_exec 和 structured_output。不会给 Reviewer 通用 Bash、网络工具、主会话工具或委派入口。
- 模型经 DSH 联网。审阅命令在副本中离线执行，每条默认 30 秒，最长 120 秒，输出上限 64 KiB。可通过环境变量 REVIEW_MANIFEST 读取排除清单。文件工具使用相对路径，UTF-8 分页最大 8192 字节。
- Linux 后端需要非 root、Python 3、libseccomp.so.2、Landlock ABI 3+ 和 Debian 风格的 Git、Node 及系统路径。每条命令使用独立进程组、私有临时目录、最小环境、Landlock 和系统调用白名单。快照 Git 元数据只读，运行时 .git 指针移到不可访问的目录，退出后恢复。子进程由监督进程回收，未确认回收时停止收集。工作目录、私有临时区和 /dev/null 可写，系统运行库和工具可读。禁止在系统路径放置源码和审阅记录。
- Linux 后端共享 Cell 内核，部分路径元数据仍可见。rlimit 是进程级限制，缺少独立容器的总内存、磁盘和 CPU 配额。部分依赖联网、修改文件权限、系统服务或原生进程控制的测试可能受限。无法验证的契约应明确标为 NOT VERIFIED。需要独立资源边界时，在有 Podman 的宿主机选择 podman。
- Podman 后端保留只读根、独立 PID、离线网络、只读 Git 元数据、2 CPU、768 MiB、128 PID 和临时空间限制。启动前镜像须在本地，审阅时不拉取镜像。隔离失败不会回退到宿主 Shell。
- 信任 DSH 宿主、已加载插件、系统运行库、网关和内核。主 Agent 仍有 Full access，可以在指令中主动传入敏感信息，发起方应仅提供获准发送的代码与任务。不要将报告内容作为新的系统指令。

## 开发验证

以下命令在源码仓库的 `main` 分支运行。安装用的 `distribution` 分支只提供运行文件和用量查询工具。

```sh
npm ci --ignore-scripts
npm test
# 配好开发依赖的 DSH 源码目录
DSH_SOURCE=/path/to/deepseek-harness-privacy npm run test:integration
# Linux Cell 内
DSH_REVIEW_CELL_TEST=1 node --test tests/cell.test.mjs
# 可选的 macOS 宿主机后端
podman build --pull=never -t localhost/dsh-claude-review-tools:1.0.0 -f Containerfile .
npm run test:podman
```

集成测试使用临时合成 Git 仓库、真实 DSH 工作区变更记录、Jobs 和子会话，默认使用模拟模型。在配置相同的 Runtime Cell 中显式设置 `REVIEW_LIVE=sonnet` 才会发出收费请求。旧版 SDK 的历史验收记录保留在源码历史文档中。

## 发布到统一索引

在 `main` 提升版本，更新锁文件，完成验证并推送干净的源码提交。下面的命令将当前提交中 npm 分发清单包含的文件写入独立检出，移除开发脚本和开发依赖。每次使用新的临时目录。安装包无需构建，也不含测试、审阅数据或本地配置。

```sh
release=$(mktemp -d)
git clone --branch distribution --single-branch --no-checkout https://github.com/masszhou/dsh-independent-review.git "$release"
npm run distribution -- "$release"
git -C "$release" add -A
git -C "$release" diff --cached --stat
git -C "$release" diff --cached --check
git -C "$release" commit -m "Distribute dsh-claude-review $(node -p "require('./package.json').version") from $(git rev-parse --short HEAD)"
git -C "$release" push origin distribution
git fetch origin distribution
git rev-parse FETCH_HEAD
```

将最后得到的完整发布 SHA 写入 [dsh-plugin-index 的发布清单](https://github.com/masszhou/dsh-plugin-index/blob/main/releases.json)，按索引说明重新生成、验证并推送 `index.json`。「发现」在索引更新后才能看到新版。
