# RP Studio

面向 SillyTavern 的长篇互动叙事与改卡工作台（包含服务端插件 `server-plugin/` 与前端扩展 `extension/`），零第三方 npm 依赖。

## 核心特性

1. **Git 化角色卡与世界书工作区（`server-plugin`）**
   - 将 SillyTavern 角色卡 PNG（V2/V3 `chara`/`ccv3`）、备选开场白、世界书条目、正则脚本与酒馆助手脚本解包为独立 Git 仓库，支持精准局部补丁（`patch_file`）、三段式写回前校验（含正则与 JS 语法检查）、Diff 审阅、时间戳备份与一键回滚。
   - **单一真源世界书 + 写回自动镜像**：当角色卡内嵌 `character_book` 与绑定主世界书（`extensions.world`）同源时，工作区自动收敛为单份主世界书，避免改卡 Agent 重复修改两遍；写回酒馆时自动把最新主世界书同步镜像进 PNG 的 `character_book`。
   - 写回活卡（`pack_card`）与回滚严格隔离在用户手动 UI 按钮触发，AI 工具调用层只操作隔离工作区。

2. **高缓存改卡 Agent 闭环与聊天轨迹诊断（`extension/agent-loop.js`）**
   - 在聊天中以稳定前缀协议驱动多步只读调查与工作区改卡（支持自动停顿审批写操作）。
   - 聊天记录全量轨迹检索（含多 Swipe 初稿/定稿对比、标星楼层、OOC 讨论识别）以及可配置的只读本地参考库（严格 realpath 沙箱防符号链接越界）。

3. **6 维活态导演档案压缩与原楼层闪回（`extension/compaction.js`）**
   - 面向长篇 RP 的 6 维活态导演档案压缩流程与尾部原文衔接。
   - 混合式归档楼层回查（坐标定位 + 多查询 BM25/CJK 2-gram 检索 + 上下文窗口扩展）。

4. **游玩辅助与 Token / 缓存账单（`extension/play-assist.js`, `telemetry.js`）**
   - 楼层标星备注、OOC 视觉折叠、每轮 Prompt 缓存命中率监测与按小时/日/月统计的用量账单导出。

## 目录结构

```text
RP-Studio/
├── server-plugin/    # 安装到 <SillyTavern>/plugins/rp-studio-bridge
├── extension/        # 安装到 <SillyTavern>/data/<user>/extensions/rp-studio
└── scripts/
    └── install-to-st.mjs
```

## 安装到 SillyTavern

1. 在 SillyTavern 根目录的 `config.yaml` 中开启服务端插件支持：
   ```yaml
   enableServerPlugins: true
   ```
2. 运行安装脚本（默认使用相对符号链接，方便开发调试；也可加 `--copy` 直接复制文件）：
   ```bash
   npm run install:st -- /path/to/SillyTavern
   # 或复制模式：
   npm run install:st -- /path/to/SillyTavern --copy
   ```
3. 重启 SillyTavern 并刷新浏览器页面。

## 运行测试

```bash
npm test
```
