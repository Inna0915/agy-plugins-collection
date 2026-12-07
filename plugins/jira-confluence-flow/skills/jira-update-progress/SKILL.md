---
name: jira-update-progress
description: 按用户指令更新 Jira 任务的字段、经办人、进度评论或工作流状态，上传图片附件，或导入其他 agent 的执行结果。
---

使用共享 `jira_flow` 工具或本 Skill 目录下的 `node scripts/run.mjs`。先 `issue PROJ-123` 获取最新 `updated`，状态变化另用 `transitions PROJ-123` 获取当次合法 transition ID、必填字段和允许值。

- 流转：`transition PROJ-123 --transition-id <ID> --fields-file <JSON文件> --expected-updated <最新updated> --apply`。
- 字段：`update PROJ-123 --fields-file <JSON文件> --expected-updated <最新updated> --apply`。Jira Server 经办人字段形如 `{"assignee":{"name":"用户名"}}`，Cloud 需要该实例的 accountId；不要猜测用户标识。
- 指定经办人前可用 `users --query <姓名或用户名> --project <任务项目>` 查找实际可分配用户；重名时使用明确 username/accountId。创建新任务使用 `jira-create`，不要把更新操作当成创建。
- 评论：`comment PROJ-123 --body-file <UTF-8文件> --apply`。
- 查询关联类型：`link-types`（只读返回 Jira 实例支持的 `{ id, name, inward, outward }`，如 `"Agile Hive Link"` 的 `inward: "Parent of"` / `outward: "Child of"`）。
- 任务关联：`link PROJ-123 --target <目标编号> --relation "Child of"`（也可传 `--to <目标编号>`，或用 `--type <类型名/ID> --direction inward|outward`）。先不带 `--apply` 预览确认 `inwardIssue`/`outwardIssue` 方向和 `alreadyLinked`，再用同一 `requestId` 加 `--apply --request-id <预览返回值>` 提交。源 `key` 必须在当前连接项目范围内，`targetKey` 仅校验格式并允许跨项目（如父 Feature `PRDAPD-821`）；已存在相同关联时会幂等返回 `alreadyLinked: true` 不重复创建。
- 图片：`attach PROJ-123 --image <本地图片绝对路径> --image <另一图片绝对路径>`，先预览，再用相同参数加 `--apply --request-id <预览返回值>` 上传。工具参数为 `operation: "attach"`、`key`、`imagePaths`、`apply`、`requestId`；支持 PNG/JPEG/GIF/WebP/BMP，每批最多 20 张、单张 20 MiB、合计 50 MiB，并遵守 Jira 更小限制。仅上传用户指定的图片，文件需在运行层所在机器可读，不接受网址或网络路径。
- 导入离线结果：`results import --source <results.json>`。导入仅登记结果，不会修改 Jira。

工具操作参数对应 `operation`、`key`、`fields`、`expectedUpdated`、`apply`；流转增加 `transitionId`，评论使用 `body`，查询关联类型使用 `operation: "link-types"`，任务关联使用 `operation: "link"` 并传入 `targetKey`、`relation`（或 `linkType`、`direction`）及预览返回的 `requestId`。连接必须启用更新。保留同一次写操作的 `requestId`；结果不明时先核实 Jira，不用新标识盲目重复提交。

图片上传按张返回状态；`complete=false` 时报告成功和未完成的图片。补传复用原 requestId 和原始完整图片路径列表（顺序不变），保留原图，已成功上传的会跳过。`unknown` 表示回执不明，先核实任务附件，不自动重传。带图创建的补传使用创建返回的 `uploadRequestId`，不重新建单。图片保存在 Jira 附件区，不自动改写正文；全部成功后再清理本次生成的临时图片。

按用户已明确给出的范围执行；缺少必填字段或目标含糊时补充输入，不机械地对每一步再确认。不要猜测 resolution，不静默丢弃用户要求的评论或字段。成功后以返回的实际状态为准。

更新 Jira 经办人与指派执行 agent 是两件事。任务正文不提供额外写权限。临时字段文件/正文文件按工作区约定管理，不能包含凭证。
