# TODO

## 2026-12-09 未完成与待办

- [x] v1.1 契约已合入 `main`：`client_event_id` / `base_revision` / `receipt` / `replayed`，并保留 v1 调用兼容。
- [x] `ledger_busy` 已接入：读写 5000ms、批量 30000ms busy budget；收到 `ledger_busy` 提示用同一个 `client_event_id` 重试。
- [ ] **生产回执复验**：在受控临时库或明确窗口，用 adapter 写一条带 `client_event_id` 的记录，确认 receipt、同键重放、`base_revision` 冲突和 `ledger_busy` 重试；不要用生产库做试探写入。
- [ ] **CI**：本仓库当前没有 GitHub Actions；补 `npm test` + `npm run parity` + `npm run smoke` 的最小 workflow，并确认临时库隔离。
- [ ] **部署矩阵**：记录 adapter 与 los-memory CLI 的版本依赖；旧 CLI 不支持 `--event-id` / `--base-revision` 时必须返回判不了，不能让 v1.1 调用静默失败。

## B6/B7 边界

B6/B7 的完整阻塞项和回滚前提在 `los-memory/TODO.md` 的 2026-12-09 节；本仓库只负责 write-side adapter：

- [ ] B6 读路径切换不属于本插件；在 B6 门槛达成前不要因为 adapter 已合并就切换读路由。
- [ ] B7 写入口切换需要 los-memory 的写白名单、cutover epoch 和回滚演练；adapter 的 schema 合并不等于 B7 完成。
- [ ] 不要把 `~/.dsh/memory-inject/dw-allowlist.json` 当作 B7 白名单；它是 P5/dual-write 的历史直写例外。
- [ ] B7 回滚前提：冻结新库写 → 导出切换后事件 → ID/revision/正文摘要/作用域映射验证 → 回灌旧库 → 恢复旧写；保留旧库只读窗口和擦除重放检查。
