 import { useCallback, useEffect, useRef, useState } from "react";
import { healthApi, type ChatAttachment } from "../../api/health";
 import { connectSessionSSE, type SSEFrame } from "../../api/sse";

 export type ToolTrace = {
   toolUseId: string;
   name: string;
   status: "running" | "done" | "error";
   input: string;
   output: string;
 };

/** 回合内的过程步骤：思考片段与工具调用按真实事件顺序排列。 */
export type TurnStep =
  | { kind: "thinking"; id: string; text: string }
  | { kind: "tool"; id: string; trace: ToolTrace };

/** 一轮助手回复：过程步骤按发生顺序保存，答复单独存。 */
 export type AssistantTurn = {
   id: string;
  steps: TurnStep[];
   answer: string;
   live: boolean;
 };

 export type ChatEntry =
  | { kind: "user"; id: string; text: string; files?: string[] }
   | { kind: "turn"; id: string; turn: AssistantTurn };

 export type ChoiceCard = {
   toolUseId: string;
   question: string;
   options: string[];
   context: string;
 };

 type ChatStatus = "connecting" | "connected" | "reconnecting" | "disconnected";

 const OUTPUT_PREVIEW_LIMIT = 400;
 const INPUT_PREVIEW_LIMIT = 160;

 /** 工具名 → 用户能看懂的动作。 */
 const TOOL_LABELS: Record<string, string> = {
   memory_recall: "查记忆",
   memory_save_fact: "写入记忆",
   memory_compare_labs: "对比检查指标",
   memory_add_question: "记待核实",
   memory_prepare_visit: "准备复诊清单",
   memory_link_related: "关联记忆",
   memory_link_feedback: "记录医生答复",
  memory_request_choice: "请你确认",
   member_check_name: "查重名",
   member_create: "创建成员",
   member_set_slots: "完善档案",
 };

 export function toolLabel(name: string): string {
   return TOOL_LABELS[name] ?? name;
 }

 function frameSeq(frame: SSEFrame): number {
   const data = frame.data as Record<string, unknown> | undefined;
   const seq = data?.seq;
   return typeof seq === "number" ? seq : Number(seq ?? 0);
 }

 function framePayload(frame: SSEFrame): Record<string, unknown> {
   const data = frame.data as Record<string, unknown> | undefined;
   const payload = data?.payload;
   return (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
 }

 function persistedType(frame: SSEFrame): string {
   const data = frame.data as Record<string, unknown> | undefined;
   return typeof data?.type === "string" ? data.type : frame.event;
 }

 function preview(text: string): string {
   return text.length > OUTPUT_PREVIEW_LIMIT ? text.slice(0, OUTPUT_PREVIEW_LIMIT) + "…" : text;
 }

 /** 工具输入只留一行摘要，不倒原始 JSON。 */
 function compactInput(value: unknown): string {
   if (!value || typeof value !== "object") return "";
   try {
     return JSON.stringify(value).replace(/\s+/g, " ").slice(0, INPUT_PREVIEW_LIMIT);
   } catch {
     return "";
   }
 }

 /**
  * 健康页对话：pi-agent session + SSE 流式回包。会话由页面管理（列表选择/新建），
  * 轨迹按持久化事件回放并聚合成「用户消息 → 助手回合」：同一回合内的思考、工具、
  * 流式正文合并进一个 turn（StrictMode 下 setState 更新必须纯净，ID 全部在回调里先算好）。
  */
 export function useAgentChat(sessionId: string | null, onSettled: () => void) {
   const [entries, setEntries] = useState<ChatEntry[]>([]);
   const [streaming, setStreaming] = useState("");
   const [activity, setActivity] = useState<string | null>(null);
   const [card, setCard] = useState<ChoiceCard | null>(null);
   const [status, setStatus] = useState<ChatStatus>("connecting");
   const [sending, setSending] = useState(false);
   const [error, setError] = useState<string | null>(null);

   const streamingRef = useRef("");
   const maxSeqRef = useRef(0);
   const liveIdRef = useRef(0);
   const onSettledRef = useRef(onSettled);
   onSettledRef.current = onSettled;

   useEffect(() => {
     setEntries([]);
     setStreaming("");
     setActivity(null);
     setCard(null);
     setError(null);
     if (!sessionId) return;
     maxSeqRef.current = 0;
     streamingRef.current = "";
     const dispose = connectSessionSSE({
       sessionId,
       getAfterSeq: () => maxSeqRef.current,
       onStatusChange: (s) => setStatus(s),
       onFrame: (frame) => {
         const seq = frameSeq(frame);
         const ephemeral = seq === 0;
         const type = persistedType(frame);
         if (!ephemeral && seq > maxSeqRef.current) maxSeqRef.current = seq;

         // ---- 流式增量（不落库）：思考只提示，正文累积，工具输出提示 ----
         if (frame.event === "agent.message_delta" || type === "agent.message_delta") {
           const delta = String(framePayload(frame).delta ?? "");
           if (delta) {
             const turnId = "t-live-" + String(++liveIdRef.current);
             streamingRef.current += delta;
             setStreaming(streamingRef.current);
             setActivity(null);
             // 确保流式文字所在回合存在（正文长在回合卡里，不再单独飘一张卡）
             setEntries((prev) => {
               const last = prev[prev.length - 1];
               if (last && last.kind === "turn" && last.turn.live) return prev;
              return [...prev, { kind: "turn", id: turnId, turn: { id: turnId, steps: [], answer: "", live: true } }];
             });
           }
           return;
         }
         if (frame.event === "agent.thinking_delta" || type === "agent.thinking_delta") {
           setActivity("思考中…");
           return;
         }
         if (frame.event === "agent.tool_output_delta" || type === "agent.tool_output_delta") {
           const name = String(framePayload(frame).name ?? "");
           setActivity(name ? toolLabel(name) + " 中…" : "工具执行中…");
           return;
         }
         if (ephemeral) return;

         // ---- 持久化事件回放 ----
         const payload = framePayload(frame);
         if (type === "user.message") {
           const content = typeof payload.content === "string" ? payload.content : "";
          const files = Array.isArray(payload.attachment_names)
            ? payload.attachment_names.filter((x): x is string => typeof x === "string")
            : [];
          if (content || files.length > 0) {
             const userId = "u-" + (seq > 0 ? String(seq) : "live-" + String(++liveIdRef.current));
            setEntries((prev) => [
              ...prev,
              { kind: "user", id: userId, text: content, ...(files.length > 0 ? { files } : {}) },
            ]);
           }
           return;
         }
         if (type === "agent.thinking") {
           const thinking = typeof payload.thinking === "string" ? payload.thinking : "";
           if (thinking) {
             setActivity(null);
             const turnId = "t-" + String(seq);
            const stepId = "th-" + String(seq);
             setEntries((prev) => {
               const last = prev[prev.length - 1];
               if (last && last.kind === "turn") {
                const steps = last.turn.steps;
                const lastStep = steps[steps.length - 1];
                const nextSteps = lastStep && lastStep.kind === "thinking"
                  ? [...steps.slice(0, -1), { kind: "thinking" as const, id: lastStep.id, text: lastStep.text + "\n\n" + thinking }]
                  : [...steps, { kind: "thinking" as const, id: stepId, text: thinking }];
                return [...prev.slice(0, -1), { ...last, turn: { ...last.turn, steps: nextSteps } }];
               }
              return [...prev, { kind: "turn", id: turnId, turn: { id: turnId, steps: [{ kind: "thinking", id: stepId, text: thinking }], answer: "", live: true } }];
             });
           }
           return;
         }
         if (type === "agent.tool_use") {
           setActivity(null);
           const trace: ToolTrace = {
             toolUseId: String(payload.tool_use_id ?? ""),
             name: String(payload.name ?? "工具"),
             status: "running",
             input: compactInput(payload.input),
             output: "",
           };
           const turnId = "t-" + String(seq);
          const stepId = trace.toolUseId || "tool-" + String(seq);
           setEntries((prev) => {
             const last = prev[prev.length - 1];
             if (last && last.kind === "turn") {
              return [...prev.slice(0, -1), { ...last, turn: { ...last.turn, steps: [...last.turn.steps, { kind: "tool" as const, id: stepId, trace }] } }];
             }
            return [...prev, { kind: "turn", id: turnId, turn: { id: turnId, steps: [{ kind: "tool", id: stepId, trace }], answer: "", live: true } }];
           });
           return;
         }
         if (type === "agent.tool_result") {
           const toolUseId = String(payload.tool_use_id ?? "");
           const output = typeof payload.content === "string" ? payload.content : "";
           const isError = payload.is_error === true;
           setCard((prev) => (prev && prev.toolUseId === toolUseId ? null : prev));
           setEntries((prev) =>
             prev.map((entry) => {
               if (entry.kind !== "turn") return entry;
              const steps = entry.turn.steps.map((step) =>
                step.kind === "tool" && step.trace.toolUseId === toolUseId
                  ? { ...step, trace: { ...step.trace, status: isError ? ("error" as const) : ("done" as const), output: preview(output) } }
                  : step,
               );
              return { ...entry, turn: { ...entry.turn, steps } };
             }),
           );
           return;
         }
         if (type === "user.custom_tool_result") {
           const toolUseId = String(payload.tool_use_id ?? "");
           setCard((prev) => (prev && prev.toolUseId === toolUseId ? null : prev));
           return;
         }
         if (type === "session.error") {
           const message = String(framePayload(frame).message ?? "未知错误");
           setError("模型调用失败：" + message + "。请重新发送这条消息。");
           return;
         }
         if (type === "agent.message") {
           const content =
             typeof payload.content === "string" ? payload.content : String(payload.text ?? "");
           streamingRef.current = "";
           setStreaming("");
           setActivity(null);
           if (content) {
             const turnId = "t-" + String(seq);
             setEntries((prev) => {
               const last = prev[prev.length - 1];
               if (last && last.kind === "turn") {
                 return [...prev.slice(0, -1), { ...last, turn: { ...last.turn, answer: content, live: false } }];
               }
            return [...prev, { kind: "turn", id: turnId, turn: { id: turnId, steps: [], answer: content, live: false } }];
             });
           }
           return;
         }
         if (type === "agent.custom_tool_use") {
           const input = (payload.input && typeof payload.input === "object"
             ? payload.input
             : {}) as Record<string, unknown>;
           const options = Array.isArray(input.options) ? input.options.map(String) : [];
           setCard({
             toolUseId: String(payload.tool_use_id ?? ""),
             question: String(input.question ?? "请选择"),
             options,
             context: String(input.context ?? ""),
           });
           return;
         }
         if (type === "session.status_idle") {
           if (streamingRef.current) {
             const text = streamingRef.current;
             streamingRef.current = "";
             setStreaming("");
             setEntries((prev) => {
               const last = prev[prev.length - 1];
               if (last && last.kind === "turn") {
                 return [...prev.slice(0, -1), { ...last, turn: { ...last.turn, answer: text, live: false } }];
               }
               const turnId = "t-idle-" + String(++liveIdRef.current);
              return [...prev, { kind: "turn", id: turnId, turn: { id: turnId, steps: [], answer: text, live: false } }];
             });
           }
           setActivity(null);
           onSettledRef.current();
           return;
         }
       },
     });
     return () => {
       dispose();
     };
   }, [sessionId]);

   const send = useCallback(
    async (content: string, attachments?: ChatAttachment[]) => {
      const trimmed = content.trim();
      if (!sessionId || (!trimmed && !(attachments && attachments.length > 0))) return;
       setSending(true);
       setError(null);
       try {
        await healthApi.sendAgentMessage(sessionId, trimmed, attachments);
       } catch (err) {
         setError(err instanceof Error ? err.message : "发送失败");
       } finally {
         setSending(false);
       }
     },
     [sessionId],
   );

   const resolveChoice = useCallback(
     async (answer: string) => {
      if (!sessionId || !card) return;
       setCard(null);
       setEntries((prev) => [...prev, { kind: "user", id: "u-card-" + String(++liveIdRef.current), text: answer }]);
       try {
         await healthApi.resolveAgentCard(sessionId, card.toolUseId, answer);
       } catch (err) {
         setError(err instanceof Error ? err.message : "回答提交失败");
       }
     },
     [sessionId, card],
   );

   return { entries, streaming, activity, card, status, sending, error, send, resolveChoice };
 }
