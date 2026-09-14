# CairnPilot 架构

CairnPilot 是一个以 Bun 为运行时的 monorepo。它把模型探索、执行生命周期和验证证据放在 Host 控制的持久化 Graph 中，让多个 Solver 能够并行探索并在会话重启后恢复上下文。

## 组件拓扑

```
apps/cli
  ├── @cairnpilot/ui-web ──┐
  └── @cairnpilot/ui-tui ──┼── @cairnpilot/core
                           │
                           ├── ConfigManager / Provider registry
                           ├── GraphStore + GraphService
                           ├── Reasoner / Scheduler
                           └── RuntimeManager / Solver bridge
```

Core 不依赖 UI；UI 通过类型化 API 调用 Core 的服务，不直接打开 SQLite 或修改 Graph 表。

## 数据流

```
Challenge API
      ↓
Host 读取当前 Graph Snapshot
      ↓
Reasoner 生成结构化 ReasonProposal
      ↓
Host 校验引用、版本、状态和能力约束
      ↓
原子创建/去重/Supersede 正式 Intent，并写入 GraphEvent
      ↓
Scheduler 生成确定性计划 → Claim/Lease → Runtime → Solver
      ↓
Solver 提交 Candidate、Evidence 和结果
      └── Host 再次校验并更新 Fact、Intent 和审计事件
```

模型可以提出路线和候选结果，但不能绕过 Host 直接修改正式状态。Challenge 完成状态是外部任务的最终权威。

## Core 分层

### Config

`ConfigManager` 负责 Provider、Model、Prompt、Skill、Tool、MCP 和 Graph 开关的文件化配置。默认目录为 `~/.cairnpilot/config/`；API 密钥只存在本机配置，不进入 Graph 或评测 Fixture。

### Graph

`GraphStore` 提供窄 SQLite 持久化能力，启用 WAL、外键和版本化 schema；迁移在事务内完成，并拒绝未知版本。`GraphService` 是业务写入口，负责：

- Challenge、Fact、Hint、Intent、Candidate、Claim、Lease 和 Artifact 的状态校验；
- ReasonProposal 的 Host-only 原子 Apply、语义指纹去重和保守 Supersede；
- 结果提交、Lease 心跳、会话 generation/epoch 检查和 GraphEvent 审计；
- 幂等键冲突检测，以及失败时整批回滚。

Fact 核心字段不可变，Evidence 追加保存；历史 Intent、Claim 和事件不因 Supersede 或重开而删除。所有引用都带 Challenge 作用域，防止跨题污染。

### Reasoner 与 Scheduler

Reasoner 只生成结构化建议，不调用 Store 写入。Host 先重读最新 Graph，再校验 Challenge 是否完成、Fact/Hint/Intent 引用是否仍有效、replacement 是否允许，最后在一个 SQLite 事务内应用或记录 `rejected_stale` / `no_op`。

Scheduler 的计划层是纯函数：根据可执行 Intent、活动 Claim、Solver Profile 和预算快照产生稳定排序；副作用层才通过 Host 创建 Claim、绑定 Lease 和协调 Runtime。所有自动路径受显式开关控制且默认关闭。

### Runtime 与 Solver

`RuntimeManager` 管理本地或容器化 Solver、JSONL 会话和 Host Bridge。Lease token 只在受信绑定中使用，数据库和事件中保存摘要；旧 generation、旧 token、过期 Lease 或延迟工具结果会在写图前拒绝。兼容的空闲会话可以在完成检查点后复用，否则确定性回退到新 Runtime。

## UI 与命令行

`apps/cli` 提供 `web`、`solver` 和 `subagent` 入口。Web UI 使用 Bun.serve 和 React，配置、运行状态及审计信息通过 Core API 读取；UI 不承担业务状态迁移。

## 运行时数据

```
~/.cairnpilot/
  config/      本机配置与内置资源
  state/       graph.db 及 SQLite 辅助文件
  challenges/  受 Host 管理的运行时 Artifact
  runtime/     Solver 二进制和容器资源
```

这些目录不应提交到仓库。生产启用、外部平台接入和模型密钥配置属于部署侧决策，不是构建或测试步骤。
