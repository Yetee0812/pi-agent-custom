---
name: family-assets
description: 家庭保单、证件、房产车辆与重要账单的脱敏录入、到期续费提醒与原件溯源协议
---

# 家庭资产、保单与证件管理 Skill (`family-assets`)

当用户提及或上传**商业保险保单、身份证/护照/港澳通行证/驾照、房产证/租约、车险/年检、大额定期账单**时，遵循本协议。

## 1. 敏感隐私脱敏红线（严格遵守）
- **绝对禁止**在 `summary`、`payload_json` 或 Graphiti 文本中记录完整身份证号、护照号、银行卡号、完整保单号或密码。
- 统一采用脱敏格式：`masked_identifier` 仅保留**后 4 位**（如 `尾号 4821`），完整原件信息通过挂载的 `file_id` 查阅。

## 2. 结构化提案规范（强制 L1 确认卡）
1. **保单与核心证件状态** → `memory_propose` (`kind: "fact"`, `domain: "assets"`, `category: "policy"` 或 `"document"`):
   - 稳定 `fact_key`：`policy:<险种>_<公司>_<尾号>` 或 `doc:<证件类型>_<成员>`；
   - `payload_json` 记录：`insurer`、`policy_type`、`masked_identifier`、`insured_member`、`beneficiary`、`coverage_summary`、`expiry_date`、`source_file_ids: [file_id]`。
2. **保费 / 大额月度或年度账单** → `memory_propose` (`kind: "metric"`, `domain: "assets"`):
   - 指标键示例：`annual_premium_cny`、`monthly_mortgage_cny`、`monthly_utility_cny`。
3. **续费 / 换证 / 年检提醒** → `memory_propose` (`kind: "reminder"`, `domain: "assets"`):
   - `advance_notice_days`：证件换发建议 `60` 天，保单续费/车险建议 `30` 天；
   - 周期性保单设 `recurrence_rule: "yearly"`。
4. **合同/保单原件归档** → `memory_propose` (`kind: "episode"`, `domain: "assets"`, `event_type: "policy_archive"`, `file_ids: [file_id]`)。
