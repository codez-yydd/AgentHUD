# AgentHUD 角色库维护

角色源为 [AI-Character-Packs](https://github.com/codezwx/AI-Character-Packs)，国内入口见 [Gitee](https://gitee.com/codezwx/AI-Character-Packs)。修改角色时先看资源仓库的 AGENTS.md 和 INTEGRATION.md。若两个仓库并排检出，资源工作区为 ../AI-Character-Packs。无需在客户端为每个新角色加常量。

- Rust 入口为 src-tauri/src/speed_hud/catalog.rs 和 library.rs。catalog.builtin.json 为启动兜底，签名与公钥必须匹配。catalog.json 供前端预览和异常时展示。不要用在线公钥代替内置公钥。常规更新只改资源库，无需同步覆盖客户端兜底。
- 启动延迟约 12 秒检查，15 分钟内命中缓存则复用。常驻每 5 分钟检查调度条件，成功后间隔 6 小时，失败按 5 到 160 分钟退避。打开设置时复用 15 分钟缓存。手动检查绕过时间限制。检查更新与自动安装可分别关闭。手动检查成功后也遵循自动安装开关。
- 本机配置目录下 character-catalog/ 保存独立偏好、检查状态和签名索引。characters/ 存放本地安装。两个目录不进入多设备统计或程序更新流程。更新事件为 zbar://character-catalog 与 zbar://speed-packs-changed。
- 优先读取额外目录。同名用户包、无回执、历史指纹不可验证、目录内容变化等情况跳过覆盖。需要保留改版和官方版时，将改版另存到自定义目录并使用不同 id。禁止把当前本地内容直接登记成官方原始指纹。
- src/speed/catalog.ts 读取动态目录，vendors.ts 与 speedModel.ts 完成匹配。SpeedHudApp 按包目录和版本重建播放器。兼容现有格式的资源和别名可独立更新。新渲染格式、新引擎动作或更换验签公钥时才需要升级客户端。
- 首次部署先发布并验证双源签名目录，然后发布一次客户端。发布脚本仅位于资源仓库。确认角色来源、署名、版本、可用性后再发布。软件更新和同步服务端均无角色发布步骤。
- 本地验证可运行 npm run test:speed-hud、npx tsc --noEmit，以及在 src-tauri 下运行 cargo test --lib speed_hud::catalog:: speed_hud::library:: sync::tests::。clean_install 为可选联网测试。测试升级使用临时目录，勿操作用户真实角色。
