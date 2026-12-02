![外部上下文流与定时驱动进入可复用智能体规则脚本，将只注入不唤醒的上下文暂存与按规则触发的自主 Followup 彻底分离](preview.svg)

向智能体提供 6 个工具（`wakeup_script_manage`、`wakeup_source_manage`、`wakeup_rule_put`、`wakeup_rule_list`、`wakeup_rule_control`、`wakeup_rule_test`），支持定时巡检（`interval` / `cron` / `once`）、动态调度、`turn_end` 续跑以及通用前台 CLI 事件流（`ndjson` / `line`）。

脚本与流命令在本地宿主环境执行；可在插件配置中设置 `paused: true` 或在插件列表中停用插件，立即停止定时器与托管流进程且保留已持久化的规则与脚本文件。
