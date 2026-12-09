# dsh-memory-tools

DeepSeek Harness 宿主薄插件：提供 **agent 侧 `memory` 工具**（五轨读写），把
[`dsh-memory-evolve`](https://github.com/LosEcher/dsh-memory-evolve) 的 `memory` **工具位**替下来。

- **工具面**（名字 / 参数键 / 枚举 / 输出白名单）以 evolve 的 `memory` 工具为 v1 基线，v1.1 只做 additive（见下节）；
  agent 的训练提示与行为契约不漂。`npm run parity` 默认对**冻结夹具**逐键比对（evolve 已于 2026-11-29 卸载）；`--from-source` 才是开发期从 evolve 源码重推，并只允许 v1.1 的可选键。
- **后端只有一个写入口**：los-memory 的可写账本 CLI（`python3 -m memory_tool mem …`）。
  本插件**不连 sqlite**：账本只有一个写实现（`memory_tool.ledger.store`），宿主再开一个写者就是
  "两套写入逻辑、同一个文件"——静默漂移的经典形态。

## 结构

```
package.json                 # dsh.bundle.patch → ./cordis.patch.yml
cordis.patch.yml             # insert 行（id=dsh-memory-tools，默认 disabled: true —— 见「接线」）
lib/index.js                 # 插件入口：一个 ctx.effect 包住的工具注册 + 装配期 fail-closed 配置
lib/config.js                # 六个配置键 + 未知键点名 + ~ 展开 + toolName 标识符校验
lib/mem-cli.js               # 唯一的后端边界：三态（ok / refused / unjudgeable）分类 + 子进程调用
lib/memory-tool.js           # 工具定义（schema 逐键对齐 evolve）+ 七个 action 的实现
lib/memory-bundle-tool.js    # 第二个工具 memory_bundle：mem bundle 的有界上下文包（只读，不参与 parity）
lib/store-util.js            # projectHash(sha1(cwd)[:12]) / todayStamp / gitBranch
scripts/smoke.mjs            # 全链路冒烟：add → list → expand → slot → batch → archive（临时库，断言版）
scripts/demo.mjs             # 同一链路的可读演示（判不了 → add → list → expand → 参数校验）
scripts/parity-check.mjs     # 默认对冻结夹具 diff；--from-source 从 evolve 源码重推；--write 刷新夹具；--self-test 控制
tests/                       # node --test：82 条，含负向控制
tests/fixtures/memory-schema.json  # 切换时点冻结的契约（hermetic 回归，不需要 evolve 检出）
```

只 `inject: ['tools']`。无 client 半包、无 web 路由、无 system-prompt 注入、无设置面板——
注入面留在 P4b，本插件只负责**写侧**。

## 配置

```yaml
- insert:
    - id: dsh-memory-tools
      name: 'dsh-memory-tools'
      disabled: true               # ← loader 层：装上但不加载（见「接线」的原子批）
      config:
        enabled: true              # 运行时开关（注册期 + 执行期都生效）
        losMemoryRepo: ~/syncfolder/project/los-memory   # CLI 执行目录（-m memory_tool 要能解析）
        memCommand: python3 -m memory_tool mem           # 命令前缀（空白切分，支持 '…'/"…" 引号）
        toolName: memory           # 注册名：与 evolve 同名（切换才能是原子的）
        defaultBranch: null        # null = 用会话 cwd 的 git 分支；给了就固定该分支
        timeoutMs: 5000            # 单次调用上限（100..120000）
```

两个开关是**不同层次**，别混：`disabled` 在 loader 层（插件根本不加载——推荐用它做"装好但不开"），
`enabled` 在插件内（加载了，但注册期与执行期都不提供工具）。

**未知键 fail-closed 并点名**（`memCommmand` 这类拼错会直接抛错，不静默）——
静默忽略的配置键会让契约悄悄变弱而没人发现。

`memCommand` 不是 shell：没有 glob、`&&`、变量展开；需要这些就包一层 wrapper 脚本再指向它。
引号是支持的，因为解释器路径本身可能带空格（本机 `process.execPath` 就在
`~/Library/Application Support/fnm/…`）。

## 两个工具

| 工具 | 形态 | 后端 |
| --- | --- | --- |
| `memory` | 七个 action、五个轨；schema 逐键对齐已卸载的 evolve | `mem add/replace/archive/list/expand/…` |
| `memory_bundle` | 只读：一次取一份**有界**工作上下文包（默认 2,000 / 硬上限 6,000 tokens） | `mem bundle --format json` |

`memory_bundle` 为什么是**第二个工具**而不是第八个 action：`memory` 的 action 枚举是 evolve 契约，`npm run parity`
逐键校验；而 bundle 返回的是"一包条目"，不是单条记录。包的每条带 `unit_id` / `revision` / `digest`，可用
`memory` 的 `expand` 按 id 读全文；`omitted` 是**没装进这次预算**的条数，不是不存在；`generation_key` 是失效键，
用于判断同一份包是否仍是同一批来源。项目与分支由会话 cwd 推导，与 `memory` 同一作用域；**cwd 缺失直接拒绝且不发任何后端调用**
（否则会用插件自己的 checkout 打包成错误的项目）。

## 五个轨 / 七个 action

| target | 账本里的位置 | 说明 |
| --- | --- | --- |
| `memory` | `--track memory` | 全局环境/项目事实（**只有 `key` 需要 cwd**） |
| `user` | `--track user` | 用户事实 |
| `project` | `--track project --project sha1(cwd)[:12]` | 当前工作目录的项目日志 |
| `key` | `--track key --project sha1(cwd)[:12] [--branch …]` | 自动注入的关键记忆；支持 `branches`（逗号多值）与 `summary` |
| `daily` | `--track daily --day YYYY-MM-DD`（主机本地时区） | 今日日志 |

| action | 落点 | 备注 |
| --- | --- | --- |
| `add` | `mem add`（正文走 stdin） | `slot` ⇒ 同槽旧条自动 deprecated（CLI 负责，工具只透传） |
| `add` + `entries[]` | 同上，逐项 | **仅 `daily`/`project`**；其他 target 传 `entries` ⇒ 明确报错 |
| `replace` | `mem replace --id` | 按 `id`；只给 `match` 时先解析成唯一 id（多命中则拒绝并列候选） |
| `supersede` | `mem supersede --id` | 仅 `memory`/`user` |
| `archive` | `mem archive --id --reason` | 仅 `memory`/`user`/`key` |
| `remove` | `mem archive --id --reason "memory tool: remove"` | **不是物理删除**（见差异 2） |
| `list` | `mem list` (+ `mem search` 做 filter) | 默认只列 `active`；`archived=true` 查归档；`since/until/recent/limit/branch` |
| `expand` | `mem expand --id` | 仅 `memory`/`user`/`key`；全文返回 |

`projectHash` 是可复核的契约：`sha1('/Users/echerlos/syncfolder/project/dsfolder')[:12] === '2d4994d462af'`。
工具输出里的 `project` 一律是 hash（不换成 slug），因为 hash 才是账本里的身份。

## 失败语义：三态，不折平

| CLI 退出码 | 含义 | 工具返回 |
| --- | --- | --- |
| `0` + JSON `ok:true` | 判完 | `ok:true` + 结果 |
| `1` + JSON `ok:false` | 真否定（`unit_not_found` 等） | `ok:false` + 可读原因，**不带**「判不了」字样 |
| `2`（及 3/4/5、超时、spawn 失败、输出不可解析） | 判不了 | `ok:false` + `判不了（memory backend unavailable）：<detail>` |

关键一条：**exit 1 但没有 JSON ⇒ 判不了，不是"业务否定"**。`python3 -m memory_tool` 在错误目录下
退出码就是 1（`No module named memory_tool`），把它当业务否定就等于把"后端没跑起来"报成"条目不存在"。

另外两类判不了会附带原因提示（这是最容易误读的两种）：
- `service_ledger_missing` ⇒ 「账本文件尚不存在：若这是首次使用属正常——写入一条即创建」
  （全新部署第一次 `list` 就会走到这里；**不谎报 0 条**）
- `los_memory_repo_missing` ⇒ 点名目录 + 检查 `losMemoryRepo`

## v1.1 可选字段（additive）

v1 的必填字段与现有返回结构保持不变；v1.1 只加可选字段，旧调用方不传、不读也能继续工作。

| 方向 | 字段 | 语义 |
| --- | --- | --- |
| 输入 | `client_event_id?: string` | 单条写入的幂等键。同键同载荷重试返回同一 receipt；同键异载荷拒绝，`receipt.conflict.code = idempotency_conflict`。重试必须复用原值，不要每次生成新 UUID。`entries` 批量写不能共用一条键（会明确拒绝）。 |
| 输入 | `base_revision?: string` | `replace` / `supersede` 的可选乐观锁：传调用方读到的 revision 数字或 revision_id；不匹配返回 `revision_conflict`，不覆盖当前版本。 |
| 输出 | `receipt?: {receipt_id, server_seq, stages, replayed, conflict?}` | 写入 receipt 的稳定投影。`stages` 是 `canonical_committed / lexical_ready / semantic_ready / graph_ready` 四个独立位；`semantic_ready=false` 表示当前账本没有语义索引。拒绝时 `receipt.conflict.code` 给出 `revision_conflict` / `idempotency_conflict` 等原因。 |
| 输出 | `replayed?: boolean` | 只有同键同载荷重放时为 `true`；首次写入不出现该字段。 |

兼容性：旧版 los-memory CLI 不返回 receipt 时，本插件不伪造 receipt（字段缺省）；旧调用方忽略新增键即可。

超时分档（v1.1）：读/查 5 s；单条交互写入 8 s；`entries` 批量写 60 s。
账本锁预算由 `MEMORY_SERVICE_BUSY_MS` 控制：读写默认 5000 ms，批量调用 30000 ms；
超过预算时 CLI 返回 `error.code=ledger_busy`（exit 2），插件显示判不了并提示用同一个
`client_event_id` 重试。`timeoutMs` 配置存在时仍是显式覆盖。拿到 `mem_timeout` 也不要把
“已落盘”当成失败定论，同样用原事件键重试，由 receipt 判定。

## 与 evolve 的差异（全部有意）

1. **`target=key` 的 `add` 直接写**。evolve 走"建议队列 + 决策策略 + 用户确认"；P4a 没有确认 UI，
   部署的 `decisionPolicyMode` 已是 `enforce`（直写），所以本插件直接落账本。
   `summary` 仍按 evolve 的格式拼成 `[summary:…]` 前缀写进正文（账本没有 summary 列），
   `expand` 时剥掉只回正文。
2. **`remove` = 从主轨归档，不物理删除**。账本是 append-only，没有硬删；可观测效果（不再注入 /
   列表里消失）一致，但 `list + archived=true` 能查回。消息里写的是「已从主轨移除（归档保留…）」，不是「已删除」。
3. **`match` 寻址先解析成 id**。账本条目是按 id 寻址的，所以 `replace/remove/archive` 的 `match`
   先做唯一命中解析（先比 160 字摘要，再落 `mem search` 全文检索——摘要截断之外的命中也能找到）。
   命中多条 ⇒ 拒绝并把候选 id 列进 `matches`（与 evolve 的"必须唯一命中"同一规则）。
4. **`filter` 走全文检索**（`mem search`），不是"在内存里扫全文"。检索上限 50 条，达到上限会如实提示。
5. **`list` 取回上限 500 条**（`DEFAULT_LIST_FETCH_LIMIT`）。达到上限会提示"结果可能不完整"；
   不再像 evolve 那样读整份文件。
6. **只有中文**。evolve 有 zh/en 双语字典；本部署是 zh，所以消息与 `【反馈】` 行固定中文
   （`【反馈】情绪:正面 | 分类:… | 原话:"…" | 表现:…`，`manual` ⇒ `【反馈·手动】`，与 evolve 的 zh 串逐字一致）。
7. **不带 evolve 的 subagent 审批门**（子代理写 `memory`/`user` 需批准）。P4a 没有 approval 服务，
   带上会让子代理写全局轨必然失败；这条差异在 P5 之后按需补回。
8. **`list` 行的 id 是账本完整 id**（`unit_xxxxxxxxxxxx`），不是 evolve 的 8 位 hex：
   `expand`/`replace` 要原样拿回来，截短会断掉往返。

## 接线（P5 原子批）

**不要**在 evolve 还装着的时候打开本插件：两者都注册工具名 `memory`，重名会让工具注册表崩。
`memory` 的替换必须是**一次原子批**，中间不能有一轮"两个都没有"或"两个都在"：

1. `dsh plugin --profile <p> add <本仓路径>` —— 装上，但 `cordis.patch.yml` 里是 `disabled: true`：
   宿主里**没有** `memory` 工具（evolve 的还在）。这一步可以随时回退，不影响在跑的任何东西。
2. **同一批**里改 profile：
   - 卸载（或整行移除）`dsh-memory-evolve` —— 它的 `memory` 工具随插件消失。
     evolve **没有**"只关掉 memory 工具"的开关（`toolName` 只能改名，不解决重名），所以卸载是唯一手段；
   - 把本插件行的 `disabled` 改成 `false`。
     ⚠️ profile 里按 id 覆盖是**整体替换**（不是深合并），覆盖时要抄全 `name` / `config` 等原键。
3. 一次宿主 reload（`dsh-web-restart-detached.sh`，或空闲闸门重启）。
4. **验证**（这里只写**真实存在**的判据，不写不存在的 `dsh tools` 命令）：

   *结构判据*（shell 可跑）：
   ```bash
   P=~/.dsh/profiles/web       # 换成目标 profile
   grep -c '"dsh-memory-evolve"' "$P/package.json"   # 期望 0（evolve 已卸载）
   grep -c '"dsh-memory-tools"'  "$P/package.json"   # 期望 ≥1（本插件已装）
   # 启用必须落在 profile patch 的 id 覆盖里（bundle patch 给的默认是 disabled: true）
   grep -n 'id: dsh-memory-tools' -A4 "$P/cordis.patch.yml" | grep -c 'disabled: false'  # 期望 1
   ```

   *行为判据*（在会话里调一次工具，两条都是机械可判的）：
   - 后端来源：`memory add` 成功后的消息里 id 形如 `id=unit_<12hex>`。
     evolve 的 id 是 **8 位 hex**（`[id: a1b2c3d4]`），账本是 `unit_…` ⇒ 前缀本身就能判来源。
   - 空账本语义：新账本第一次 `memory list` 返回 `判不了（memory backend unavailable）`，
     evolve 在同类情形只会回「N 条匹配」之类，**不会出现这句话**。

   两条都成立 ⇒ 工具位已经是本插件。若两条都不成立，说明 reload 没生效（或 evolve 又被装回来了）。

回滚：同一批反向（先 `disabled: true` 本插件，再装回 evolve），一次 reload。
`config.enabled: false` 是**注册期 + 执行期**守卫（不只是注册期）：即使 schema 已在会话里缓存，
关掉之后也不会再写——两侧都有闸。

## 可复跑命令

```bash
cd ~/syncfolder/project/dsplugins/dsh-memory-tools

# 1) 全量测试（91 条，用临时库，绝不碰默认账本；B3 检出不在场时 5 条 v1.1 用例显式 skip）
npm test

# 2) 契约 parity：默认对冻结夹具逐键比对（evolve 已卸载；0 一致 / 1 有差异 / 2 判不了）
npm run parity
node scripts/parity-check.mjs --self-test      # 六条控制：正控 + 三个负控 + 两个判不了

# 3) 全链路演示（临时账本：判不了 → add → list → expand → 参数校验）
npm run demo
#    等价手动版（临时库，绝不碰默认账本）：
#    TMP=$(mktemp -d); export MEMORY_SERVICE_DB="$TMP/s.db"
#    printf '网关端口是 8080\n' | (cd ~/syncfolder/project/los-memory && \
#      python3 -m memory_tool mem add --track memory --content-file - --format json)
#    (cd ~/syncfolder/project/los-memory && \
#      python3 -m memory_tool mem list --track memory --format json)
#    (cd ~/syncfolder/project/los-memory && \
#      python3 -m memory_tool mem expand --id <上一步的 unit_…> --format json)
```

`npm run smoke` 是同一链路的断言版（含 slot 去重、批量写、remove→归档、exit 2 负控）。

## 判不了（已知边界，写在这里而不是藏起来）

- **`memCommand` 不支持 shell 语法**（glob / `&&` / 变量展开）。需要就写 wrapper 脚本。
- **`remove` 无法物理删除**：账本 append-only，这是账本的设计，不是本插件的取舍。
- **`filter` 检索上限 50 条、`list` 取回上限 500 条**，超限会提示"结果可能不完整"而不是静默截断。
- **跨轨 `id`**：`expand`/`replace` 都校验 `unit.track === target`，跨轨传 id 会明确报错
  （而不是返回另一条轨的内容）。
- **subagent 全局写审批**未接（差异 7），P4a 范围外。
- 本插件**不写** `~/.dsh/memories`、**不改** profile、**不重启**宿主：接线（第 2、3 步）由人执行。

## 许可

MIT（见 `LICENSE`）。
