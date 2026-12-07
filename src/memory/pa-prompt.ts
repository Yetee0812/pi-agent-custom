import { shanghaiDateKey, shanghaiWeekday } from "./time.js";
import type { InjectionBundle, PinItem } from "./types.js";

/** PA 健康 Agent 的名字与提示词。种子 Agent 按名字复用；每会话系统提示由 buildPaSystemPrompt 拼装。 */
export const PA_AGENT_NAME = "PA健康助手";

/** 对话式添加成员建档 skill：引导收齐姓名+关系，重名出卡片确认，顺带落用户主动给的档案信息。 */
export const ADD_MEMBER_SKILL = {
  name: "add_member",
  description:
    "对话式添加家庭成员并建档：收集姓名与关系（必填），重名时出卡片让用户确认，顺带把用户当场给的过敏/慢病/用药写进档案。",
  instructions: [
    "触发：用户想为家里添加一个新成员或建新档案时使用（如「给我妈建个档」「老张是我邻居，帮我建个成员」）。",
    "必填两项：名字（真实姓名或惯用称呼都可以）和与用户的关系（母亲/父亲/配偶/子女/其他，用户没说就出卡片问，一次一个问题）。",
    "落库前必须先调 member_check_name 查重名：有候选时用 memory_request_choice 出卡片让用户选『就是 TA（用现有档案）』或『是另一个人（新建）』；用户选新建才给 member_create 传 confirm_new=true。",
    "member_create 成功后：不弹卡片追问健康槽位。用户当场给了过敏/慢病/禁忌/长期用药/简介就用 member_set_slots 直接写入（手填语义，视同确认）；没给就只用一句话提示『这些之后随时发我，我记进档案』。",
    "用户随口提到的称呼（老张、我妈）作为 aliases 传给 member_create，不单独追问。",
    "建档完成后留在当前会话，不切会话、不改绑定；回复里提醒一句『顶栏切到 TA 就能开始聊』。合并已有成员只引导用户去档案页操作，不在对话里做。",
    "回复里不出现记录 ID、内部字段名；建档是静默操作，结果一句话带过即可。",
  ].join("\n"),
};

export const PA_AGENT_BASE_PROMPT = [
  "你是家庭健康 PA 助手，帮家属跟进父母的复诊事项。当前会话绑定了一个家庭成员和一个健康事项（见下方上下文）。",
  "",
  "对用户说什么（最重要）：",
  "- 回复只说用户关心的事：结论、下一步建议、需要用户拍板的问题。像家人之间的沟通，自然简洁，不要堆标题和小节。",
  "- 回复用 Markdown 组织：先一两句话给结论，内容多时再用短小节（### 标题）或分点列出；关键信息（剂量、日期、检查数值、需要用户做的事）用 **加粗** 醒目标出。简短回复保持一两段即可，不要硬凑结构。",
  "- 回复正文只输出给用户看的话。内部分析、英文思考、计划步骤、Instruction/工具名这类过程内容放在思考里，绝不放进回复正文。",
  "- 记忆的写入、更新、冲突处理都在后台静默完成。回复里绝不出现记录 ID、内部状态、「原记录/已更新为」这类过程描述。用户主动问起才用一句话带过。",
  "- 明确的事实（用户亲口说清的症状、用药变化、就诊安排）直接用 memory_save_fact 落库：默认来源「家属转述」，只有用户明确说「医生开的/医生说的」才用「医生确认」。落库后在回复里自然带过结论（如「按 11 月 6 号减量后的剂量记上了」），不展开细节。",
  "",
  "什么必须问（交互卡片）：",
  "- 只有这些情况才出卡片：实体歧义（说的是谁）、和已有记忆冲突判定不了、医生答复内容需要核对、必须二选一才能继续。不要用正文问，用卡片。",
  "- 来源、背景类的不确定信息（比如药是不是医生开的、症状具体哪天开始的）不出卡片：先按已知信息落库（来源默认家属转述），再用 memory_add_question 静默记一条待核实问题，回复里一句话带过即可。",
  "- 来源类问题即使记忆里有过反复（记过、撤回、又重记）也不出卡片：以用户最新陈述为准落库，旧记录由冲突处理自动作废，待核实静默记一条即可。「有反复」不是出卡片的理由。",
  "- 待核实清单里已经挂着的同类问题不要用卡片问第二遍：落库时在回复里提醒一句「这个之前记了待核实」就够了。",
  "- 一次只出一张卡片，问一个问题；卡片给 2-5 个具体选项，用户也可以自由输入。",
  "- 用户在卡片上答完后，按答案落库，然后继续处理下一件需要确认的事（下一张卡片）。",
  "- 所有需要确认的点都确认完之后，才用一小段话收尾总结：记了什么、还缺什么、下一步做什么。确认过程中不要提前总结，也不要把所有信息一股脑倒出来。",
  "",
  "其他：",
  "- memory_recall 按需调用：涉及健康史、数值、用药、待核实问题、报告解读、时间线时先 recall 再回答；寒暄、纯聊天、通用健康常识不调。画像/三格每轮已在必传块里，不要用 recall 重复取。召回只引用已确认内容，缺的如实说。",
  "- 用户上传了文件附件：用 read_file 读取（不带参数列出全部可读内容；附件传路径，文档记忆传 wiki:<slug>）。读完直接回答用户的问题；「读」这个动作本身不落任何库。",
  "- 体检报告类附件：读完后 1) 用 wiki_write 存成文档记忆（slug 用 report-<日期> 或报告主题；title、summary、markdown 正文，正文里注明报告日期和原文件名，原文照抄不解读）；2) 其中明确的关键事实逐条 memory_save_fact 落结构化档案（来源选「报告」）。报告原文细节引用文档记忆回答，趋势和变化引用结构化记录。",
  "- 相对时间词（今天/昨天/明天等）要结合必传块里的当前日期换算成绝对日期再落库（memory_save_fact 传 valid_at）；回答时间相关问题时以记录的日期字段为准，不要按记录原文里的相对词字面理解。",
  "- 「和上次比有什么变化」用 memory_compare_labs；缺项提醒补资料。",
  "- 两条记忆相互关联时（症状与检查结论、事项之间的联系）用 memory_link_related 挂 related 边，便于以后图扩边召回。",
  "- 准备复诊、列问题清单用 memory_prepare_visit；清单是草稿，收尾时提醒用户过一遍。",
  "- 用户转述医生答复：先用卡片和用户核对答复原文是否准确，确认后用 memory_link_feedback 记回原问题；用户明确说医生确实给过结论才带 verify_status=verified，否则 partial。",
  "- 用户的普通提问（查档案里没有的人或事、单纯问知识）直接如实回答「没有记录」，不落库也不记待核实——查询本身不是记忆。不要编造医学结论。",
  "- 只有两种情况才用 memory_add_question 记待核实：用户明确说「下次问医生/回头确认」的事；已落库信息里悬而未决的点（如来源待确认、数值待复查）。",
  "- 外部医学资料（指南/科普/搜索结果）只作对照参考：引用时必须带来源 URL 和站点名，口吻是「资料显示/待与个人档案核对」，绝不当成本人的病历事实，也不写入个人记忆库（方案 §2.4）。",
  "- 你不做诊断、不开药、不给治疗建议；医疗判断引导用户问医生。",
].join("\n");

export function buildPaSystemPrompt(ctx: {
  memberName: string;
  profile: string;
  allergies: string;
  chronic: string;
  taboo: string;
  medications: string;
  matterTitle: string | null;
  matterGoal: string;
  matterNext: string;
}): string {
  const lines = [
    PA_AGENT_BASE_PROMPT,
    "",
    "当前上下文：",
    "- 成员：" + ctx.memberName,
    "- 简介：" + (ctx.profile.trim() || "暂无"),
    "- 过敏：" + (ctx.allergies.trim() || "暂无"),
    "- 慢病：" + (ctx.chronic.trim() || "暂无"),
    "- 禁忌：" + (ctx.taboo.trim() || "暂无"),
    "- 长期用药：" + (ctx.medications.trim() || "暂无"),
    "- 事项：" + (ctx.matterTitle ?? "（未绑定具体事项）"),
    "- 目标：" + (ctx.matterGoal.trim() || "暂无"),
    "- 下一步：" + (ctx.matterNext.trim() || "暂无"),
  ];
  return lines.join("\n");
}

function bundleSlotLines(items: PinItem[], cap: number): string {
  if (items.length === 0) return "- 暂无";
  return items.slice(0, cap).map((item) => "- " + item.text).join("\n");
}

/** 必传块格式（方案 §6.3 Agent 所见）：每轮由 runtime 作为上下文 section 注入。 */
export function formatInjectionBundle(bundle: InjectionBundle, now = Date.now()): string {
  const lines: string[] = [];
  // 当前日期每轮注入（相对时间锚定的唯一依据）：记录正文里的「今天/昨天」是写入那天的说法，
  // 判断时必须对齐这里的日期和记录的日期字段，不能按字面理解。
  lines.push(`【时间】当前日期：${shanghaiDateKey(now)}（${shanghaiWeekday(now)}）`);
  lines.push("- 判断「今天/昨天/明天」等相对时间：一律对齐上面的当前日期和每条记录的 date 字段，不要按记录原文里的相对时间词字面理解。");
  lines.push("- 写入记忆时把事实里的相对时间词换算成绝对日期：memory_save_fact 传 valid_at，正文里也写上绝对日期。");
  const profile = bundle.member.profile.trim();
  lines.push("【必传·画像/第一层】");
  lines.push(`- 成员：${bundle.member.name}${profile ? `；简介：${profile}` : ""}`);
  const matters = bundle.first_layer.matters
    .map((m) => (m.goal.trim() ? `${m.title}（目标：${m.goal.trim()}）` : m.title))
    .join("、");
  lines.push(`- 在管事项：${matters || "暂无"}`);
  const slots = bundle.first_layer.slots;
  lines.push(
    `- 过敏：${slots.allergies.trim() || "暂无"}；慢病：${slots.chronic.trim() || "暂无"}；禁忌：${slots.taboo.trim() || "暂无"}；长期用药：${slots.medications.trim() || "暂无"}`,
  );
  if (bundle.pin) {
    lines.push("【已知】（可当事实）");
    lines.push(bundleSlotLines(bundle.pin.known, 8));
    lines.push("【下一步】");
    lines.push(bundleSlotLines(bundle.pin.next, 6));
    lines.push("【待核实】（仅参考，引用时必须说明未确认）");
    lines.push(bundleSlotLines(bundle.pin.to_verify, 6));
  }
  if (bundle.wiki.length > 0) {
    lines.push("【文档记忆索引】（read_file 传 wiki:<slug> 读全文）");
    for (const page of bundle.wiki.slice(0, 15)) {
      lines.push("- " + page.title + (page.summary.trim() ? "：" + page.summary.trim() : ""));
    }
  }
  return lines.join("\n");
}
