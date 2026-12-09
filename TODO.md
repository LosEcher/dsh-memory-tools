# TODO

## 2026-12-09 未完成与待办

### 优先级（P0 → P1 → Blocked）

- [x] **[P0] 临时库回执验证**：adapter `client_event_id` 首写返回 receipt，同键重放同 receipt/`replayed:true`，`base_revision` 冲突和冲突重放均返回 `revision_conflict`；验证使用临时库，不碰生产库。
- [ ] **[P0] 生产回执复验**：在明确窗口用 adapter 写一条带 `client_event_id` 的记录，重启后确认 receipt、同键重放、`base_revision` 冲突和 `ledger_busy` 重试；不要用生产库做试探写入。
- [x] **[P0] 最小 CI**：已加 `.github/workflows/test.yml`，运行 `npm test`、`npm run parity`、`npm run smoke`（smoke 使用 `LOS_MEMORY_TEST_REPO` 指向 CI checkout 的 los-memory）。
- [x] **[P0] CI 首跑**：GitHub Actions run 48333487639 通过（`npm test` / parity / smoke）。
- [ ] **[P1] 部署矩阵**：记录 adapter 与 los-memory CLI 的版本依赖；旧 CLI 不支持 `--event-id` / `--base-revision` 时必须返回判不了，不能让 v1.1 调用静默失败。
- [x] **[P1] v1.1 契约**：`client_event_id` / `base_revision` / `receipt` / `replayed` 已合入 main，并保留 v1 调用兼容。
- [x] **[P1] `ledger_busy`**：读写 5000ms、批量 30000ms busy budget；收到 `ledger_busy` 提示用同一个 `client_event_id` 重试。


## B6/B7 边界（Blocked）

### Codex 评审结论（2026-12-09）

- adapter 保持薄：负责把客户端请求映射到 runtime，传 request id / client identity / epoch / fallback；不负责跨系统切换编排。
- 仅 v1.1（receipt/幂等/base_revision）不足以覆盖 B7；B7 还缺 cutover epoch、唯一入口拒绝和审计语义。
- B6 读 allowlist 与 B7 写 allowlist 不在这里实现，也不能复用 P5 `dw-allowlist.json`。


B6/B7 的完整阻塞项和回滚前提在 `los-memory/TODO.md` 的 2026-12-09 节；本仓库只负责 write-side adapter：

- [ ] B6 读路径切换不属于本插件；在 B6 门槛达成前不要因为 adapter 已合并就切换读路由。
- [ ] B7 写入口切换需要 los-memory 的写白名单、cutover epoch 和回滚演练；adapter 的 schema 合并不等于 B7 完成。
- [ ] 不要把 `~/.dsh/memory-inject/dw-allowlist.json` 当作 B7 白名单；它是 P5/dual-write 的历史直写例外。
- [ ] B7 回滚前提：冻结新库写 → 导出切换后事件 → ID/revision/正文摘要/作用域映射验证 → 回灌旧库 → 恢复旧写；保留旧库只读窗口和擦除重放检查。
