# CairnPilot 工程规则

CairnPilot 是一个使用 Bun 的多 Agent 协作平台，面向授权研究、离线评测和需要可恢复状态的复杂任务。代码、文档和测试应保持项目自洽，不依赖外部运行记录或未公开数据。

## 开发约定

- 使用 `bun install`、`bun run` 和 `bun test`；不使用 npm、yarn 或 pnpm。
- TypeScript 使用 strict 模式；值导入和类型导入分开，模块使用 named export。
- 文件名使用 kebab-case；UI 组件使用 Tailwind utility class。
- 配置和评测产物不得包含密钥、Cookie、Token、Flag、原始响应或宿主绝对路径。
- 任何修改前先执行 `git status --short`，保留用户已有改动；修改后执行 `git diff --check`。

## 目录边界

```
packages/core/   配置、Graph、Challenge、Runtime 和 Solver 集成
packages/ui-web/ Bun.serve API 与 Web UI
packages/ui-tui/ 终端 Solver UI
apps/cli/        命令行入口
scripts/         可重复的构建、生成和静态检查脚本
```

依赖方向为 `types → config → service → runtime → UI`。Core 不依赖 UI，UI 不直接写持久化存储。

## Graph 不变量

- Host 是正式 Graph 的唯一业务写入者；Solver、Observer 和 UI 通过 Host API 提交候选或命令。
- Fact 的核心字段不可变，失效只能指向同一 Challenge 内的 active replacement；Evidence 追加不更新、不删除。
- Intent、Claim、Lease 和 GraphEvent 的状态迁移必须由 GraphService 确定性校验并保留审计事件。
- ReasonProposal 只是建议。Host 在同一事务中重读当前图、校验引用和版本、执行去重或保守 Supersede，再写入正式 Intent。
- Challenge 完成状态由 Challenge API 决定；失效引用、跨题引用、过期建议和非法 Supersede 只能记录审计结果，不能破坏正式图。
- 每个 Solver 同时最多持有一个主 Intent；每个 Intent 同时最多一个主 Claim。Lease 失效后旧 token、generation 和 session epoch 均不得写图。
- Graph 自动路径默认关闭。只有显式开启且通过对应隔离验收的开关，才允许 Reasoner、写入、Lease 或 Scheduler 产生副作用。

## 测试与门禁

提交前至少运行：

```bash
bun test
bun run typecheck
bun run check:no-directory-imports
git diff --check
```

行为变化必须有针对性测试；持久化变化必须覆盖新建、迁移和重开恢复；开关关闭时必须保持无副作用。失败时记录实际输出和未验证项，不以删除测试或放宽检查来“通过”。

## 安全边界

- 只支持用户明确授权的目标、靶场和离线样本；仓库本身不执行未授权操作。
- 不在代码、Fixture、日志或文档中提交模型密钥、平台凭据、真实 Flag 或生产数据。
- 不修改生产服务、systemd、外部数据库或平台保存记录作为开发步骤。
- UI、Prompt、自动 Claim、Solver 启动和并发策略的变更必须单独评审，不能通过隐式路径提前启用。
