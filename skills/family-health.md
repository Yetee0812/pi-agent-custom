---
name: family-health
description: 家庭医疗健康、化验单/病历图片解析、用药与过敏红线维护及就医前病史摘要协议
---

# 家庭医疗健康管理 Skill (`family-health`)

当用户讨论家庭成员的**症状、诊断、过敏史、处方/用药变更、体检报告、化验单图片/PDF 或准备就医**时，遵循本协议。

## 1. 回答前先查确定性记忆
- 在给出用药注意事项或健康建议前，务必先核对常驻 `family_context` 中的**过敏史、慢性病与当前在服药物**；
- 如需完整历史或趋势，调用 `memory_member_dossier`、`memory_metrics_query`、`memory_recall`。
- 若发现新药物与已有过敏史/慢病存在潜在禁忌或重复用药风险，优先在回复顶部醒目提示，并提醒用户以主治医生/药师意见为准。

## 2. 化验单 / 病历 / 处方多模态解析协议
当用户上传化验单、体检报告、门诊病历或药盒照片（附带 `file_id`）时：
1. 识别**就诊/检验日期**、**归属家庭成员**（若不明确则生成澄清问题）、**医院与科室**。
2. 将关键数值指标映射到标准 `metric_key`（见下表），连同 `ref_low`、`ref_high`、`unit`、`measured_at` 和 `file_id` 调用 `memory_propose` 提交为 `metric` 提案。
3. 将门诊诊断、检查结论、医嘱提交为 `episode`（`event_type: "medical_visit"` 或 `"checkup"`，挂接 `file_ids: [file_id]`）。
4. 若涉及**新过敏源、慢性病诊断、或药物/剂量变更**，务必提交 `fact` 提案（`domain: "health"`、`is_redline: true`），并使用稳定 `fact_key`（如 `allergy:penicillin`、`condition:hypertension`、`med:amlodipine`），让系统自动对比旧值生成 Diff 确认卡。
5. 若医嘱包含复查时间或换药节点，提交 `reminder` 提案（`domain: "health"`）。

## 3. 常见体检与化验指标标准 `metric_key` 映射表

| 中文指标名 | 标准 `metric_key` | 常见单位 | 常见参考范围 |
| :--- | :--- | :--- | :--- |
| 收缩压（高压） | `bp_systolic` | `mmHg` | `90 ~ 139` |
| 舒张压（低压） | `bp_diastolic` | `mmHg` | `60 ~ 89` |
| 心率 / 脉搏 | `heart_rate` | `bpm` | `60 ~ 100` |
| 空腹血糖 | `fasting_glucose` | `mmol/L` | `3.9 ~ 6.1` |
| 餐后 2 小时血糖 | `postprandial_glucose_2h` | `mmol/L` | `3.9 ~ 7.8` |
| 糖化血红蛋白 | `hba1c` | `%` | `4.0 ~ 6.0` |
| 总胆固醇 | `total_cholesterol` | `mmol/L` | `2.8 ~ 5.2` |
| 甘油三酯 | `triglycerides` | `mmol/L` | `0.4 ~ 1.7` |
| 低密度脂蛋白 | `ldl_c` | `mmol/L` | `0 ~ 3.4` |
| 高密度脂蛋白 | `hdl_c` | `mmol/L` | `1.0 ~ 2.0` |
| 尿酸 | `uric_acid` | `umol/L` | `150 ~ 420` |
| 促甲状腺激素 | `tsh` | `mIU/L` | `0.27 ~ 4.2` |
| 谷丙转氨酶 (ALT) | `alt` | `U/L` | `0 ~ 40` |
| 谷草转氨酶 (AST) | `ast` | `U/L` | `0 ~ 40` |
| 肌酐 | `creatinine` | `umol/L` | `44 ~ 106` |
| 血红蛋白 | `hemoglobin` | `g/L` | `115 ~ 175` |
| 体重 | `weight_kg` | `kg` | - |
| 体温 | `temperature_c` | `°C` | `36.0 ~ 37.3` |

## 4. 就医前病史与用药清单导出
当用户说“准备带某某去医院”“导出某某的病史/用药清单”时，调用 `memory_export_markdown(member=..., format="medical_brief")` 并展示清晰摘要与下载路径。
