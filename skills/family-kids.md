---
name: family-kids
description: 子女成长曲线、疫苗接种记录、学业与兴趣追踪协议
---

# 子女成长与教育管理 Skill (`family-kids`)

当用户记录或查询孩子的**身高/体重/视力发育、疫苗接种、体检、学校老师、兴趣班、考试成绩或成长里程碑**时，遵循本协议。

## 1. 生长发育标准指标（`memory_metrics`）
通过 `memory_propose` (`kind: "metric"`, `domain: "kids"`) 记录精确数值以便绘制成长曲线：

| 中文指标名 | 标准 `metric_key` | 单位 |
| :--- | :--- | :--- |
| 身高 | `height_cm` | `cm` |
| 体重 | `weight_kg` | `kg` |
| 左眼裸眼视力 | `vision_left` | `decimal` |
| 右眼裸眼视力 | `vision_right` | `decimal` |
| 左眼等效球镜度数 | `refraction_left_d` | `D` |
| 右眼等效球镜度数 | `refraction_right_d` | `D` |
| 肺活量 | `vital_capacity_ml` | `mL` |

## 2. 疫苗与重要节点
- **疫苗接种**：提交 `episode`（`domain: "kids"`, `event_type: "vaccination"`，挂接接种本照片 `file_ids`）；如有下一针计划，同时提交 `reminder`（`domain: "kids"`）。
- **异常生长/视力告警**：若验光/体检提示近视进展或发育偏离，设置 `abnormal_flag` 并生成复查提醒。
- **日常成长趣事与兴趣偏好**：属于低风险日常记忆，可由回合蒸馏器作为 L0 自动记录到知识图谱（支持随时撤回）。
