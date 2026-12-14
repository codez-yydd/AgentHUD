# 帮助核对额度和用量 / Contributing to AgentHUD

[English](#english)

## 读数不一致时

打开[额度与用量反馈表](https://github.com/codez-yydd/AgentHUD/issues/new?template=quota.yml)。不用安装开发工具，也不用购买其他套餐。**表单是公开的**。如果问题涉及凭证泄露、账号串用或越权，请先看[安全联系说明](SECURITY.md)。

1. 确认两边查看的是同一账号、同一周期和同一额度池。个人额度、模型额度和组织共享额度要分别核对。
2. 刷新一次，记录核对日期、时间、时区、AgentHUD 与客户端版本。套餐名和地区可以省略。
3. 手填两边的读数，标明已用或剩余、单位和周期。没看到数值就写「未显示」。例如「官网 5 小时剩余 75%，AgentHUD 同期剩余 25%」。官网剩余 75% 和应用已用 25% 表示同一读数。
4. 若问题出在本机用量，请说明日期范围、是否恢复过会话，以及差异发生在输入、缓存、输出还是请求数。费用估算与订阅扣量请分开反馈。

请勿粘贴响应、会话原文、登录文件、数据库、请求头、Cookie、邮箱、组织名、项目路径或截图。只公开你愿意分享的数字。发布前检查标题和正文。

## 为解析器增加一个离线样本

从 [quota 样本目录](src-tauri/fixtures/quota/) 里复制一条相近的样本，在对应文件的数组末尾添加一条。**从空白或已有模拟数据开始**，不要从真实服务响应删改。以下是 Synthetic 的示例。

```json
{
  "input": { "planWeeklyLimit": { "percentRemaining": 0.5 } },
  "usedPercent": { "weekly": 99.5 }
}
```

| 字段 | 含义 |
| --- | --- |
| `input` | 服务原本的字段名配虚构值。Codex 使用会话内的 `rate_limits`，Kilo 把余额和订阅放在一起交给测试分别处理 |
| `usedPercent` | 所有预期出现的窗口和已用百分比，范围 0 到 100。没有窗口用 `{}`，确定为零则写 0 |
| `resetMs` | 可选。仅列出有完整重置时间的窗口。统一使用 2030-01-01 UTC 零点，对应秒值 1893456000、毫秒值 1893456000000 |
| `balanceUsd` | 可选。预期美元余额。零余额写 0，未知则省略 |
| `plan` | 仅 Copilot 可选。账号验证后的预期展示套餐，使用 `free`、`individual`、`pro`、`proPlus`、`max`、`student`、`business` 或 `enterprise`。没有可展示套餐或套餐未知时省略，不从额度、计费方式或限额推算 |
| `creditsUsed` | 仅 Copilot 可选。账号快照明确返回的本期已用 AI 积分。没有读数就省略，不从请求数或百分比推算 |

先运行下面第一条命令。它只需要 Node.js，按服务检查文件、字段、字符串和数字范围。检查无法判断数字是否真实，请在提交前自行检查改动。第二条命令调用实际解析器，无需账号。完整构建环境见[中文说明](README.zh-CN.md#从源码构建)。

```sh
npm run test:quota-samples
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib -- community_quota_samples
```

如果新增字段，请在[检查脚本](scripts/check-quota-samples.mjs)中限定类型和允许的值，并补充拒绝非法值的测试。修复前确认样本能复现问题。修改界面后运行 `npm ci`、`npm run test:subscriptions` 和 `npm run build`。PR 里说明读数变化，以及验证使用的是模拟数据还是真实账号。请勿附上真实账号资料。

## English

### Report a mismatch

Use the [public quota and usage form](https://github.com/codez-yydd/AgentHUD/issues/new?template=quota.yml). You can contribute without developer tools or an extra subscription. For potential credential exposure or cross-account access, follow [SECURITY.md](SECURITY.md).

1. Compare the same account, time window and pool. Keep individual, per-model and shared quotas separate.
2. Refresh once. Note the date, time, time zone, AgentHUD version and client version. The public plan name and region are optional.
3. Type both readings with units, period and whether each number means used or remaining. Write “missing” for an absent value. A five-hour allowance with 75% remaining is equivalent to 25% used.
4. For local usage, include the date range, whether you resumed the session and which count differs. Keep cost estimates separate from subscription debits.

Leave out raw responses, transcripts, login files, databases, headers, cookies, email addresses, organization names, project paths and screenshots. Share only numbers you are comfortable making public. Check the title and body before posting.

### Add an offline case

Append a hand-written object to one of the [sample arrays](src-tauri/fixtures/quota/). Start from an existing synthetic example. Avoid editing down real responses. The Synthetic example above converts 0.5% remaining to 99.5% used.

- `input` contains the original field names with fictional values. Codex uses session `rate_limits`. The Kilo test separates the balance and subscription into two responses.
- `usedPercent` lists every expected window with its used percentage from 0 to 100. Use `{}` for no windows and 0 for measured zero.
- Optional `resetMs` maps windows to full resets. Use midnight UTC on January 1, 2030 (1893456000 seconds or 1893456000000 milliseconds).
- Optional `balanceUsd` is the expected dollar balance. Omit it for unknown and use 0 for zero.
- Optional `plan` applies only to Copilot. Use the expected plan after account verification: `free`, `individual`, `pro`, `proPlus`, `max`, `student`, `business` or `enterprise`. Omit it when no plan should be shown or the plan is unknown, and never infer it from quotas, billing mode or limits.
- Optional `creditsUsed` applies only to Copilot. Use an explicit account credit count and omit it when unavailable. Never derive it from requests or percentages.

Run the two commands above before submitting. The first needs only Node.js and checks file names, fields and allowed values. Review the diff yourself since a program cannot tell whether a number is fictional. The second uses the actual parsers without account access. See [build prerequisites](README.md#build-from-source).

For new fields, narrow the accepted values in the [validator](scripts/check-quota-samples.mjs) and test rejection of invalid values. Reproduce the failure before fixing it. For UI changes, run `npm ci`, `npm run test:subscriptions` and `npm run build`. In the PR describe the changed readings and distinguish simulated checks from live verification. Omit all account details.
