# 持久化 GraphStore

GraphStore 是 CairnPilot 的 SQLite 持久化边界。它只提供窄数据能力；状态迁移、引用校验和业务规则由 GraphService 完成。数据库启用 WAL 与外键，schema 版本通过 `PRAGMA user_version` 管理，未知版本会被拒绝而不会被覆盖或降级。

## 数据模型

- `challenges`：每个任务的隔离边界。
- `facts`：已确认的断言，核心字段不可变，状态只能从 `active` 变为 `invalidated`。
- `fact_evidence`：只追加的证据引用；失效 Fact 必须指向同一 Challenge 内的 active replacement。
- `hints`：独立于 Fact 的提示，只能作为来源提示，不能伪装成事实依赖。
- `intents`：可执行或已结束的搜索分支，使用确定性语义指纹去重。
- `claims` / `leases`：Intent 与 Solver 的所有权和租约，部分唯一约束保证一个 Intent 和一个 Solver 不会出现重复主绑定。
- `candidates` / `artifacts`：待确认结果和受 Host 管理的文件证据。
- `graph_events`：追加式审计日志；历史事件和序号在重开后保持可读。

所有实体引用都携带 Challenge 作用域。Store 的外键和触发器负责阻止跨题引用、非法 Fact 状态和可变审计记录。

## 初始化与迁移

新库直接创建当前 schema；旧版本按顺序在单个 SQLite 事务内迁移。每次迁移都可重复执行，失败会回滚整批 DDL/DML。初始化和重开只读取数据库状态，不依赖系统时间或外部平台。

## Host-only Apply

Reasoner 生成的 `ReasonProposal` 不属于正式图。`GraphService.applyReasonProposal` 在一个事务内：

1. 重新读取当前 Challenge 图和 Proposal 关联的 Fact、Hint、Intent；
2. 校验 Challenge 未完成、引用仍 active、版本与 replacement 合法，并拒绝跨题或缺失引用；
3. 根据规范化目标、范围、能力和依赖计算 Intent 语义指纹；
4. 创建新的 open Intent，或在全部重复且无合法 Supersede 时返回 `no_op`；
5. 只对 open/blocked 目标执行 Supersede，不删除历史或影响 Fact、Hint、Candidate、Claim、Lease、Solver；
6. 同时写入 Application Result、GraphEvent、Proposal 状态和幂等记录。

任何过期、非法或重复的建议都保留审计结果。`rejected_stale` 只表示本次建议不可应用，不会回滚或改写已有正式图。相同幂等键和相同载荷重复调用返回原结果；相同键不同载荷报告冲突。

## 运行开关

Graph 自动路径默认关闭。只有 `shadowEnabled`、`writeEnabled`、`reasonerEnabled`、`reasonApplyEnabled`（以及调度路径所需的 Lease/Scheduler 开关）同时满足时，自动 Worker 才能产生对应副作用。关闭任一开关都不能打开生产写路径。

## 读取接口与上下文

Store 支持按 Challenge 读取当前 Graph、按序号读取事件增量、读取快照指纹和数据库 pragma。GraphService 负责固定上限的 focused context、delta 分页和状态汇总；客户端只能收紧上限，不能绕过 Host 读取未授权数据。

## 验证

持久化行为应覆盖新库初始化、每个受支持版本的 v5→v6 迁移、重开恢复、事务回滚、幂等重放和跨 Challenge 引用拒绝。提交前运行：

```bash
bun test
bun run typecheck
bun run check:no-directory-imports
git diff --check
```
