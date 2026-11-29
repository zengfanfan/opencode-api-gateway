# SQLite 事务锁 Spike

- 日期：2026-11-28
- 范围：验证 `bun:sqlite` 在副本 4 的目标 Bun 上能否用 `BEGIN IMMEDIATE` 做跨进程互斥、`busy_timeout` 行为，以及进程被 kill 后是否回滚。
- 状态：**通过**。正式实现仍需按方案做 lock DB 损坏 fail-closed、缺失自动创建测试。

## 环境

- 仓库副本：`D:\zeng\code\opencodez\4`
- Bun：`1.4.4`
- 平台：Windows x64
- 模块：`bun:sqlite`（Bun 内置，不新增 npm 依赖）
- 说明：本 spike 中的 `lock`/`meta` 表只是验证事务回滚的临时结构；正式实现只建 `mutex` 表，不存 generation/owner。首启/丢失用独立 `.initialized` 文件区分；`.initializing` 只是首启写入期间的临时标记，写完 `.initialized` 后删除。

## 验证内容

临时脚本启动多个子进程，共享同一个 `api-gateway.json.lock.db`：

1. 进程 A `BEGIN IMMEDIATE` 并在事务内停留 1.5 秒，写入 token `committed` 和 generation `committed-generation`；
2. 进程 B 在 A 持锁时尝试 `BEGIN IMMEDIATE`，设置 `busy_timeout=300`；
3. A 提交后，B 再次尝试；
4. 进程 C `BEGIN IMMEDIATE` 后写入唯一 token `killed` 和 generation `killed-generation`，在事务中被 kill；
5. D 再尝试获取锁；
6. 检查 C 的未提交行是否回滚，以及写事务期间/kill 后/probe 后是否存在 `<db>-journal`。

## 结果

```json
{
  "busy": {
    "out": "busy:database is locked",
    "err": "",
    "code": 0
  },
  "hold": "held\ncommitted",
  "journalDuringCommit": true,
  "after": {
    "out": "acquired",
    "err": "",
    "code": 0
  },
  "journalDuringKill": true,
  "journalAfterKill": true,
  "journalAfterRecovery": true,
  "afterKill": {
    "out": "acquired",
    "err": "",
    "code": 0
  },
  "lock": {
    "token": "committed"
  },
  "meta": null
}
```

结论：

- A 持锁时，B 得到 `database is locked`，不会并发进入写事务；
- A 提交后，B 能正常获取；
- C 被 kill 后，SQLite 释放写锁；D 能正常获取；
- C 写入的 `lock.token='killed'` 和 `meta.generation='killed-generation'` 都未出现在最终库中（`lock` 仍是 `committed`，`meta` 为 null），证明未提交事务被回滚；
- `journal_mode=DELETE` 不生成 WAL/SHM，但写事务期间会生成 `<db>-journal`；kill 后和 probe 后文件仍可能留在磁盘上。实现不能假设 SQLite 会删除它，普通启动必须让 SQLite 完成 hot journal 恢复；损坏锁库由用户停止所有进程后手动删除 side files。

## 未覆盖

- lock DB 缺失自动创建、损坏/旧 WAL fail-closed；
- 并发首启和手动删除锁库后的恢复；
- 数据文件 JSON 与 SQLite 事务组合的端到端写路径；
- Windows 上长期运行的并发压力。

这些在阶段 1/6 的 `store-lock.test.ts` 和 `store.test.ts` 中覆盖。

## 附录：可复现脚本

子进程 `sqlite-spike-child.ts`：

```ts
import { Database } from "bun:sqlite"

const [role, path] = process.argv.slice(2)
const db = new Database(path)
db.exec("PRAGMA journal_mode=DELETE")
db.exec("PRAGMA busy_timeout=300")
db.exec("CREATE TABLE IF NOT EXISTS lock(id INTEGER PRIMARY KEY CHECK(id=1), token TEXT)")
db.exec("CREATE TABLE IF NOT EXISTS meta(id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT)")

if (role === "hold") {
  db.exec("BEGIN IMMEDIATE")
  db.exec("INSERT OR REPLACE INTO lock(id, token) VALUES (1, 'committed')")
  console.log("held")
  await Bun.sleep(1500)
  db.exec("COMMIT")
  console.log("committed")
} else if (role === "hold-forever") {
  db.exec("BEGIN IMMEDIATE")
  db.exec("INSERT OR REPLACE INTO lock(id, token) VALUES (1, 'killed')")
  db.exec("INSERT OR REPLACE INTO meta(id, generation) VALUES (1, 'killed-generation')")
  console.log("held")
  await Bun.sleep(60000)
} else if (role === "contend") {
  try {
    db.exec("BEGIN IMMEDIATE")
    console.log("acquired")
    db.exec("COMMIT")
  } catch (error) {
    console.log(`busy:${error instanceof Error ? error.message : String(error)}`)
  }
}
db.close()
```

父进程 `sqlite-spike-parent.ts`：

```ts
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const dir = await mkdtemp(join(tmpdir(), "gateway-sqlite-spike-"))
const dbPath = join(dir, "api-gateway.json.lock.db")
const child = fileURLToPath(new URL("./sqlite-spike-child.ts", import.meta.url))

const run = async (role: string) => {
  const proc = Bun.spawn([process.execPath, child, role, dbPath], { stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { out: out.trim(), err: err.trim(), code }
}

const hold = Bun.spawn([process.execPath, child, "hold", dbPath], { stdout: "pipe", stderr: "pipe" })
await Bun.sleep(250)
const journalDuringCommit = existsSync(dbPath + "-journal")
const busy = await run("contend")
const holdOut = await new Response(hold.stdout).text()
await hold.exited
const after = await run("contend")

const killed = Bun.spawn([process.execPath, child, "hold-forever", dbPath], { stdout: "pipe", stderr: "pipe" })
await Bun.sleep(250)
const journalDuringKill = existsSync(dbPath + "-journal")
killed.kill()
await killed.exited
const journalAfterKill = existsSync(dbPath + "-journal")
const afterKill = await run("contend")
const journalAfterRecovery = existsSync(dbPath + "-journal")

const db = new Database(dbPath)
const lock = db.query("SELECT token FROM lock WHERE id = 1").get()
const meta = db.query("SELECT generation FROM meta WHERE id = 1").get()
db.close()

console.log(
  JSON.stringify(
    {
      busy,
      hold: holdOut.trim(),
      journalDuringCommit,
      after,
      journalDuringKill,
      journalAfterKill,
      journalAfterRecovery,
      afterKill,
      lock,
      meta,
    },
    null,
    2,
  ),
)
await rm(dir, { recursive: true, force: true })
```

运行：

```powershell
bun.cmd run sqlite-spike-parent.ts
```

脚本是临时验证文件，跑完已删除；正式测试放进 `packages/plugins/opencode-api-gateway/test/store-lock.test.ts`。
