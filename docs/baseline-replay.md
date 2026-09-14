# 离线会话指标

`packages/core/src/challenge/baseline-replay.ts` 提供对脱敏 JSON Fixture 的确定性解析和指标计算。它只接受经过校验的摘要数据，不读取平台保存记录，也不需要连接外部服务。

## Fixture 边界

Fixture 可以包含 Solver 时间线、工具调用摘要、Memory/Idea 摘要、结果 Boolean 和可逆性不足的 SHA-256 指纹。解析器拒绝非法时间、重复 Solver、未知引用、负 Token、明文 Flag、凭据、Cookie、请求头和宿主绝对路径。

正确结果只能由 `sha256:<64 个十六进制字符>` 表示。Fixture 中不应出现原始响应、请求体、访问令牌或其他可恢复秘密。

## 指标

计算结果包括 Solver 数量、中断数量、工具调用总数及重复率、Solver 路线 Jaccard 重叠、首个正确结果耗时、唯一正确结果数、确认 Finding 数量、Token 覆盖情况和单位 Token 产出。相同 Fixture 重复计算必须得到完全相同的对象；无样本或缺少 Token 时返回明确的 `null`/`missing`，不猜测数据。

## 使用方式

```ts
import fixture from "./fixtures/baseline-replay/completed.json"
import { assertBaselineReplayFixtureSanitized, computeBaselineReplayMetrics, parseBaselineReplayFixture } from "./baseline-replay"

const parsed = parseBaselineReplayFixture(fixture)
assertBaselineReplayFixtureSanitized(parsed)
const metrics = computeBaselineReplayMetrics(parsed)
```

指标模块用于离线回归和审计报告，不会启动 Web、连接靶场、写入生产数据库或改变平台保存记录。
