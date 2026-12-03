![外部上下文流与定时驱动进入可复用智能体规则脚本，将只注入不唤醒的上下文暂存与按规则触发的自主 Followup 彻底分离](preview.svg)

向智能体提供 9 个工具：6 个 `wakeup_*` 工具（`wakeup_script_manage`、`wakeup_source_manage`、`wakeup_rule_put`、`wakeup_rule_list`、`wakeup_rule_control`、`wakeup_rule_test`）支持定时巡检、`turn_end` 续跑与通用前台 CLI 事件流（`ndjson` / `line`）；以及 3 个 `delegate_*` 工具（`delegate_spawn`、`delegate_send`、`delegate_manage`）支持跨 Harness（`pi` / `agy` / `dsh` / `custom`）持久化多轮子 Agent 委派与规则门控汇总。

脚本、流命令与被委派的子 Agent 均在本地宿主环境执行；可在插件配置中设置 `paused: true` 或在插件列表中停用插件，立即停止定时器、托管流与活跃子进程，且保留已持久化的规则、委派记录与脚本文件。
