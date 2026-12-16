# 开发与发布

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

## 如何核对已发布的修复

1. 查看 `distribution` 的发布提交说明，找到 `from` 后记录的 `main` 源码提交，确认它已包含目标修复。仅修改文档时，两个分支上的 README 可能不同。
2. 查看统一索引的 `releases.json`，确认 `dsh-independent-review` 对应的提交与目标发布提交一致。这里填写的是安装包的提交。
3. 在 DSH Web 中核对已安装的 `dsh-claude-review` 版本和来源提交。若索引已有更高版本，按[更新步骤](guide.md#从统一索引安装和更新)操作。
