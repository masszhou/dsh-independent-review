# Claude 独立审阅

主 Agent 完成自测后，可调用 Claude 在隔离副本中运行测试、查找反例。主 Agent 负责复核证据、修复问题并报告结果。

2.1.3 支持 DSH Web `0.3.0-rc.4` 和 `0.2.3-alpha.2`。升级宿主后可从 Discover 更新插件，无需开启兼容性豁免。

## 哪些规则会强制执行？

| 目标 | 当前实现 |
| --- | --- |
| 大型或高风险代码任务至少审阅一轮 | 系统提示词要求，结束前按条件提醒（Hook），由主 Agent 决定 |
| 每个任务最多审阅三轮 | 插件代码强制执行 |
| 防止重复审阅相同候选 | 插件拦截已判定通过或失败的相同快照 |
| 防止 Reviewer 修改主仓库 | 执行环境隔离，Reviewer 只能在副本中改代码 |
| 防止 Reviewer 嵌套发起审阅 | 插件代码强制执行 |
| 未审阅禁止 Git Push | 未实现，插件不会拦截推送 |

## 普通开发任务中的独立审阅

插件启用后，主 Agent 会收到审阅指引和 `claude_review` 工具。**默认审阅一轮**。只有实质修复或验证阻塞解除后，且额度和轮次允许时，才做定向复验。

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

回合结束前最多提醒一次。提醒本身不会调用 Claude。

## 分支与更新

| 分支 | 用途 |
| --- | --- |
| [`main`](https://github.com/masszhou/dsh-independent-review/tree/main) | 开发和维护源码、测试与文档 |
| [`distribution`](https://github.com/masszhou/dsh-independent-review/tree/distribution) | 存放打包后的插件，供 DSH 安装 |

两个分支各自保留提交历史。GitHub 显示的落后提交数不代表漏掉的修复数。

在 DSH Web「插件 → 发现」刷新[统一索引](https://github.com/masszhou/dsh-plugin-index)，选择「Claude 独立审阅」。

<a name="从统一索引安装和更新"></a>
<a name="运行条件和配置"></a>
<a name="发布到统一索引"></a>

[安装与配置](https://github.com/masszhou/dsh-independent-review/blob/main/docs/guide.md) · [审阅结果与费用](https://github.com/masszhou/dsh-independent-review/blob/main/docs/guide.md#证据和消耗) · [隔离边界](https://github.com/masszhou/dsh-independent-review/blob/main/docs/guide.md#隔离边界) · [开发与发布](https://github.com/masszhou/dsh-independent-review/blob/main/docs/development.md)
