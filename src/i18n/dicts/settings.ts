/**
 * 设置页词典：外观（透明度/语言）、开机自启、统计来源、汇率、
 * 全局快捷键各卡片的文案。
 */

export const settings = {
  "settings.title": "设置",

  // ===== 外观 =====
  "settings.panelOpacity": "面板透明度",
  "settings.opacity": "透明度",
  "settings.opacityHint":
    "悬浮面板默认不透明。调低后背景会透出后面的内容，过低时文字可能不清晰",
  "settings.fontSize": "字体大小",
  "settings.fontSmall": "小",
  "settings.fontStandard": "标准",
  "settings.fontLarge": "大",
  "settings.fontXl": "特大",
  "settings.fontSizeHint":
    "整体等比缩放面板内容（含字号、图标与间距）。放大字体后如内容变少，可拖大窗口查看更多。",
  "settings.winSize": "窗口大小",
  "settings.winSizeSmall": "小",
  "settings.winSizeStandard": "标准",
  "settings.winSizeLarge": "大",
  "settings.winSizeXl": "特大",
  "settings.winSizeCustom": "自定义",
  "settings.winSizeHint":
    "拖动面板边缘可自由调整大小，也可选择预设档位，调整结果会自动记忆。",
  "settings.language": "语言",
  "settings.langZh": "简体中文",
  "settings.langEn": "English",

  // ===== 悬浮窗开关 =====
  "settings.floatWindow": "悬浮窗",
  "settings.floatWindowHint":
    "关闭后销毁悬浮窗以省内存（用量监控改用灵动岛 / 托盘菜单）。仍可随时从托盘左键、全局快捷键或托盘菜单「打开悬浮窗」临时唤出；下次启动按本开关决定是否常驻。注意：关闭后将暂停自动更新检查，可随时从托盘菜单打开悬浮窗恢复。",
  "settings.floatWindowReadFail": "读取悬浮窗状态失败：{msg}",
  "settings.floatWindowFailOn": "开启悬浮窗失败：{msg}",
  "settings.floatWindowFailOff": "关闭悬浮窗失败：{msg}",
  "settings.floatWindowFailNote": "若面板状态与开关不一致，以重启后的实际状态为准。",

  // ===== 灵动岛设置入口 =====
  "settings.islandSettings": "灵动岛设置",
  "settings.islandSettingsOpen": "打开灵动岛设置",
  "settings.islandSettingsHint":
    "灵动岛的位置、透明度、鼠标穿透、板块等都在独立设置窗口里调整；灵动岛开启鼠标穿透或隐藏后，可随时从这里重新打开。",

  // ===== 开机自启 =====
  "settings.autostart": "开机自启",
  "settings.enable": "启用",
  "settings.applying": "应用中…",
  "settings.autostartHint":
    "登录 Windows 或 macOS 后自动启动 AgentHUD，面板默认保持隐藏，可从托盘打开。",
  "settings.readingState": "正在读取状态…",
  "settings.autostartReadFail": "读取开机自启状态失败：{msg}",
  "settings.autostartFailOn": "开启开机自启失败：{msg}",
  "settings.autostartFailOff": "关闭开机自启失败：{msg}",

  // ===== 统计展示来源 =====
  "settings.sources": "统计展示来源",
  "settings.instant": "即时生效",
  "settings.sourcesHint":
    "关闭后，统计标签、汇总和额度驾驶舱会隐藏该来源。驾驶舱刷新时会跳过它，本地采集与设备同步不受影响。",
  // 分组小节标题；归属由 agentVisibility 的 AGENT_GROUP（数据来源）决定，
  // 本地采集 = zai/codex/claude/cursor/kimi/dsh/minimax，其余为凭证接入
  "settings.groupLocal": "本地采集",
  "settings.groupCredential": "凭证接入",
  "settings.agentZaiDesc": "Z.ai 用量与 Coding Plan 额度",
  "settings.agentCodexDesc": "OpenAI Codex CLI 用量与额度",
  "settings.agentClaudeDesc": "Claude Code 用量与订阅额度",
  "settings.agentCursorDesc": "Cursor 编辑器用量与套餐额度",
  "settings.agentKimiDesc": "Kimi Code CLI 用量与订阅额度",
  // DeepSeek Harness：本地采集型（用量无凭证可录），但面板底部提供
  // 「DeepSeek 平台余额」区（手动 DeepSeek 开放平台 API Key），仍为默认隐藏，
  // 由设置页开关控制（这是没装过 DSH、只想看余额的用户进入面板的唯一入口）
  "settings.agentCopilotDesc": "读取本机会话用量，可手动查询 Copilot CLI 已登录账号的额度。",
  "settings.agentDshDesc":
    "DeepSeek Harness 用量与花费（读取本地 ~/.dsh 会话数据；可添加 DeepSeek 平台 API Key 查看账户余额）",
  // 凭证驱动的新 provider：默认隐藏，启用或添加凭证后展示对应标签
  //（额度接入逐步上线）
  "settings.agentGeminiDesc": "读取 Gemini CLI 本机会话用量。通过 OAuth 登录后还可查看官方模型额度。",
  "settings.agentGrokDesc": "Grok 订阅额度（默认隐藏，启用或添加凭证后显示）",
  "settings.agentQoderDesc": "Qoder 订阅额度（默认隐藏，启用或添加凭证后显示）",
  // 双数据源：本地 CLI 数据或手动 API Key 任一即可出数据（面板底部有录入区，
  // 没装 CLI 的用户靠它读官方额度）
  "settings.agentOpencodegoDesc":
    "OpenCode 用量与套餐额度（默认隐藏；读取本地 OpenCode 数据，或添加 Go 计划 API Key 直连官方接口）",
  // MiniMax 合并口径：用量读本地 MiniMax Code 数据，套餐额度走手动录入的
  // sk-cp- Coding Plan Key（区域需与 Key 站点一致）
  "settings.agentMinimaxDesc":
    "MiniMax Code 用量与套餐额度（默认隐藏；读取本地 MiniMax Code 数据，或添加 Coding Plan API Key 查套餐额度）",
  // 月之暗面开放平台：查的是账户余额（充值型），非订阅额度，故用「余额」；
  // 与「Kimi Code」区分，文案写明「开放平台」
  "settings.agentMoonshotDesc": "Kimi 开放平台余额（默认隐藏）",
  // DeepSeek 平台余额入口现在挂在 DSH 面板内（provider id 仍是 deepseek，
  // 见 agentVisibility.CREDENTIAL_AGENT_ALIAS），本行不再单独提供
  "settings.agentDeepseekDesc": "DeepSeek 余额（默认隐藏）",
  "settings.agentKiloDesc": "Kilo Code 个人余额和 Kilo Pass 当期用量",
  "settings.agentSyntheticDesc": "Synthetic 订阅额度和每小时搜索额度",
  "settings.agentLongcatDesc": "LongCat 订阅额度（默认隐藏，启用或添加凭证后显示）",
  "settings.agentMimoDesc": "MiMo 订阅额度（默认隐藏，启用或添加凭证后显示）",
  "settings.agentAlibabaDesc": "通义灵码 Coding Plan 订阅额度（默认隐藏，启用或添加凭证后显示）",
  "settings.agentAlibabatokenDesc": "百炼 Token 包余额（默认隐藏，启用或添加凭证后显示）",
  "settings.agentStepfunDesc": "StepFun 订阅额度（默认隐藏，启用或添加凭证后显示）",
  "settings.agentDoubaoDesc": "火山引擎订阅额度（默认隐藏，启用或添加凭证后显示）",

  // ===== 重置时间展示 =====
  "settings.resetDisplay": "重置时间展示",
  "settings.resetCountdown": "倒计时",
  "settings.resetDatetime": "具体时间点",
  "settings.resetDisplayHint":
    "订阅额度的重置时间展示方式，两项可同时开启；时间点格式为 MM-DD HH:mm。",

  // ===== 汇率 =====
  "settings.fxCard": "汇率",
  "settings.fxAutoNote": "自动更新中，取消勾选可手动输入",
  "settings.fxNever": "尚未联网获取",
  "settings.fxUnknownSource": "未知来源",
  "settings.fxDailyTitle": "后台每天自动联网刷新一次汇率",
  "settings.fxDaily": "每日自动更新汇率",
  "settings.updateNow": "立即更新",
  "settings.updating": "更新中…",
  "settings.updateNowTitle": "立即联网获取最新汇率（多个免费数据源自动容错）",
  "settings.fxNote":
    "模型价格只存美元，人民币花费按此汇率自动折算（价格设置页的 ¥ 视图同源）。",

  // ===== 网络代理（models.dev 价格同步与汇率更新共用）=====
  "settings.proxyCard": "网络代理",
  "settings.proxyHint":
    "模型价格在线同步与汇率更新走此代理出站，支持 http:// 与 socks5:// 地址，留空则直连。",
  "settings.proxyDirect": "未配置，当前直连",

  // ===== 全局快捷键 =====
  "settings.shortcut": "全局快捷键",
  "settings.shortcutHint":
    "唤起/隐藏面板。格式如 alt+shift+z（修饰键用 ctrl/alt/shift/cmd，主键用字母/数字）。",
  "settings.shortcutEnable": "启用",
  "settings.apply": "应用",
  "settings.applied": "已应用 ✓",

  // ===== 关于与更新 =====
  "settings.aboutCard": "关于与更新",
  "settings.currentVersion": "当前版本",
  "settings.checkUpdate": "检查更新",
  "settings.checking": "检查中…",
  "settings.upToDate": "已是最新版本",
  "settings.newVersion": "发现新版本 {v}",
  "settings.downloadInstall": "下载并安装",
  "settings.downloading": "下载中 {pct}%",
  "settings.installing": "安装中…",
  "settings.restartUpdate": "重启并更新",
  "settings.updateReady": "新版本 {v} 已下载，重启即可完成更新",
  "settings.backgroundDownloading": "正在后台下载更新…",
  "settings.updateFailed": "更新失败：{msg}",
  "settings.openDownloadPage": "打开下载页",
  "settings.updateHint":
    "每小时自动检查并在后台下载更新；下载完成后设置入口会显示红点。更新包带签名校验。中文界面优先使用 Gitee 源，英文界面优先 GitHub，失败自动切换另一源。",
  // 更新就绪引导（悬浮窗设置页底部）：更新卡已迁至主窗口关于页，本页仅在
  // zbar.updateReady 标记存在时给出去处；打开失败为轻提示（2.4s 自清）
  "settings.updateReadyMainHint": "新版本已就绪，可在主窗口关于页安装",
  "settings.openMainWindow": "打开主窗口",
  "settings.openMainWindowFail": "打开失败",

  // ===== 多智谱账号切换 =====
  "settings.accountsCard": "ZCode 账号切换",
  "settings.accountsHint":
    "捕获当前 ZCode 登录为快照后，可在多个账号间一键切换（自动退出并重启 ZCode，切换前备份、失败自动回滚）。快照仅存本机，不参与同步。",
  "settings.accountsCurrent": "当前",
  "settings.accountsUnknown": "未识别",
  "settings.accountsCapture": "捕获当前登录",
  "settings.accountsCapturing": "捕获中…",
  "settings.accountsCapturedNew": "已保存新账号快照 ✓",
  "settings.accountsCapturedUpdate": "已更新该账号的快照 ✓",
  "settings.accountsSwitch": "切换",
  "settings.accountsSwitching": "切换中…",
  "settings.accountsSwitched": "已切换到「{name}」✓",
  "settings.accountsRelaunchFail": "（ZCode 自动重启失败，请手动打开）",
  "settings.accountsConfirmTitle": "切换账号",
  "settings.accountsConfirmDesc":
    "将退出并重启 ZCode 桌面应用，登录态切换为「{name}」。切换前会自动备份当前登录，失败时自动回滚。",
  "settings.accountsRemoveConfirm":
    "仅删除本应用保存的快照，不影响 ZCode 当前登录。",
  "settings.accountsRename": "重命名",
  "settings.accountsRenameDesc": "为该账号快照设置一个好认的名字。",
  "settings.accountsEmpty":
    "还没有账号快照。在 ZCode 客户端登录账号后即可自动保存为快照（也可点「捕获当前登录」立即保存），之后在另一个账号登录再捕获一次，即可一键切换。",
  "settings.accountsLoadFail": "读取账号列表失败：{msg}",

  // ===== 智能切换（手动按钮按额度算法选号）+ 自动切换（额度用满无人值守开关）=====
  "settings.accountsAutoSwitch": "智能切换",
  "settings.accountsAutoConfirmTitle": "智能切换到「{name}」",
  "settings.accountsAutoSummary": "5h 剩 {h5}% · 周剩 {wk}%",
  "settings.accountsAutoReasonReady": "该账号 5h 与周额度均有剩余，综合剩余量最高",
  "settings.accountsAutoReasonWait":
    "所有账号 5h 额度均已用满，该账号 5h 将最早恢复（约 {min} 分钟后）",
  "settings.accountsAutoReasonWaitNoTime":
    "所有账号 5h 额度均已用满，已选择 5h 较早恢复的账号",
  "settings.accountsAutoNoTarget": "没有合适的账号可切换：其他账号查询失败或周额度已用尽",
  "settings.accountsAutoSingle": "当前只有一个账号，没有其他账号可切换",
  "settings.accountsAutoNoData": "额度数据尚未就绪，请稍后再试",
  "settings.accountsAutoToggle": "额度用满时自动切换",
  "settings.accountsAutoToggleHint":
    "当前账号 5h 额度用满时自动切换到可用账号并重启 ZCode，中断的任务请在 ZCode 任务列表中手动继续",
  "settings.accountsAutoNotifyOk":
    "已自动切换到「{name}」（5h 额度用满），中断的任务请在 ZCode 任务列表中继续",
  "settings.accountsAutoNotifyFail": "5h 额度用满，但没有可切换的可用账号",
  "settings.accountsAutoLogOk": "{time} 已自动切换到「{name}」",
  "settings.accountsAutoLogFail": "{time} 尝试自动切换失败：无可用账号",
  "settings.accountsAutoLinuxUnsupported": "当前平台不支持切换账号",

  // ===== 桌面宠物尺寸档位名（与 PET_SIZE_LEVEL_PCT 下标一一对应，
  // "默认"=档 3；宠物设置本体已收敛到皮肤页宠物卡，此处仅保留
  // petStyles 的 PetSizeLevelPicker 共用的档位词条） =====
  "settings.petSizeLevel1": "小",
  "settings.petSizeLevel2": "中",
  "settings.petSizeLevel3": "默认",
  "settings.petSizeLevel4": "大",
  "settings.petSizeLevel5": "特大",
};
