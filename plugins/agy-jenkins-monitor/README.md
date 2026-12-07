# AGY Jenkins 构建监控（`agy-jenkins-monitor` · v1.0）

适用于 Antigravity 的右侧边栏 Jenkins 实时发布与构建监控插件（纯只读，绝不触发构建），零外部依赖，自适应亮色 / 暗色主题。

## 核心功能

1. **零配置复用 PackageTool 连接**：
   - 默认读取 `%LOCALAPPDATA%\PackageTool\monitor\config.json` 中的 Jenkins 地址与 DPAPI 加密凭据（无配置时默认回退到 `http://172.18.10.25:9005`），与 DSH 项目打包插件共享连接，也可在面板内单独覆写或一键恢复复用。
2. **全量任务实时监控（5 秒可见性感知轮询）**：
   - 面板可见时每 5 秒自动同步最新构建，切走/隐藏即暂停轮询，避免无谓请求；
   - **正在构建与排队任务自动置顶**，显示实时已运行耗时与基于 `estimatedDuration` 的预计进度条（每秒本地平滑推进）；
   - 自动解析构建触发分支 / 触发人（如 Bitbucket 分支、手动触发、定时/上游触发）。
3. **高频实用交互**：
   - 按状态一键筛选：`全部` / `构建中` / `异常`（失败与不稳定）/ `收藏`；
   - 支持按任务名、分支、触发信息或构建号即时搜索（快捷键 `/` 聚焦、`Esc` 收起、`r` 手动刷新）；
   - 支持常用任务星标收藏置顶（本地持久化）；
   - 点击卡片直接用系统默认浏览器打开对应 Jenkins 构建详情页（严格校验同源 `http/https`）。

## 安装与使用

将本插件目录以明文形式放入 `~/.gemini/config/plugins/agy-jenkins-monitor/` 后，在 Antigravity 右侧边栏选择 **Jenkins Monitor** 即可使用。
