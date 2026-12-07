---
name: family-home
description: 家居设备型号、保修卡/发票归档、滤芯耗材与定期维护提醒协议
---

# 家居设备与维护管理 Skill (`family-home`)

当用户记录或询问**家用电器（净水器、空调、新风、洗碗机、热水器、扫地机等）型号、保修期、耗材滤芯型号、维修记录或物业/师傅联络**时，遵循本协议。

## 1. 维护提醒标准化（`memory_reminders`）
提交 `memory_propose` (`kind: "reminder"`, `domain: "home"`)：
- 净水器前置/RO 滤芯更换：`recurrence_rule: "every_180d"` 或 `"yearly"`，在 `notes` 中写明滤芯型号与购买渠道；
- 空调清洗 / 新风滤网更换：`recurrence_rule: "every_90d"` 或 `"every_180d"`；
- 整机/核心部件保修到期前提醒：设置 `due_at` 为质保截止日，`advance_notice_days: 30`。

## 2. 发票 / 保修卡 / 维修单归档
- 上传设备发票、铭牌照片或保修卡时，提交 `episode`（`domain: "home"`, `event_type: "maintenance"` 或 `"purchase"`，关联 `file_ids: [file_id]`），并在 `detail` 中记录 `brand_model`、`room`、`warranty_until`、`consumable_model`。
- 设备日常使用备注或维修师傅信息等开放域细节交给知识图谱自然归档。
