/**
 * 领域实体别名种子（药物商品名/俗称 → 通用名，病症口语 → 规范名）。
 * 启动时 INSERT OR IGNORE 灌入 mem_entity_aliases；LLM 写入时学习的新别名同表追加。
 * 数据只覆盖高频常见项，不在种子里的靠 LLM 归一器现场学习。
 */
import type { HealthStore } from "./health-store.js";

export type SeedAlias = { kind: "drug" | "condition"; alias: string; canonical: string };

export const SEED_ENTITY_ALIASES: SeedAlias[] = [
  // 降压药
  { kind: "drug", alias: "络活喜", canonical: "苯磺酸氨氯地平" },
  { kind: "drug", alias: "安内真", canonical: "苯磺酸氨氯地平" },
  { kind: "drug", alias: "施慧达", canonical: "苯磺酸左旋氨氯地平" },
  { kind: "drug", alias: "拜新同", canonical: "硝苯地平控释片" },
  { kind: "drug", alias: "伲福达", canonical: "硝苯地平缓释片" },
  { kind: "drug", alias: "波依定", canonical: "非洛地平" },
  { kind: "drug", alias: "代文", canonical: "缬沙坦" },
  { kind: "drug", alias: "科素亚", canonical: "氯沙坦" },
  { kind: "drug", alias: "安博维", canonical: "厄贝沙坦" },
  { kind: "drug", alias: "倍他乐克", canonical: "美托洛尔" },
  { kind: "drug", alias: "蒙诺", canonical: "福辛普利" },
  { kind: "drug", alias: "开博通", canonical: "卡托普利" },
  { kind: "drug", alias: "寿比山", canonical: "吲达帕胺" },
  { kind: "drug", alias: "降压0号", canonical: "复方利血平氨苯蝶啶" },
  // 心血管类
  { kind: "drug", alias: "拜阿司匹林", canonical: "阿司匹林肠溶片" },
  { kind: "drug", alias: "立普妥", canonical: "阿托伐他汀" },
  { kind: "drug", alias: "舒降之", canonical: "辛伐他汀" },
  { kind: "drug", alias: "可定", canonical: "瑞舒伐他汀" },
  { kind: "drug", alias: "消心痛", canonical: "硝酸异山梨酯" },
  { kind: "drug", alias: "依姆多", canonical: "单硝酸异山梨酯" },
  { kind: "drug", alias: "复方丹参滴丸", canonical: "复方丹参滴丸" },
  { kind: "drug", alias: "速效救心丸", canonical: "速效救心丸" },
  // 内分泌/代谢类
  { kind: "drug", alias: "格华止", canonical: "二甲双胍" },
  { kind: "drug", alias: "拜唐苹", canonical: "阿卡波糖" },
  { kind: "drug", alias: "卡博平", canonical: "阿卡波糖" },
  { kind: "drug", alias: "优甲乐", canonical: "左甲状腺素钠" },
  { kind: "drug", alias: "文迪雅", canonical: "罗格列酮" },
  // 镇痛/感冒类
  { kind: "drug", alias: "芬必得", canonical: "布洛芬缓释胶囊" },
  { kind: "drug", alias: "泰诺", canonical: "对乙酰氨基酚" },
  { kind: "drug", alias: "必理通", canonical: "对乙酰氨基酚" },
  { kind: "drug", alias: "散利痛", canonical: "复方对乙酰氨基酚" },
  // 骨/钙类
  { kind: "drug", alias: "钙尔奇", canonical: "碳酸钙D3" },
  { kind: "drug", alias: "罗盖全", canonical: "骨化三醇" },
  { kind: "drug", alias: "福善美", canonical: "阿仑膦酸钠" },
  // 病症口语 → 规范名
  { kind: "condition", alias: "血压高", canonical: "高血压" },
  { kind: "condition", alias: "血压偏高", canonical: "高血压" },
  { kind: "condition", alias: "消渴", canonical: "糖尿病" },
  { kind: "condition", alias: "血糖高", canonical: "糖尿病" },
  { kind: "condition", alias: "血脂高", canonical: "高脂血症" },
  { kind: "condition", alias: "高血脂", canonical: "高脂血症" },
  { kind: "condition", alias: "中风", canonical: "脑卒中" },
  { kind: "condition", alias: "脑梗", canonical: "脑梗死" },
  { kind: "condition", alias: "心梗", canonical: "心肌梗死" },
  { kind: "condition", alias: "房颤", canonical: "心房颤动" },
  { kind: "condition", alias: "老慢支", canonical: "慢性支气管炎" },
  { kind: "condition", alias: "类风湿", canonical: "类风湿关节炎" },
  { kind: "condition", alias: "骨刺", canonical: "骨质增生" },
];

/** 启动时灌种子（幂等）；失败不影响启动。 */
export async function seedEntityAliases(store: HealthStore): Promise<void> {
  for (const item of SEED_ENTITY_ALIASES) {
    try {
      await store.insertEntityAliasIfMissing(item.kind, item.alias, item.canonical);
    } catch {
      // 单条失败跳过，种子不追求全部成功。
    }
  }
}
