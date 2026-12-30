# 会话中心 · Session Center

> 在 Orca 右侧栏与状态栏集中管理进行中、待我审查和最近完成的主对话。
> A focused inbox for Orca conversations: running tasks, review requests, and recently completed history.

![会话中心封面](./docs/images/cover.png)

会话中心是一个纯本地运行的 Orca 原生插件（技术标识仍为 `review-board`）。它为多 Agent 并行工作补上一个持久化的「待我审查」中间态：运行中的主对话自动进入收件箱，按你的关注方式在完成后进入待审，确认完成后沉入近 3 天时间轴。

> **改编与署名说明**：本项目改编自 [ahang008/orca-review-board](https://github.com/ahang008/orca-review-board)（MIT）。原版权归原作者所有，当前版本由 [yann-lu](https://github.com/yann-lu) 维护并进行了界面、交互与发布信息改编。会话中心不是 Orca 官方插件，也不代表原作者或 Stably 的官方立场或背书。

## 预览

以下演示图基于实际组件树与虚构的示例数据渲染，不含任何真实用户会话、工作资料或私人路径。

![全部视图：进行中、待我审查与最近完成](./docs/images/01-inbox-light.png)

![待我审查：摘要、主操作与需拍板提示](./docs/images/02-review-focus.png)

![深色主题与自动关注](./docs/images/03-auto-follow-dark.png)

![最近完成：近 3 天时间轴](./docs/images/04-recent-history.png)

![典型场景：三条进行中、零待审与最近完成](./docs/images/05-zero-review.png)

## 主要特性

- **原生收件箱布局**：顶部横向分段导航为「全部 / 进行中 / 待我审查 / 最近完成」并带小计数，默认「全部」；切换只改变本地视图，不改业务筛选，也不写入持久化。
- **三区强区分排版**：进行中使用冷色任务轨道、醒目运行图标、独立耗时列与缩进子任务；待我审查使用暖色强调边、分区标题、更宽的回复摘要和强主操作，需拍板单独显示危险提示；最近完成使用紧凑时间轴。
- **手动 / 自动关注**：默认手动关注，点击「后续关注」的主对话完成后才进入待审；工具栏齿轮可切换为自动关注，对合格主任务自动应用。显式取消关注或移出在当前运行内受尊重。
- **主任务与子任务**：派生 worker 不单独出入列表，而是在派发它的主对话下方以缩进关联行显示运行中子任务；多级编排统一归主控审查。
- **待我审查**：持久保留未确认的待审项；支持查看全文、原地回复追问、去处理、确认完成、移回待审与需拍板提示。
- **最近完成近 3 天**：默认按实际完成时间过去 72 小时动态筛选，按新到旧完整展示，不再默认只取最新 20 条；独立标签页无嵌套限高滚动，记录自然向下铺开。
- **操作不隐藏**：进行中、普通待审、最近完成及适用已关闭行直接显示带文字的「去查看」按钮（紧邻「更多」），保留原跳转目标、可用性、禁用与忙碌状态；更多菜单收敛次要动作与危险确认。
- **Bot 来源高亮**：Bot 主聊天与支线聊天作为独立主对话展示，「来自 Bot 名」使用 accent 高亮；Bot 与工作区同名时不重复。
- **本地隐私**：仅本地运行，无外部网络请求；只保存展示摘要，不保存完整对话内容。

## 安装

要求 Orca 版本 `>= 1.4.248`，执行模式为 `trusted-worker`。插件内置后台同步进程，首次安装时 Orca 会先展示 6 项本地权限清单与确认命令。

### 命令行安装

```bash
orca plugin install yann-lu/orca-session-center
```

按提示核对权限并执行 Orca 打印的确认命令。升级已安装的插件：

```bash
orca plugin update yann-lu.review-board
```

### 图形界面安装

打开 **Settings → Plugins → Install from GitHub**，输入 `yann-lu/orca-session-center` 并按提示授权。

### 从社区目录查看

[https://orca.dev/plugins/yann-lu/orca-session-center](https://orca.dev/plugins/yann-lu/orca-session-center)

## 使用说明

### 收件箱与视图

顶部工具行包含工作区选择、手动 / 自动关注设置、帮助提示与刷新。全部视图保持原有分组顺序与业务筛选：进行中、待我审查、最近完成，以及低调收尾的已关闭入口。

- **进行中**：正在运行或等待子任务收尾的主对话。可点「后续关注」或「已关注 · 取消」，右侧显示运行耗时。
- **待我审查**：已关注任务完成，或被阻塞 / 等待拍板的主对话。需拍板行以独立危险提示条与「去处理」突出。
- **最近完成**：近 72 小时内确认完成的历史记录。`recentCompletedLimit` 默认 `-1` 表示不限制条数；`0` 隐藏该视图与分组；正整数表示在近 3 天内只显示最近 N 条，不会删除历史或影响已关闭。
- **已关闭**：在最近完成的更多菜单中彻底关闭的条目收在此处，可恢复；之后产生新回复会自动回到待我审查。

### 关注方式

| 模式 | 行为 |
|------|------|
| 手动关注（默认） | 只有点击「后续关注」的主对话在完成后进入待我审查；未关注的完成后安静离开列表。 |
| 自动关注 | 切换时覆盖当前正在运行及此后新进入进行中的合格主任务，完成后走同一待审路径；仍可逐条取消。 |

关注方式保存在现有插件设置 `followMode` 中，默认 `manual`，旧数据或缺失值按手动处理；切回手动会保留已关注任务，不回溯历史，也不复活已移除记录。派生 worker 不单独入列，显式取消关注或移出在当前运行内不会被刷新、重启或完成事件自动加回。

### 更多设置

在 Orca 插件设置中可调整：

- **默认工作区范围**：全部工作区，或跟随当前工作区。
- **「最近完成」条数上限**：默认 `-1` 按近 3 天完整展示；`0` 隐藏；正整数限制数量。
- **显示助手最后回复摘要**：在待审行内显示回复要点预览。
- **进入待审查时桌面提醒**：默认关闭。
- **忽略的工作区名称**：逗号分隔。
- **首次启用时将历史静默对话归为已完成**：兼容旧版已收录记录。

### 快捷键

按 `Cmd+Option+R`（Windows / Linux 为 `Ctrl+Alt+R`）或点击底栏「会话中心」打开 / 收起右侧栏。

## 权限与数据

本插件 **100% 本地运行，不发起外部网络请求，不上传对话内容**。清单申请 6 项能力：

| 能力 | 用途 |
|------|------|
| `storage:own` | 在插件私有存储保存每条对话的审查状态与展示摘要 |
| `settings:own` | 读写插件设置（工作区范围、关注方式、最近完成上限、摘要、通知、忽略工作区等） |
| `agent:read` | 监听助手状态变化事件 |
| `workspace:read` | 读取工作区与当前上下文 |
| `workspace:write` | 在「去查看」或完成同步时切换工作区状态 |
| `notifications:show` | 可选弹出系统桌面通知（默认关闭） |

- 技术插件 ID 始终保持 `review-board`，命令 ID、存储键 `review-store-v1` 与旧数据格式保持兼容。
- 只保存标题、工作区、最后回复预览等展示摘要，不保存完整对话内容。
- 超过 7 天未出现在 Orca 会话列表的离线记录会按既有规则清理；存储接近上限时优先保留待审与进行中。旧版本已经裁剪掉的记录无法找回。
- 近 3 天筛选只在展示层执行，不删除仍在存储中的较旧完成项，也不改变会话状态或待审 / 进行中 / 已关闭逻辑。

## 开发与校验

无需安装依赖：

```bash
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin release-entry .
```

仓库结构：

- `orca-plugin.json`：插件清单、命令、设置与发布资源引用。
- `src/worker.ts`：后台同步、RPC 请求与动作处理。
- `src/state.ts`：会话归属、关注、状态流转、排序与持久化。
- `src/recent.ts`：近 3 天时间窗口与最近完成计数 / 筛选。
- `src/panel.tsx`：Orca 原生组件面板与本地视图。
- `src/panel.check.ts`：`orca plugin check` / `shot` 的虚构渲染场景。
- `src/*.test.ts(x)`：行为与界面回归测试。

## 许可与致谢

本项目沿用 MIT 许可证，参见 [LICENSE](./LICENSE)。原始版权归 `ahang008` 所有，当前维护与改编由 `yann-lu` 完成。感谢原作者提供的原始 Orca Review Board 项目。

---

# Session Center (English)

Session Center is a local-first Orca plugin (technical ID `review-board`) that turns parallel agent work into a focused inbox for running conversations, review requests, and recently completed history.

![Session Center cover](./docs/images/cover.png)

> **Attribution**: This project is adapted from [ahang008/orca-review-board](https://github.com/ahang008/orca-review-board) (MIT). Original copyright remains with the upstream author. The current version is maintained by [yann-lu](https://github.com/yann-lu) with redesigned UI, interactions, and packaging. Session Center is not an official Orca plugin and is not endorsed by the upstream author or Stably.

### Features

- **Inbox layout**: Local segmented tabs for All / Running / Needs Review / Recently Completed with counts, defaulting to All. Switching tabs only changes the local view and never mutates filters or persisted state.
- **Distinct regions**: Running uses a cool-toned task rail with a prominent running icon, elapsed-time column, and indented subtask rows; Needs Review uses warm emphasis, a clear section header, wider reply summary, strong primary action, and a separate decision warning; Recently Completed uses a compact timeline.
- **Manual or automatic follow**: Manual is the default. Switch modes from the toolbar gear; automatic mode applies to eligible main conversations currently running and newly entering Running, while respecting explicit unfollow or removal within the current run.
- **Main conversations and workers**: Derived worker sessions are summarized as indented running subtasks under their parent, not shown as standalone inbox rows.
- **Review queue**: Persisted until confirmed; supports full reply preview, inline follow-up, decision handling, confirm complete, and reopen.
- **Recently completed (72 hours)**: Defaults to all conversations completed within the last 72 hours, newest first, with no default 20-item cap. The standalone tab scrolls naturally with the panel instead of using a nested fixed-height scroller.
- **Always-visible Open**: Running, normal review, completed, and applicable archived rows show a text 「去查看」 button next to More, preserving target, availability, busy, and disabled semantics. Secondary and destructive actions stay behind More with confirmation.
- **Bot attribution**: Bot chats appear as independent main conversations with highlighted Bot attribution.
- **Local privacy**: No external network requests; only lightweight display snapshots are stored locally.

### Install

Requires Orca `>= 1.4.248` with `trusted-worker` execution. Orca will show the 6-capability consent prompt before enabling the background worker.

```bash
orca plugin install yann-lu/orca-session-center
orca plugin update yann-lu.review-board
```

Or use **Settings → Plugins → Install from GitHub** with `yann-lu/orca-session-center`.

Community listing: [https://orca.dev/plugins/yann-lu/orca-session-center](https://orca.dev/plugins/yann-lu/orca-session-center)

### Permissions and data

`storage:own`, `settings:own`, `agent:read`, `workspace:read`, `workspace:write`, and `notifications:show`.

The plugin runs entirely locally, uploads nothing, stores only display summaries in `review-store-v1`, and keeps the technical ID, command IDs, storage keys, and legacy data compatibility unchanged. The 72-hour window is a display-layer filter; older stored records are not deleted, and legacy records already evicted by earlier versions cannot be recovered.

### Development

```bash
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin release-entry .
```

### License

MIT. Original copyright © 2026 ahang008; modifications © 2026 yann-lu. See [LICENSE](./LICENSE).
