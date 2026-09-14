# CairnPilot

CairnPilot 是一个面向授权研究、离线评测和复杂自动化任务的 Graph-Controlled 多 Agent 平台。它把探索建议、验证证据和执行生命周期统一沉淀到 Host 控制的持久化 Graph 中，让多个 Solver 可以并行探索、连续接力，并在崩溃或会话重启后恢复。

核心原则是“模型负责探索，Host 负责确定性状态”：Reasoner 只提交结构化建议，Host 校验引用、版本和状态后，原子地创建正式 Intent、记录审计事件，并在需要时执行保守 Supersede。正式 Fact、Claim、Lease 和 GraphEvent 始终有明确的生命周期和回放边界。

## 快速开始

```bash
bun install
bun run web
```

运行前在本机配置目录准备 Provider/Model；密钥通过配置管理，不要写入仓库、日志或评测数据。

## 一次任务的闭环

```text
Challenge → Graph Snapshot → ReasonProposal
          → Host 校验与原子 Apply → Intent 调度
          → Claim/Lease → Solver 执行 → Host 原子提交结果
          └──────────────────────────────→ 下一轮推理
```

## 主要能力

- 持久化 SQLite Graph：版本化 schema、原子迁移、重开恢复和追加式 GraphEvent 审计。
- Host-only 状态权威：引用、Challenge 完成状态、Lease 和版本在写入前由确定性代码校验。
- ReasonProposal Apply：幂等、语义指纹去重、`no_op` 审计和只针对 open/blocked Intent 的保守 Supersede。
- 多 Agent 编排：按能力、依赖和容量生成稳定调度计划，支持 Lease 感知的长会话复用与安全回退。
- 可复现评测：脱敏的会话指标计算、重复调用率、路线重叠、首个正确结果时间和 Token 覆盖率。
- 明确安全边界：自动写入、Lease 和 Scheduler 默认关闭，只面向授权目标和离线样本。

## 代码结构

```
packages/core/   Graph、Challenge、Config、Runtime 和 Solver 集成
packages/ui-web/ Bun.serve API 与 Web UI
packages/ui-tui/ 终端 Solver UI
apps/cli/        命令行入口
scripts/         构建与静态检查
```

架构细节见 [ARCHITECTURE.md](ARCHITECTURE.md)，GraphStore 约束见 [docs/shadow-graphstore.md](docs/shadow-graphstore.md)，离线指标格式见 [docs/baseline-replay.md](docs/baseline-replay.md)。

## 开发门禁

```bash
bun test
bun run typecheck
bun run check:no-directory-imports
git diff --check
```

仓库不包含生产数据、平台凭据、真实 Flag 或模型密钥。任何外部目标操作都必须有明确授权并在隔离环境中进行。
