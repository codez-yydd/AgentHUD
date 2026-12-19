# zbar-sync · AgentHUD 多设备额度同步服务

AgentHUD 客户端把本地 ZCode 的用量数据增量上传到此服务，实现多台电脑（公司/家里）汇总查看。

**自托管、单用户**：你自己部署，数据存在你自己的服务器上。支持 HTTP / HTTPS / 裸 IP。

技术栈：**Python 3 + Flask + 标准库 sqlite3**，零编译、启动即用。

---

## 快速开始

### 1. 上传文件到服务器

把 `server/` 文件夹里**这几个文件**传到服务器（不要传 `.venv/`、`.agenthud-deps/` 和 `zbar-data/`）：

```
app.py          # 主程序（所有接口）
bootstrap.py    # 启动时检查和安装依赖
live_speed.py   # 多设备实时速度（内存快照）
db.py           # 数据库操作（自动建库建表）
auth.py         # 鉴权（master token / device token）
config.py       # 配置（端口、数据目录）
start.sh        # 启动脚本
requirements.txt
```

### 2. 启动前检查

使用 Python 3.8+。宝塔进程守护直接运行 `python3 app.py` 和使用 `./start.sh` 都会自动检查 `requirements.txt`。已有依赖满足要求时无需联网。缺包时，启动程序用当前 Python 的 pip 将依赖安装到服务目录的 `.agenthud-deps/`，不会修改系统 Python。请确保运行用户可写入服务目录并能访问软件源。

**旧版升级**时覆盖上面的程序文件，保留原运行目录、`zbar-data/`（或自定义 `DATA_DIR`）、虚拟环境和本机的 `.agenthud-deps/`，然后按原方式重启。如果曾手改 `config.py` 或 `start.sh`，可保留原文件，或先把自定义值移到环境变量。

自动安装最多等待 60 秒。安装失败时，已有 Flask 和 Waitress 的旧服务仍可处理 HTTP 同步，恢复网络或写权限后重启会重试。全新环境缺少 Flask 时须先解决安装失败的问题。

### 3. 启动

```bash
./start.sh
```

或者直接：

```bash
python3 app.py
```

> 两种启动方式都在原端口提供 HTTP 和 WebSocket。Hypercorn 负责连接，原有 Flask 接口使用 16 个工作线程。缺少新依赖时自动回退到 Waitress 的 HTTP 模式。

首次启动会自动：
- 创建 `zbar-data/` 目录
- 创建 SQLite 数据库（`zbar-data/usage.db`）
- 生成 Master Token 并打印到日志

输出类似：

```
[zbar-sync] 初始化完成
[zbar-sync] MASTER_TOKEN: <首次启动生成的令牌>
[zbar-sync]   ↑ 复制此 token 到客户端「同步设置」注册设备
[zbar-sync] 监听地址: 0.0.0.0:3838
[zbar-sync] HTTP + WebSocket 共用端口
```

**复制这个 Master Token**（之后也可随时 `cat zbar-data/master.token` 查看）。

### 4. 放行端口

宝塔面板 → **安全** → 放行 **3838** 端口（TCP）。
云服务器（阿里云/腾讯云等）还要去**控制台安全组**放行 3838。

### 5. 客户端连接

AgentHUD 面板 → 点 **⇅** → 填写：
- 服务器地址：`http://你的服务器IP:3838`
- 准入凭证：粘贴 Master Token
- 设备名称：如 `work` / `home`

点「连接并注册」完成。

---

## 在宝塔面板设置开机自启（进程守护）

启动后如果终端关了进程会退出。用宝塔的**进程守护**让它常驻：

1. 宝塔 → **软件商店** → 搜索安装 **「进程守护管理器」**
2. 打开进程守护 → **添加守护进程**
3. 填写：
   - **名称**：`zbar-sync`
   - **启动用户**：`root`
   - **运行目录**：`/你的上传路径/zbar-sync`
   - **启动命令**：`python3 /你的上传路径/zbar-sync/app.py`
4. 保存并启动

这样即使服务器重启，进程也会自动拉起。

---

## 自定义端口

启动时指定环境变量：

```bash
PORT=8080 python3 app.py
```

HTTP 和 WebSocket 都读取 `config.py` 中的 `PORT`，默认 3838。宝塔可直接在进程环境变量中设置 `PORT`。

---

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3838` | HTTP 和 WebSocket 共用端口 |
| `AGENTHUD_AUTO_INSTALL` | `1` | 设为 `0` 可关闭自动安装，已有缓存仍可用 |
| `DATA_DIR` | `./zbar-data` | 数据目录（库 + master.token） |
| `HOST` | `0.0.0.0` | 监听地址（0.0.0.0 = 对外可访问） |

---

## API 概览

| 接口 | 鉴权 | 用途 |
|------|------|------|
| `POST /register` | Master Token | 注册设备，返回 Device Token |
| `POST /sync` | Device Token | 增量上传用量明细（每条可带 source，缺省 zcode；proto 5 起可带会话/项目字段） |
| `GET /usage` | Device Token | 聚合查询（overall + by_model + trend，可选 source 过滤） |
| `GET /usage_records` | Device Token | 逐条明细查询（total + rows + by_model，请求日志页「全部设备」口径用） |
| `GET /models` | Device Token | 全部设备 × 全部来源的模型清单（distinct，价格配置用） |
| `POST /pricing` | Device Token | 桌面端发布价格变更（按模型增量合并，带 revision） |
| `GET /pricing` | Device Token | 桌面端/手机端读取全局价格表（含 revision） |
| `GET /snapshots` | Device Token | Z.ai 额度快照查询 |
| `GET /agent-quota-snapshots` | Device Token | CLI 和凭证型服务的额度快照查询，按设备、服务、时间和显示备注区分账号读数 |
| `POST /period_detail` | Device Token | 按周期返回逐条用量明细 |
| `POST /live/speed` | Device Token | 实时速度交换与连接能力探测 |
| `WebSocket /live/speed/ws` | Device Token | 同端口实时推送 |
| `GET /devices` | Device Token | 设备列表 |
| `POST /device/revoke` | Master Token | 撤销设备 |
| `POST /cleanup` | Master Token | 数据清理（按设备/按时间/全清/无归属快照/reset） |
| `GET /cleanup/status` | Device Token | 数据量 + 自动清理配置 |
| `POST /cleanup/config` | Master Token | 配置自动定时清理 |
| `GET /health` | 无 | 健康检查 |

---

## Codex / Claude 数据（source 维度）

新版客户端除了 ZCode 用量，还会上传 Codex CLI、Claude Code、Kimi Code、Cursor、DeepSeek Harness、OpenCode、MiniMax Code 等来源的用量明细。各来源通过 `source` 字段区分，同一台设备、同一 `local_rowid` 在不同 source 下互不冲突（各来源 rowid 序列相互独立），上传与查询游标也相互独立。

**上传白名单**：服务端表结构对 source 取值无限制，但**上传侧有白名单**（`app.py` 的 `SYNC_SOURCE_WHITELIST`，当前为 `zcode` / `codex` / `claude` / `kimi` / `cursor` / `dsh` / `opencode` / `minimaxcode`）；白名单外的 source 会整批返回 400。**客户端新增来源时必须同步加白名单**——否则该来源一直 400，客户端游标不推进（不丢数据，服务端升级后自动补传）。

**升级方式**：拉取新代码后重启服务即可。首次启动自动迁移 `usage_records` 表结构（新增 `source` 列，主键改为 `(device_id, source, local_rowid)`），老数据全部自动标记为 `zcode`，无损保留，索引自动重建。建议服务端先于客户端升级。

**升级顺序保护**：新版客户端上传 Codex / Claude 数据前会先探测服务端协议版本（`/sync` 响应新增 `proto: 2` 字段）。旧服务端不返回该字段，客户端不会上传这些数据也不推进游标（同步日志提示"服务端版本过旧"），升级服务端后自动恢复——即使客户端先升级也不会丢数据；旧客户端不受任何影响。

**接口变化**（均向后兼容）：

- `POST /sync`：records 每条新增 `source` 字段，缺省 `zcode`（旧客户端不传即 zcode）。客户端保证每批 records 属同一来源，`last_rowid` / `max_rowid` 按该来源自己的 rowid 序列计数。同一主键重传且 `computed_total_tokens` 更大时覆盖旧值（Claude Code 会话流式落盘，客户端会把消息终值补传修正先前上传的中间值；zcode/codex 记录不可变，重传同值对覆盖守卫为无操作）。
- `GET /usage`：新增可选 query 参数 `source`（`zcode` / `codex` / `claude`），不传 = 全部来源合并；`by_model` 与 `trend.by_model` 每个分组新增 `source` 字段，便于前端区分展示。
- `POST /period_detail`：body 同样新增可选 `source` 字段。
- `GET /models`：返回全部设备 × 全部来源出现过的模型清单（`[{source, provider_id, model_id}]`，distinct）。客户端价格设置页据此展示"其他设备同步上来、本机没有"的模型并纳入价格更新检查。旧服务端无此接口时客户端静默降级（只用本地清单），升级服务端即可启用。

---

## proto 5：会话 / 项目维度

`POST /sync` 上传的明细 records 每条新增三个可选字段：`session_id`（会话 ID）、`project_key`（归一化后的项目路径键，如 `/users/example/code/my-app`，无法归属时为 null）、`project_display`（原始形态路径）。服务端在 `usage_records` 表幂等补列存储（全部可空，不改主键）。**旧客户端（proto 2/3/4）完全不受影响**：不传新字段即照旧落库为 NULL；客户端探测 `/sync` 响应中的 `proto: 5` 后才会启用新字段上传。项目维度数据当前仅落库存储，服务端暂无聚合查询接口（原 `GET /projects` 已随手机端查看功能下线移除）。

---

## proto 6：逐条明细查询（GET /usage_records）

新增只读查询接口，不涉及表结构变化：请求日志页「全部设备」口径用它拉取其他设备的逐条请求明细。query 参数 `from_ms` / `to_ms`（必填，半开区间）、`source` / `model_id`（可选过滤）、`devices` / `exclude_device`（设备集合，语义与 `/usage` 一致）、`limit` / `offset`（行分页，limit 夹紧上限 5000）。响应 `{total, rows, by_model}`：rows 按 `started_at DESC`（同毫秒 `device_id/source/local_rowid` 稳定序）返回逐条全字段（带 `device_id`）；`by_model` 按 `(source, provider_id, model_id)` 分组供客户端按真实来源折算成本。客户端远端查询恒带 `exclude_device=<本机>`，与本机直读数据不相交，拼接即免去重。旧版服务端无此接口（404）或宝塔热替换窗口（新 app.py + 旧 db.py，返回空结果）时，客户端自动降级为纯本机口径，不报错。

---

## proto 10：请求状态字段

`POST /sync` 上传的明细 records 每条新增四个可选字段：`status`（completed / cancelled / error，其余清洗为 null = 未知）、`error_code`（失败 / 最近一次重试的错误码，去首尾空白、截断 64 字符）、`retry_count`（该请求之前失败的尝试次数，非负整数、上限 10 万）、`timing_estimated`（1 = 请求起点是推断的）。服务端在 `usage_records` 表幂等补列存储（`retry_count` 非空缺省 0，其余可空），`GET /usage_records` 回传（`timing_estimated` 为 true / false，未知为 null）。同主键同总量重传时，已入库行为空的耗时 / 首字 / 状态列用新值补上、`retry_count` 取较大者（供客户端修订补传与一次性定向重传补字段），其余行为不变。**旧客户端完全不受影响**；客户端探测 `/sync` 响应中的 `proto: 10` 后触发一次性补传（标记三态 0 未触发 / 1 已触发 / 2 完成，断开连接归 0）：Claude 把修订游标清零一轮做全量修订重扫（`updated_at > 0` 的行），做完恢复「有新行才扫」；Codex 不动上传游标，由一次性定向通道按 id 分页只重传带计时或状态字段的行（任一字段非空或 `retry_count > 0`）、不携带 `last_rowid`，全部成功才算完成，失败下一轮重来，增量同步不受影响（服务端按主键幂等去重）。

---

## proto 11：Codex 请求模式

`POST /sync` 和 `GET /usage_records` 的 Codex 明细支持可选字段 `service_tier`。已识别值为 `standard`、`fast`、`flex`、`ultrafast`，模式未确认的记录仍计入用量总计。新客户端连接 proto 11 服务端后会补传本机已有的模式证据，原请求主键和增量游标不变。其他设备的旧记录随相应客户端升级和同步逐步补齐。

`GET /usage` 在范围汇总和有模式数据的趋势桶中返回 `codex_modes`。每个模式提供 `requests` 和 `total_tokens`，沿用接口的来源与设备筛选范围。

---

## 定价同步（POST / GET /pricing）

手机端不再编辑模型价格，桌面端是唯一编辑入口；服务端保存**全局唯一**价格表，桌面端和手机端都以它为准。桌面端把本地改动按模型增量推送（带 `base_revision`），服务端合并后 revision+1；所有桌面端下一轮同步拉取整表，手机端只读。

```http
POST /pricing
Authorization: Bearer <device_token>
{
  "base_revision": 3,
  "changes": {
    "glm-4.6": {"input":1.39,"output":4.17,"cache_read":0.14},
    "old-model": null
  },
  "hidden": ["old-model"],
  "fx_rate": 7.2
}
→ {"revision":4,"updated_at":...,"updated_by":"device-a","usd":{...},"hidden":[...],"fx_rate":7.2,"synced":true,"applied":2,"concurrent":false}

GET /pricing
Authorization: Bearer <device_token>
→ 同一张表（含 revision / usd / hidden / fx_rate）
```

- **按模型合并**：不同设备改不同模型互不覆盖；同一模型以服务端最后接收的写入为准，响应里的 `concurrent` 供客户端提示“已与其他设备合并”；
- **首次/空服务端**：桌面端把本机整表作为初始版本发布；已有服务端表时以服务端为准对齐；
- **无服务端也能用**：未配置同步服务时桌面端只读写本机 `pricing.json`，不产生任何网络请求，价格编辑/计费完全本地；
- **离线编辑**：推送失败时 pending 保留在 `pricing_sync.json`，本地照常计费，下一轮同步重试；
- **版本与校验**：`revision` 由服务端递增，`updated_at` 用服务端时钟；非法价格/汇率返回 400；允许删光所有模型（空表 = 费用归零）；
- **无表结构变化**：价格 JSON 存 `config` 表（key=`pricing`），升级只需替换 `app.py` 并重启；
- **兼容**：旧协议直接传整表 `usd` 仍按整表替换处理；旧服务端无 `/pricing` 时桌面端静默重试（不阻断用量同步），手机端回退上次缓存或本地参考表；旧客户端不调用该接口。

---

## 资源库（子代理 / Skill 同步）

AgentHUD 桌面端把子代理与 Skill 打包成资源包（清单 + 逐文件原始字节）上传到服务端，按版本保存，其他设备可列表、下载与恢复。服务端只做存储与校验（清单 schema、逐文件 size/sha256、双指纹复验、路径安全、容量限制），**不执行、不渲染任何包内容**；纯文本预览由客户端完成。契约见 `doc/agent-assets-contract.md` §8。

| 接口 | 鉴权 | 用途 |
|------|------|------|
| `GET /agent-assets/capabilities` | Device Token | 版本探测、限额及删除能力 `supports_delete` |
| `GET /agent-assets` | Device Token | 资源列表（仅元数据，tool/kind/scope 精确筛选 + q 子串 + 分页） |
| `POST /agent-assets` | Device Token | 上传新资源（`client_request_id` 幂等 + 相同内容去重） |
| `PUT /agent-assets/<id>` | Device Token | 追加新版本（`expected_version` 乐观并发，冲突返回 409） |
| `DELETE /agent-assets/<id>?expected_version=N` | Device Token | 删除指定资源及全部版本。N 为正整数，版本冲突返回 409，删除成功或资源已不存在返回 204 |
| `GET /agent-assets/<id>/revisions` | Device Token | 版本列表（version 降序） |
| `GET /agent-assets/<id>/revisions/<rev>/bundle` | Device Token | 下载指定版本完整资源包 |

同一服务的任何有效设备都能删除共享资源。删除会释放全部版本占用的逻辑配额，不影响其他同名资源或已安装的本地文件。删除后，原上传请求在幂等保留期内（48 小时）重放会返回 `404 NOT_FOUND`。重新上传请使用新的 `client_request_id`。

升级时请同时更新 `app.py` 和 `db.py` 并重启同步服务。资源库 `api_version` 仍为 1，只有 `supports_delete=true` 时才支持删除。该字段缺失或为 false 时，原有资源库读写仍可用。

默认限额为单文件 8 MiB、单包总内容 16 MiB、单包 200 条、请求体 25 MiB、单资源保留 20 个版本、资源库总容量 256 MiB。可在 `config` 表 `agent_asset_limits`（JSON，同名整数键）中覆盖，即时生效并如实反映在 `/agent-assets/capabilities`。超保留数的版本按最旧优先淘汰。

资源库数据全部存在 `usage.db`（`agent_assets` / `agent_asset_revisions` / `agent_asset_idempotency` 三张表，首次启动自动补建）。备份随 SQLite 库整体备份即可（复制 `zbar-data/`），无需单独处理。

---

## 数据清理

通过客户端「同步设置 → 数据管理」操作，或直接调 API。

| 操作 | 说明 | 不可逆 |
|------|------|--------|
| 按设备删除 | 删某台设备的全部明细 | ✅ |
| 按时间删除 | 删 N 天前的数据（缩短趋势图历史） | ✅ |
| 全部清空 | 清空用量数据，保留设备注册 | ✅ |
| Reset | 连设备一起清，回到初始状态 | ✅ |

> **清理即删除**：被清理的数据不会从客户端重新上传。

---

## 数据存储

```
zbar-data/
├── master.token     # Master Token（持久化，重启不重新生成）
├── usage.db         # SQLite 数据库（自动创建）
└── usage.db-wal     # WAL 日志（SQLite 自动管理）
```

备份：直接复制 `zbar-data/` 目录即可。

---

## 安全说明

- **HTTP 警告**：使用 HTTP 或裸 IP 时，Token 和用量数据在网络中明文传输。建议内网使用，或通过 Nginx 配置 HTTPS 反向代理。
- **鉴权**：Master Token 注册准入，Device Token 日常鉴权（服务端只存哈希）。
- **隐私**：用量明细可含模型名、Token 数量、时间戳、项目和会话标识。额度快照可含显示备注、套餐、额度、余额和查询提示。请避免在备注中加入敏感信息。

## 协议 15 的 StepFun 额度

同时更新 `app.py` 和 `db.py` 并重启服务。新增 `hour5`、`weekly` 和 `credits`，分别记录 5 小时额度、周额度和积分合计。旧版支持的 `sub_credits` 和 `topup_credits` 仍按原方式同步。服务升级后，桌面端会单独补传本机仍保留的新增窗口。无需迁移数据库。

## 协议 14 的百炼 Token Plan

同时更新 `app.py` 和 `db.py` 并重启服务。个人版 5 小时、7 天、订阅月额度分别使用 hour5、weekly、monthly。团队积分池仍使用 credits。桌面端分别记录两种套餐的同步进度。服务升级后，下一次同步会补传本机保留的个人版读数。无需迁移数据库。

## 协议 13 的 Grok 积分

同时更新 `app.py` 和 `db.py` 并重启服务。Grok 周额度使用 `weekly`，周期不明的积分使用 `credits`。两者沿用现有快照表。支持 Grok 的旧服务仍可接收月额度。升级后，桌面端会在下次成功同步时补传本机仍保留的新增窗口。

## 协议 12 的额度窗口

同时更新 `app.py` 和 `db.py` 并重启服务。新客户端将 Codex 固定 30 天额度记为 `codex_30d`，将 Cursor 仅有的套餐总额度记为 `cursor_total`。两者使用已有的额度快照表。旧服务仍可接收原有窗口。升级后，客户端会在下一次成功同步时补传本机仍保留的新增窗口。已存的周额度不会按重置日期猜测为 30 天额度。

在 server 目录安装依赖后，运行 `python -m unittest discover -s tests -v` 可使用临时数据库验证升级和重复同步。

## 跨设备实时速度

按快速开始中的升级说明覆盖服务端程序并重启即可。无需新增端口、修改客户端地址、迁移数据库或重新注册。多个进程间不共享实时状态，请将实时端点路由到同一进程。

在参与的每台电脑安装新版客户端并开启多设备同步，再到「设置 → 桌面速度悬浮窗」打开「多设备实时速度」。每台电脑应独立注册，不能复制另一台设备的凭证。关闭悬浮窗仍可向其他设备共享速度。关闭实时开关或暂停多设备同步即可停止共享。手动历史同步模式下，单独打开的实时同步仍然工作。

- 统计范围可选仅本机、全部设备、指定设备。该范围只控制当前设备的实时显示。指定设备均离线时显示 0，若无法联系服务端则提示并回退本机。
- 实时数据按设备令牌鉴权，单用户服务内的其他授权设备可以看到设备名、模型名、来源、速率、首字延迟、并发和输出费用。不会在实时请求中发送会话内容、提示词、账号备注或请求明细。跨公网请使用 HTTPS。
- `POST /live/speed` 每次只交换本机聚合快照和其他设备的最新状态。重复快照按设备覆盖。活动时约每 500 毫秒上报，转为空闲立即报零。活动快照 4 秒失效，空闲心跳 15 秒失效。服务端在内存中额外保留最近的进程序号信息，连续 60 秒没有更新后清除，用于拦截过期快照和最近 8 个旧进程的迟到消息。速率含估算时显示 ≈。不同设备的采样时刻可能略有偏差。
- 活跃会话包括仍在执行工具或等待输出的任务，并发按可识别的生成请求另计。只有用量事件的来源按最近 8 秒估算活跃，不据此增加并发。连续 5 分钟没有任务信号的会话会过期。部分 Agent 只在完成后写入记录，无法还原全部实时状态。
- 新客户端发送按来源区分的会话和请求标识摘要（SHA-256 截取 128 位，每类最多 512 个）。服务端仅在内存中转发，客户端在选定范围内按摘要去重。旧版本和超出摘要上限的部分只能按数量相加。全部设备及服务端升级后生效。
- 新版客户端按请求摘要同步当前窗口内的输出速度和瞬时费用。在选中设备中，同一请求优先采用实测、价格已知的记录，同等条件按设备 ID 选一份。不同会话或请求即使使用同一模型也独立相加。缺少响应 ID 的生成中记录可通过同一来源、会话、模型和原始开始事件摘要匹配。Codex 日志与导入库编号不同时，只在会话、模型、采样起止时间和输出量的摘要能一一对应时合并。无法可靠匹配、版本过旧或消息超出 64 KiB 而省略明细时，保留模型汇总，可能重复。共享日志时建议所有设备和服务端一起升级。实时快照不写历史，不参与账单、配额或今日累计。

客户端通过原同步地址自动升级到 WebSocket，使用现有的 `HOST` 和 `PORT`（默认 3838）。如果已有反向代理不支持 WebSocket 升级，客户端会自动继续使用 HTTP 实时同步。要使用长连接，请确保原代理转发 Upgrade、Connection 和 Authorization 请求头。
