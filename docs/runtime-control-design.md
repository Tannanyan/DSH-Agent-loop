# Agent 运行控制设计

> 状态：v0.1 纯逻辑内核已实现，DSH/持久化接入中
> 范围：任务状态机、执行尝试、任务租约、成员监控、超时与重试
> 原则：先定义正确性约束，再选择 DSH API 和代码结构

## 1. 问题定义

DSH-Agent-loop 需要保证一项被委派的工作：

1. 在同一时刻只由一个成员执行；
2. 在有限时间和有限 Token 预算内结束；
3. 无论成功、失败、中断还是进程重启，都留下可恢复的持久化状态；
4. 结束后成员回到待机状态；
5. 队长一定能收到结果或异常事件，不依赖成员是否完整执行提示词中的“仪式”。

`running` 只能证明子 Agent 当前存活，不能证明任务正在取得有效进展。因此，DSH 的实时活动是观测信号，任务文件才是业务真相。

## 2. 分离四类状态

现有 `TeamTask.status` 同时承担业务结果和运行阶段，容易让重试、租约和恢复互相冲突。v2 逻辑模型将它拆成四层。

### 2.1 任务结果（持久化）

```ts
type TaskOutcome = 'open' | 'completed' | 'failed' | 'cancelled'
```

- `open`：任务尚未得到最终结果，可以等待依赖、等待重试或正在执行。
- `completed`：任务成功完成，必须带结构化结果。
- `failed`：已耗尽尝试次数，或遇到不可重试错误。
- `cancelled`：由队长或用户主动终止。

### 2.2 任务阶段（派生，不单独持久化）

```ts
type TaskPhase =
  | 'blocked'
  | 'ready'
  | 'leased'
  | 'running'
  | 'stopping'
  | 'retry_wait'
  | 'needs_attention'
  | 'terminal'
```

阶段由任务结果、依赖、当前租约和 `nextAttemptAt` 计算：

| 条件 | 阶段 |
|---|---|
| 结果不是 `open` | `terminal` |
| 存在等待停止确认的 attempt | `stopping` |
| 存在运行中的 attempt | `running` |
| 存在尚未开始的有效租约 | `leased` |
| 存在需要队长处理的异常 | `needs_attention` |
| `nextAttemptAt > now` | `retry_wait` |
| 有未完成依赖 | `blocked` |
| 其他 | `ready` |

### 2.3 单次执行尝试（持久化历史）

```ts
type AttemptStatus =
  | 'leased'
  | 'running'
  | 'stopping'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'interrupted'
  | 'abandoned'
```

每次重新执行都创建新的 attempt，旧记录不覆盖：

```ts
interface TaskAttempt {
  id: string
  number: number
  assignee: string
  status: AttemptStatus
  leaseId: string
  leasedAt: number
  startDeadlineAt: number
  startedAt?: number
  runDeadlineAt?: number
  lastProgressAt?: number
  stopRequestedAt?: number
  pendingTerminalStatus?: 'timed_out' | 'interrupted'
  endedAt?: number
  failureKind?: string
  failureMessage?: string
}
```

### 2.4 成员状态

成员的持久身份状态只保留 `active | removed`；运行状态从租约和 DSH 活动信号派生：

```ts
type MemberActivity = 'idle' | 'working' | 'stopping' | 'unavailable' | 'removed'
```

- 没有有效租约：`idle`；
- 持有 `leased/running` attempt：`working`；
- 已发出中断、尚未确认停止：`stopping`；
- 会话损坏或不能恢复：`unavailable`；
- 已移出团队：`removed`。

## 3. 必须永远成立的不变量

1. 一个任务最多有一个非终态 attempt。
2. 一个成员最多持有一个非终态 attempt。
3. 依赖未全部 `completed` 的任务不能获得租约。
4. 只有携带当前 `leaseId` 的调用才能启动、完成或失败该 attempt。
5. 过期租约不能修改任务；迟到消息必须安全拒绝。
6. 任务进入 `completed` 时，结果、产物清单、attempt 结束和租约释放必须在同一把团队锁内提交。
7. 任务进入任何终态后都不能再创建 attempt。
8. 最大尝试次数为 3 次总尝试；第三次结束后不得自动创建第四次。
9. attempt 结束后，成员必须可以被派发新任务；成员空闲不能依赖模型再调用一次工具。
10. 每次成功、失败、超时、重试和最终耗尽都产生一个持久化队长事件。
11. 租约只保护任务状态，不等于回滚副作用；有副作用的任务只有在满足隔离或幂等条件时才能自动重试。

## 4. 租约协议

### 4.1 派发

调度器在团队锁内完成：

1. 校验任务为 `ready`；
2. 校验成员为 `idle`；
3. 校验尝试次数小于 3；
4. 创建 attempt 和不可猜测的 `leaseId`；
5. 设置 `startDeadlineAt`；
6. 持久化后再向成员发送只包含“租约邀请”和 `taskId + attemptId + leaseId` 的消息；此时不发送会产生副作用的任务正文。

消息投递成功只代表进入 Agent FIFO，不代表任务已经开始。

### 4.2 开始确认

成员调用开始工具时必须回传 `taskId + attemptId + leaseId`。插件校验租约仍有效后，才在工具返回值中交付任务正文。这是两阶段派发：未确认开始的 attempt 从未取得任务指令，因此 30 秒确认超时可以安全释放并重派。随后插件：

1. 将 attempt 从 `leased` 改为 `running`；
2. 写入 `startedAt`；
3. 写入绝对执行截止时间 `runDeadlineAt`；
4. 记录 `task.started` 队长事件。

### 4.3 完成

成员完成时提交结构化结果：

```ts
interface TaskResult {
  summary: string
  artifacts: string[]
  checks: string[]
  unresolved: string[]
}
```

插件原子地完成：

1. attempt 变为 `succeeded`；
2. 任务结果变为 `completed`；
3. 保存 `TaskResult`；
4. 清除有效租约；
5. 成员派生活动回到 `idle`；
6. 产生 `task.completed` 队长事件；
7. 重新计算下游任务，产生 `task.ready` 事件。

成员完成汇报后应自然结束当前回合。超过收尾宽限时间仍在运行时，监控器中断该回合，但不能撤销已经提交的成功结果。

## 5. 监控器规则

监控器是 host 侧监督器，不依赖队长模型持续轮询。

### 5.1 信号优先级

1. DSH 原生子 Agent / Agent inbox 生命周期事件；
2. DSH 会话与用量事件；
3. `ctx.subagents.listChildren()` 的 `running/inactive` 快照；
4. 持久化时间戳与租约截止时间。

`running/inactive` 只能作为存活信号。没有细粒度进展事件时，不因短期无工具调用判断死循环，只执行绝对运行时限和 Runtime 自身 Token 上限。

### 5.2 建议默认值

| 配置 | 建议值 | 含义 |
|---|---:|---|
| `monitorIntervalMs` | 2,000 | 监督器扫描间隔 |
| `startAckTimeoutMs` | 30,000 | 消息投递后等待成员确认开始 |
| `maxAttemptRuntimeMs` | 600,000 | 单次任务最长运行 10 分钟 |
| `completionGraceMs` | 5,000 | 完成后允许成员发送汇报并结束回合 |
| `maxAttempts` | 3 | 包含首次执行在内的总尝试次数 |
| `retryDelaysMs` | 2,000 / 8,000 | 3 次总尝试之间只有 2 次等待，累计 10 秒 |
| `stallTimeoutMs` | 120,000 | 仅在有可靠进展事件时启用 |

Token 预算必须是独立配置。若目标 DSH Runtime 能提供累计用量，则实时比较 `attemptTokensUsed`；若只能提供 `max-tokens` 终止原因，则将预算下推给 Agent Runtime，并在终止后记录 `failureKind=max_tokens`。不能用文本长度估算 Token。

### 5.3 判定规则

| 观测 | 动作 |
|---|---|
| `leased` 超过 `startDeadlineAt` | attempt=`abandoned`，释放租约并进入重试 |
| `running` 超过 `runDeadlineAt` | 发出 interrupt，attempt=`stopping`，等待停止确认 |
| Runtime 明确报告 Token 上限 | 发出 interrupt，attempt=`stopping`，失败类型 `max_tokens` |
| `stopping` 已确认不再运行 | attempt 进入预定终态，释放租约并判断重试 |
| 子 Agent 已结束但 attempt 非终态 | attempt=`abandoned`，不能静默保留 `running` |
| 任务已完成但成员仍运行超过宽限时间 | interrupt 当前回合，成员回到 `idle` |
| 插件或 DSH 重启 | 扫描所有有效租约，执行恢复与过期判断 |

中断是异步请求。发出 interrupt 后，成员先显示 `stopping`；确认不再运行后才能重新派发，避免同一个会话同时处理新旧任务。

## 6. 重试与重新分配

一次 attempt 失败不等于任务最终失败。

1. 投递失败、临时 Runtime 错误：优先交回原成员；
2. 执行超时、疑似死循环、重复相同错误：确认旧回合停止后，优先改派同团队内角色匹配的空闲成员；
3. 权限错误、依赖定义错误、无有效负责人：不盲目重试，直接通知队长修正；
4. 第三次失败：任务进入最终 `failed`，下游保持阻塞，并发送高优先级 `task.exhausted` 事件；
5. 不自动创建另一支团队。当前团队没有合适成员时，由队长添加成员或修改计划。

重试等待期间，失败成员没有有效租约，状态应为 `idle`，可以接收其他任务。

### 6.1 副作用边界

任务创建时标记执行模式：

```ts
type TaskExecutionMode = 'read_only' | 'workspace_write' | 'external_side_effect'
```

| 模式 | 自动重试规则 |
|---|---|
| `read_only` | 确认旧 attempt 已停止后，可以自动重试或改派 |
| `workspace_write` | 只有使用独立 worktree/分支/补丁隔离时才自动改派；否则进入 `needs_attention` |
| `external_side_effect` | 默认进入 `needs_attention`；只有操作带幂等键且任务显式允许时才重试 |

同一个共享工作区里，旧成员即使已经超时，也可能留下部分代码修改。新成员不能在未知工作区状态上盲目重跑。监控器应在事件中附带该 attempt 已声明的产物路径，交由队长或集成成员判断复用、回滚或隔离。

## 7. 重启恢复

插件启动后对每个活动团队执行 reconcile：

1. 读取所有 open 任务和非终态 attempt；
2. 查询对应子 Agent 的实时/可恢复状态；
3. 已过期的 `leased` attempt 标记 `abandoned`；
4. 已过期的 `running` attempt 请求中断并标记 `timed_out`；
5. 子 Agent 不在运行且任务没有终态结果时，标记 `abandoned`；
6. 未过期且能证明仍在执行的 attempt 保留；
7. 重建监控计时器，并为 ready 任务产生事件。

恢复逻辑必须幂等：连续执行两次得到相同状态，不增加额外 attempt。

## 8. 当前状态的兼容映射

现有状态迁移到逻辑模型：

| 现有状态 | v2 结果/阶段 |
|---|---|
| `pending` | `open` + `blocked/ready` |
| `claimed` | `open` + `leased` |
| `in_progress` | `open` + `running` |
| `completed` | `completed` + `terminal` |
| `failed` | `failed` + `terminal` |
| `cancelled` | `cancelled` + `terminal` |

持久化文件增加 `schemaVersion`。旧的 `claimed/in_progress` 记录如果无法证明仍有活跃成员，不恢复为永久运行，而是生成一条 `abandoned` attempt 后进入重试判断。

## 9. DSH 兼容边界

当前项目锁定的早期 DSH 接口主要暴露 `startContinuable/followup/listChildren/interrupt`。当前官方主线还提供 Agent FIFO 消息生命周期和子 Agent Activation 结束通知。

业务状态机不直接依赖某个版本，先定义内部适配器：

```ts
interface MemberRuntimeObserver {
  activity(memberId: string): Promise<'running' | 'inactive' | 'unavailable'>
  interrupt(memberId: string): void
  usage?(memberId: string, attemptId: string): Promise<number | undefined>
  subscribe?(listener: (event: RuntimeMemberEvent) => void): () => void
}
```

- 早期 DSH：使用定时快照与绝对截止时间；
- 新版 DSH：优先订阅 inbox/activation 生命周期事件；
- Token 信号缺失时明确降级为 Runtime 上限 + 时间上限，不伪造精确 Token 数据。

## 10. 第一阶段验收测试

在接入真实子 Agent 前，先用纯状态测试证明：

1. 两个成员不能同时租用同一个任务；
2. 一个成员不能同时租用两个任务；
3. 迟到的旧 `leaseId` 不能完成新 attempt；
4. 30 秒未确认开始会释放租约；
5. 超过执行时限会中断并创建重试计划；
6. 三次总尝试后任务最终失败，不出现第四次；
7. 成功完成后成员立即可再次派发；
8. 重启时过期租约能恢复，不重复增加尝试；
9. 重复提交完成请求是幂等的；
10. 上游成功后下游从 `blocked` 派生为 `ready`；
11. 上游最终失败后下游不会错误派发；
12. 每个终态和异常路径都有队长事件。
13. 有副作用且不满足隔离/幂等条件的任务不会自动重试。

只有这些测试通过，才接入工具、UI 和真实多 Agent e2e。

当前对应实现：

- `src/runtime-state.ts`：状态、租约、完成/失败/中断、重试与不变量；
- `src/runtime-schema.ts`：v2 JSON 边界和保守的旧状态迁移；
- `src/runtime-monitor.ts`：监控信号到状态转换、interrupt 副作用和队长事件的纯协调；
- `scripts/verify-runtime-state.mjs`：不依赖 DSH Runtime 的离线验收。

尚未完成的接入边界：把 v2 状态写入现有团队持久化、将监控器挂到插件生命周期、把队长事件写入带消费游标的可靠队列，以及工具/UI/e2e。纯内核通过不等于这些接入已经通过。

## 11. 待确认的产品参数

1. 单次任务默认最长运行时间是否采用 10 分钟；
2. 是否坚持“一个成员同一时刻最多执行一个任务”；
3. Token 预算是团队默认值，还是每个任务创建时必须显式指定；
4. `read_only` 超时后是否默认自动改派其他成员；
5. `workspace_write` 是否引入独立 worktree/分支后再允许自动改派；
6. `external_side_effect` 是否一律要求任务显式提供幂等策略。

## 12. 后续固定推进方法

本项目后续改动统一按以下顺序推进：

1. 用一句话定义要解决的真实问题和完成条件；
2. 写出无论采用什么框架都必须成立的不变量；
3. 枚举崩溃、超时、重复消息、迟到消息和部分副作用等失败路径；
4. 决定哪些事实持久化、哪些状态派生，避免双重真相；
5. 先实现无 I/O 的确定性状态转换并完成边界测试；
6. 再连接文件、DSH Runtime、定时器和 UI 等副作用适配器；
7. 最后用故障注入和真实多 Agent e2e 验证，不能用“成功启动”代替结果正确。
