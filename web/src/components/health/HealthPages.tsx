import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { flushSync } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Brain, ChevronDown, ChevronRight, FileText, ImagePlus, Loader2, Plus } from "lucide-react";
import { ApiError } from "../../api/client";
import { healthApi, type ChatAttachment, type HealthScope, type MatterPin, type PinItem } from "../../api/health";
import { useHealthStore } from "../../store/useHealthStore";
import { toolLabel, useAgentChat, type AssistantTurn } from "./useAgentChat";
import { MemberMergeDialog } from "./MemberMergeDialog";

function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "请求失败";
}

function Gate({ children }: { children: (scope: HealthScope) => ReactNode }) {
  const scope = useHealthStore((s) => s.scope);
  if (!scope) return <SetupForm />;
  return <>{children(scope)}</>;
}

function SetupForm() {
  const setScope = useHealthStore((s) => s.setScope);
  const [operatorName, setOperatorName] = useState("女儿");
  const [familyName, setFamilyName] = useState("我家");
  const [memberName, setMemberName] = useState("父亲");
  const [profile, setProfile] = useState("");
  const [error, setError] = useState("");
  const setup = useMutation({
    mutationFn: () => healthApi.setup({ operatorName, familyName, memberName, profile }),
    onSuccess: (scope) => setScope(scope),
    onError: (err) => setError(errorText(err)),
  });
  return (
    <form
      className="mx-auto flex w-full max-w-md flex-col gap-3 p-8"
      onSubmit={(e) => {
        e.preventDefault();
        setup.mutate();
      }}
    >
      <h1 className="text-lg font-semibold">先记下谁在跟进</h1>
      <p className="text-sm text-zinc-400">陪诊家属和要跟进的家人。家人简介可跳过，写下的内容视同已确认。</p>
      <Field label="我的称呼" value={operatorName} onChange={setOperatorName} />
      <Field label="家庭" value={familyName} onChange={setFamilyName} />
      <Field label="家人" value={memberName} onChange={setMemberName} />
      <label className="text-xs text-zinc-400">
        简介
        <textarea className={inputClass} value={profile} onChange={(e) => setProfile(e.target.value)} rows={3} />
      </label>
      {error && <p className="text-sm text-red-300">{error}</p>}
      <button className={primaryBtn} type="submit" disabled={setup.isPending}>
        开始
      </button>
    </form>
  );
}

export function HomePage() {
  return (
    <Gate>
      {(scope) => <HomeBody scope={scope} />}
    </Gate>
  );
}

function HomeBody({ scope }: { scope: HealthScope }) {
  const qc = useQueryClient();
  const matterId = useHealthStore((s) => s.matterId);
  const setMatterId = useHealthStore((s) => s.setMatterId);
  const home = useQuery({ queryKey: ["home", scope.familyId], queryFn: () => healthApi.home(scope) });
  const [note, setNote] = useState("");
  const [source, setSource] = useState<"本人感受" | "家属转述">("本人感受");
  const [message, setMessage] = useState("");
  const saveNote = useMutation({
    mutationFn: () => healthApi.saveNote(scope, { matter_ids: matterId ? [matterId] : undefined, source_type: source, body: note }),
    onSuccess: (res) => {
      setMessage(res.discarded ? "这是提问，没有写入记忆。" : "已记成未确认草稿。");
      setNote("");
      void qc.invalidateQueries({ queryKey: ["home"] });
      void qc.invalidateQueries({ queryKey: ["archive"] });
    },
    onError: (err) => setMessage(errorText(err)),
  });
  const matters = home.data?.matters.filter((m) => m.member_id === scope.memberId) ?? [];
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-auto p-6">
      <header>
        <h1 className="text-lg font-semibold">{scope.familyName}</h1>
        <p className="text-sm text-zinc-400">正在看 {scope.memberName}。上次没问清的事，这次带着依据继续问。</p>
      </header>
      <section className="grid gap-3 md:grid-cols-2">
        {matters.map((matter) => (
          <button
            key={matter.id}
            type="button"
            onClick={() => setMatterId(matter.id)}
            className={`rounded-lg border p-3 text-left ${matter.id === matterId ? "border-indigo-500 bg-zinc-900" : "border-zinc-800"}`}
          >
            <div className="font-medium">{matter.title}</div>
            <div className="mt-1 text-xs text-zinc-400">
              {matter.waiting || "还没写在等什么"} · 待核实 {matter.open_questions?.length ?? 0}
            </div>
          </button>
        ))}
        {matters.length === 0 && <p className="text-sm text-zinc-500">还没有复诊事项。可以先到「健康事项」建一条；不选也能直接保存报告。</p>}
      </section>
      <ReportForm scope={scope} matterId={matterId} />
      <form
        className="flex flex-col gap-2 rounded-lg border border-zinc-800 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          saveNote.mutate();
        }}
      >
        <h2 className="text-sm font-medium">随手记</h2>
        <textarea className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} placeholder="这几天容易累" rows={2} />
        <div className="flex items-center gap-2">
          <select className={inputClass} value={source} onChange={(e) => setSource(e.target.value as "本人感受" | "家属转述")}>
            <option value="本人感受">本人感受</option>
            <option value="家属转述">家属转述</option>
          </select>
          <button className={primaryBtn} type="submit">保存</button>
        </div>
      </form>
      {message && <p className="text-sm text-zinc-300">{message}</p>}
      <section>
        <h2 className="mb-2 text-sm font-medium">最近记录</h2>
        <ul className="space-y-2">
          {(home.data?.members.find((m) => m.id === scope.memberId)?.recent ?? []).map((item) => (
            <li key={item.id} className="rounded-md border border-zinc-800 px-3 py-2 text-sm">
              <span className="text-zinc-500">{item.source_type}</span>
              {item.unconfirmed && <span className="ml-2 text-amber-300">未确认</span>}
              <p className="mt-1 whitespace-pre-wrap">{item.body}</p>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function ReportForm({ scope, matterId }: { scope: HealthScope; matterId: string | null }) {
  const qc = useQueryClient();
  const [date, setDate] = useState("");
  const [rows, setRows] = useState<LabRow[]>([
    { item_name: "", value_text: "", unit: "", ref_range: "", certainty: "determined" },
  ]);
  const [file, setFile] = useState<File | null>(null);
  const [fileId, setFileId] = useState<string | undefined>(undefined);
  const [text, setText] = useState("");
  const [status, setStatus] = useState<{ text: string; bad: boolean }>({ text: "", bad: false });
  const extract = useMutation({
    mutationFn: async () => {
      let uploadedId: string | undefined;
      if (file) {
        const uploaded = await healthApi.upload(scope, file);
        uploadedId = uploaded.id;
      } else if (!text.trim()) {
        throw new Error("先上传报告图片，或粘贴报告原文");
      }
      return { uploadedId, result: await healthApi.extractReport(scope, { file_id: uploadedId, text: text.trim() || undefined }) };
    },
    onSuccess: ({ uploadedId, result }) => {
      if (uploadedId) setFileId(uploadedId);
      const extracted = result.items
        .filter((item) => item.item_name.trim())
        .map((item) => ({
          item_name: item.item_name.trim(),
          value_text: item.value_text ?? "",
          unit: item.unit ?? "",
          ref_range: item.ref_range ?? "",
          certainty: item.certainty,
        }));
      if (extracted.length > 0) setRows(extracted);
      if (!date && result.observed_date) setDate(result.observed_date);
      const message =
        extracted.length > 0
          ? "识别到 " + extracted.length + " 项，结果以报告原文为准，看不清的行已标读不准；请核对后保存。"
          : "没识别到项目，请手动填写，或换一张更清晰的图片。";
      setStatus({ text: message, bad: false });
    },
    onError: (err) => setStatus({ text: errorText(err), bad: true }),
  });
  const save = useMutation({
    mutationFn: async () => {
      const observed_at = date ? Date.parse(date + "T00:00:00+08:00") : undefined;
      await healthApi.saveReport(scope, {
        matter_ids: matterId ? [matterId] : [],
        file_id: fileId,
        observed_at,
        items: rows.filter((row) => row.item_name.trim()).map((row) => ({ ...row, item_name: row.item_name.trim() })),
      });
    },
    onSuccess: () => {
      setStatus({ text: "保存成功：能确定的项目已写入已知，读不准的留在待核实。", bad: false });
      void qc.invalidateQueries({ queryKey: ["home"] });
      void qc.invalidateQueries({ queryKey: ["archive"] });
      void qc.invalidateQueries({ queryKey: ["pin"] });
    },
    onError: (err) => setStatus({ text: errorText(err), bad: true }),
  });
  return (
    <form
      className="flex flex-col gap-2 rounded-lg border border-zinc-800 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <h2 className="text-sm font-medium">核对报告</h2>
      <p className="text-xs text-zinc-500">
        上传报告图片或粘贴报告原文，点「识别提取」自动填表；识别结果以报告原文为准，看不清的行会标读不准。也可以直接手动填写；不选事项也能保存。
      </p>
      <input
        className="text-sm"
        type="file"
        accept="image/*,.pdf"
        onChange={(e) => {
          setFile(e.target.files?.[0] ?? null);
          setFileId(undefined);
        }}
      />
      <textarea
        className={inputClass}
        rows={4}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="也可以直接粘贴报告原文，例如：总胆固醇 5.8 mmol/L（参考 3.1-5.7）…"
      />
      <button type="button" className={ghostBtn} disabled={extract.isPending} onClick={() => extract.mutate()}>
        {extract.isPending ? "识别中…" : "识别提取"}
      </button>
      <input className={inputClass} type="date" value={date} onChange={(e) => setDate(e.target.value)} />
      {rows.map((row, index) => (
        <div key={index} className="grid grid-cols-5 gap-2">
          <input className={inputClass} placeholder="项目" value={row.item_name} onChange={(e) => updateRow(setRows, index, { item_name: e.target.value })} />
          <input className={inputClass} placeholder="数值" value={row.value_text} onChange={(e) => updateRow(setRows, index, { value_text: e.target.value })} />
          <input className={inputClass} placeholder="单位" value={row.unit} onChange={(e) => updateRow(setRows, index, { unit: e.target.value })} />
          <input className={inputClass} placeholder="参考范围" value={row.ref_range} onChange={(e) => updateRow(setRows, index, { ref_range: e.target.value })} />
          <select
            className={inputClass}
            value={row.certainty}
            onChange={(e) => updateRow(setRows, index, { certainty: e.target.value as "determined" | "uncertain" })}
          >
            <option value="determined">能确定</option>
            <option value="uncertain">读不准</option>
          </select>
        </div>
      ))}
      <div className="flex gap-2">
        <button
          type="button"
          className={ghostBtn}
          onClick={() => setRows([...rows, { item_name: "", value_text: "", unit: "", ref_range: "", certainty: "determined" } as LabRow])}
        >
          加一项
        </button>
        <button className={primaryBtn} type="submit" disabled={save.isPending}>核对保存</button>
      </div>
      {status.text && <p className={status.bad ? "text-xs text-amber-300" : "text-xs text-zinc-300"}>{status.text}</p>}
    </form>
  );
}
export function ArchivePage() {
  return <Gate>{(scope) => <ArchiveBody scope={scope} />}</Gate>;
}

function ArchiveBody({ scope }: { scope: HealthScope }) {
  const qc = useQueryClient();
  const [source, setSource] = useState("");
  const [merging, setMerging] = useState(false);
  const archive = useQuery({
    queryKey: ["archive", scope.memberId, source],
    queryFn: () => healthApi.archive(scope, source || undefined),
  });
  const profile = useQuery({
    queryKey: ["member-profile", scope.memberId],
    queryFn: () => healthApi.memberProfile(scope),
  });
  const timeline = useQuery({
    queryKey: ["timeline", scope.memberId],
    queryFn: () => healthApi.timeline(scope),
  });
  const mergeSuggestions = useQuery({
    queryKey: ["merge-suggestions", scope.memberId],
    queryFn: () => healthApi.mergeSuggestions(scope),
  });
  const dismissSuggestion = useMutation({
    mutationFn: (id: string) => healthApi.dismissMergeSuggestion(scope, id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["merge-suggestions", scope.memberId] }),
  });
  const confirm = useMutation({
    mutationFn: (id: string) => healthApi.confirm(scope, id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["archive"] }),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => healthApi.revoke(scope, id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["archive"] });
      void qc.invalidateQueries({ queryKey: ["timeline", scope.memberId] });
    },
  });
  const [slots, setSlots] = useState({ allergies: "", chronic: "", taboo: "", medications: "" });
  useEffect(() => {
    const p = profile.data;
    if (p) {
      setSlots({
        allergies: p.allergies ?? "",
        chronic: p.chronic ?? "",
        taboo: p.taboo ?? "",
        medications: p.medications ?? "",
      });
    }
  }, [profile.data]);
  const saveSlots = useMutation({
    mutationFn: () => healthApi.updateSlots(scope, slots),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["member-profile", scope.memberId] }),
  });
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-6">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold">{scope.memberName}的档案</h1>
        <button
          type="button"
          onClick={() => setMerging(true)}
          className="rounded-md border border-zinc-800 bg-zinc-900/70 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
          title="把当前成员的全部记忆并入另一位成员"
        >
          合并到其他成员
        </button>
      </div>
      {(mergeSuggestions.data?.items ?? []).length > 0 && (
        <div className="rounded-lg border border-amber-700/60 bg-amber-950/30 p-4">
          <h2 className="text-sm font-medium text-amber-300">发现疑似同一人（确认后才合并，系统不会自动合并）</h2>
          <ul className="mt-2 space-y-2 text-xs text-zinc-200">
            {(mergeSuggestions.data?.items ?? []).map((item) => {
              const otherName = item.member_a_id === scope.memberId ? item.member_b_name : item.member_a_name;
              return (
                <li key={item.id} className="flex flex-wrap items-center gap-2">
                  <span>
                    {scope.memberName} 与 {otherName} 可能是同一个人
                    {item.reason ? "（" + item.reason + "）" : ""}
                  </span>
                  <button type="button" className={ghostBtn} onClick={() => setMerging(true)}>
                    去合并
                  </button>
                  <button
                    type="button"
                    className={ghostBtn}
                    disabled={dismissSuggestion.isPending}
                    onClick={() => dismissSuggestion.mutate(item.id)}
                  >
                    不是同一人
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <form
        className="grid gap-2 rounded-lg border border-zinc-800 p-4 md:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          saveSlots.mutate();
        }}
      >
        <p className="text-xs text-zinc-400 md:col-span-2">长期画像（方案 L3 第一层关键槽）：手填视同确认，直接生效；Agent 每轮对话自动带上。</p>
        <label className="text-xs text-zinc-400">
          过敏
          <textarea className={inputClass} rows={2} value={slots.allergies} onChange={(e) => setSlots({ ...slots, allergies: e.target.value })} />
        </label>
        <label className="text-xs text-zinc-400">
          慢病
          <textarea className={inputClass} rows={2} value={slots.chronic} onChange={(e) => setSlots({ ...slots, chronic: e.target.value })} />
        </label>
        <label className="text-xs text-zinc-400">
          禁忌
          <textarea className={inputClass} rows={2} value={slots.taboo} onChange={(e) => setSlots({ ...slots, taboo: e.target.value })} />
        </label>
        <label className="text-xs text-zinc-400">
          长期用药
          <textarea className={inputClass} rows={2} value={slots.medications} onChange={(e) => setSlots({ ...slots, medications: e.target.value })} />
        </label>
        <div className="flex items-center gap-3 md:col-span-2">
          <button className={primaryBtn} type="submit" disabled={saveSlots.isPending}>保存画像槽</button>
          {saveSlots.isSuccess && !saveSlots.isPending && <span className="text-xs text-zinc-400">已保存（视同确认）</span>}
          {saveSlots.isError && <span className="text-xs text-amber-300">{errorText(saveSlots.error)}</span>}
        </div>
      </form>
      <div className="flex gap-2 text-xs">
        {["", "报告", "本人感受", "家属转述", "医生确认"].map((item) => (
          <button key={item || "all"} type="button" className={source === item ? primaryBtn : ghostBtn} onClick={() => setSource(item)}>
            {item || "全部"}
          </button>
        ))}
      </div>
      <ul className="space-y-3">
        {(archive.data?.items ?? []).map((item) => (
          <li key={item.id} className="rounded-lg border border-zinc-800 p-3 text-sm">
            <div className="flex items-center gap-2 text-xs text-zinc-400">
              <span>{new Date(item.created_at).toLocaleString()}</span>
              <span>{item.source_type}</span>
              {item.unconfirmed && <span className="text-amber-300">未确认</span>}
            </div>
            <p className="mt-2 whitespace-pre-wrap">{item.body}</p>
            <div className="mt-2 flex gap-2">
              {item.file_id && (
                <button type="button" className={ghostBtn} onClick={() => void healthApi.openFile(scope, item.file_id!)}>
                  打开原图
                </button>
              )}
              {item.unconfirmed && (
                <button type="button" className={ghostBtn} onClick={() => confirm.mutate(item.id)}>
                  确认后计入已知
                </button>
              )}
              {!item.unconfirmed && item.status === "active" && (
                <button type="button" className={ghostBtn} onClick={() => revoke.mutate(item.id)}>
                  作废（历史可查）
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
      <div className="rounded-lg border border-zinc-800 p-4">
        <h2 className="text-sm font-medium text-zinc-200">时间线（方案 §8，节点可溯源原件）</h2>
        <ul className="mt-2 space-y-2 text-xs text-zinc-300">
          {(timeline.data?.events ?? []).slice(0, 30).map((event) => (
            <li key={event.record_id + String(event.occurred_at)} className="flex flex-wrap items-center gap-2">
              <span className="text-zinc-500">{new Date(event.occurred_at).toLocaleDateString()}</span>
              <span>{event.type}</span>
              {event.status !== "active" && <span className="text-zinc-500">{event.status === "superseded" ? "已替代/作废" : event.status}</span>}
              <span className="max-w-md truncate">{event.body.split("\n")[0]}</span>
              {event.file_id && (
                <button type="button" className={ghostBtn} onClick={() => void healthApi.openFile(scope, event.file_id!)}>
                  原件：{event.file_name ?? "打开"}
                </button>
              )}
            </li>
          ))}
          {(timeline.data?.events ?? []).length === 0 && <li className="text-zinc-500">暂无节点</li>}
        </ul>
      </div>
      {merging && <MemberMergeDialog scope={scope} onClose={() => setMerging(false)} />}
    </div>
  );
}

export function MatterPage() {
  return <Gate>{(scope) => <MatterBody scope={scope} />}</Gate>;
}

function MatterBody({ scope }: { scope: HealthScope }) {
  const qc = useQueryClient();
  const matterId = useHealthStore((s) => s.matterId);
  const setMatterId = useHealthStore((s) => s.setMatterId);
  const matters = useQuery({ queryKey: ["matters", scope.memberId], queryFn: () => healthApi.matters(scope) });
  const pin = useQuery({
    queryKey: ["pin", matterId],
    queryFn: () => healthApi.pin(scope, matterId!),
    enabled: Boolean(matterId),
  });
  const [title, setTitle] = useState("上次没问清的问题");
  const [goal, setGoal] = useState("");
  const [waiting, setWaiting] = useState("");
  const [revisit, setRevisit] = useState("");
  const [question, setQuestion] = useState("");
  const [reply, setReply] = useState("");
  const [verify, setVerify] = useState<"partial" | "verified">("verified");
  const [questionId, setQuestionId] = useState("");
  const [snapshot, setSnapshot] = useState<{ question: string; pin: MatterPin; file_ids: string[] } | null>(null);
  const [compareText, setCompareText] = useState("");
  const [error, setError] = useState("");

  const create = useMutation({
    mutationFn: async () => {
      const matter = await healthApi.createMatter(scope, title);
      await healthApi.updateMatter(scope, matter.id, {
        goal,
        waiting,
        revisit_on: revisit || null,
      });
      if (question.trim()) await healthApi.addQuestion(scope, matter.id, question.trim());
      return matter.id;
    },
    onSuccess: (id) => {
      setMatterId(id);
      void qc.invalidateQueries({ queryKey: ["matters"] });
      void qc.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (err) => setError(errorText(err)),
  });
  const doctor = useMutation({
    mutationFn: () => healthApi.doctor(scope, { matter_id: matterId!, question_id: questionId, body: reply, verify_status: verify }),
    onSuccess: () => {
      setReply("");
      void qc.invalidateQueries({ queryKey: ["pin"] });
      void qc.invalidateQueries({ queryKey: ["archive"] });
    },
    onError: (err) => setError(errorText(err)),
  });
  const shoot = useMutation({
    mutationFn: () => healthApi.snapshot(scope, matterId!),
    onSuccess: (row) => setSnapshot(row),
    onError: (err) => setError(errorText(err)),
  });
  const compare = useMutation({
    mutationFn: () => healthApi.compare(scope, matterId!),
    onSuccess: (row) => {
      setCompareText(
        row.items.length === 0
          ? "还没有两次已确认的结果可以对比。"
          : row.items.map((item) => `${item.item_name}：${item.rows.map((r) => `${r.date ?? "日期待补"} ${r.value_text} ${r.unit}`).join(" → ")}${item.gaps.length ? `（${item.gaps.join("；")}）` : ""}`).join("\n"),
      );
    },
    onError: (err) => setError(errorText(err)),
  });
  const openQuestions = pin.data?.to_verify.filter((item) => item.kind === "question") ?? [];

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-6">
      <h1 className="text-lg font-semibold">健康事项</h1>
      <form
        className="grid gap-2 rounded-lg border border-zinc-800 p-4 md:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <Field label="事项" value={title} onChange={setTitle} />
        <Field label="跟进目标" value={goal} onChange={setGoal} />
        <Field label="在等什么" value={waiting} onChange={setWaiting} />
        <label className="text-xs text-zinc-400">
          复诊日期
          <input className={inputClass} type="date" value={revisit} onChange={(e) => setRevisit(e.target.value)} />
        </label>
        <Field label="要问医生的问题" value={question} onChange={setQuestion} />
        <button className={primaryBtn} type="submit">建立事项</button>
      </form>
      <div className="flex flex-wrap gap-2">
        {(matters.data?.items ?? []).map((matter) => (
          <button key={matter.id} type="button" className={matter.id === matterId ? primaryBtn : ghostBtn} onClick={() => setMatterId(matter.id)}>
            {matter.title}
          </button>
        ))}
      </div>
      {matterId && pin.data && (
        <>
          <div className="grid gap-3 md:grid-cols-3">
            <PinColumn title="已知" items={pin.data.known} />
            <PinColumn title="待核实" items={pin.data.to_verify} />
            <PinColumn title="下一步" items={pin.data.next} />
          </div>
          <div className="flex gap-2">
            <button type="button" className={ghostBtn} onClick={() => compare.mutate()}>对比已确认结果</button>
            <button type="button" className={ghostBtn} onClick={() => shoot.mutate()}>生成交接页</button>
          </div>
          {compareText && <pre className="whitespace-pre-wrap text-sm text-zinc-300">{compareText}</pre>}
          <form
            className="flex flex-col gap-2 rounded-lg border border-zinc-800 p-4"
            onSubmit={(e) => {
              e.preventDefault();
              doctor.mutate();
            }}
          >
            <h2 className="text-sm font-medium">把医生的答复记回原问题</h2>
            <select className={inputClass} value={questionId} onChange={(e) => setQuestionId(e.target.value)}>
              <option value="">选择原问题</option>
              {openQuestions.map((item) => (
                <option key={item.id} value={item.id}>{item.text}</option>
              ))}
            </select>
            <textarea className={inputClass} value={reply} onChange={(e) => setReply(e.target.value)} rows={3} placeholder="医生原话或转述" />
            <select className={inputClass} value={verify} onChange={(e) => setVerify(e.target.value as "partial" | "verified")}>
              <option value="verified">已经问清</option>
              <option value="partial">只确认了一部分</option>
            </select>
            <button className={primaryBtn} type="submit">记回原问题</button>
          </form>
        </>
      )}
      {snapshot && (
        <article className="rounded-lg border border-indigo-800 bg-zinc-900 p-4 text-sm">
          <h2 className="font-medium">交接页</h2>
          <p className="mt-2">这次最重要的问题：{snapshot.question}</p>
          <p className="mt-2 text-zinc-400">原件 {snapshot.file_ids.length} 份</p>
          <PinColumn title="已知" items={snapshot.pin.known} />
        </article>
      )}
      {error && <p className="text-sm text-red-300">{error}</p>}
    </div>
  );
}

export function AgentPage() {
  return <Gate>{(scope) => <AgentBody scope={scope} />}</Gate>;
}

function AgentBody({ scope }: { scope: HealthScope }) {
  const matterId = useHealthStore((s) => s.matterId);
  const queryClient = useQueryClient();
  const sessions = useQuery({
    queryKey: ["agentSessions", scope.memberId],
    queryFn: () => healthApi.listAgentSessions(scope),
  });
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [sessionError, setSessionError] = useState("");
  const [message, setMessage] = useState("");
  const [choiceText, setChoiceText] = useState("");
  const [chatFiles, setChatFiles] = useState<ChatAttachment[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [fileError, setFileError] = useState("");
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastSessionKey = "pa_agent_last:" + scope.operatorId + ":" + scope.memberId;

  // 初始会话：上次选中的 → 列表最近一条 → 都没有则新建（会话聊天不依赖是否选了事项）。
  useEffect(() => {
    let disposed = false;
    (async () => {
      try {
        const remembered = localStorage.getItem(lastSessionKey);
        const list = await healthApi.listAgentSessions(scope);
        if (disposed) return;
        const candidates = list.items.map((item) => item.session_id);
        const chosen = remembered && candidates.includes(remembered) ? remembered : candidates[0];
        if (chosen) {
          localStorage.setItem(lastSessionKey, chosen);
          setSessionId(chosen);
          return;
        }
        const created = await healthApi.openAgentSession(scope, matterId);
        if (disposed) return;
        localStorage.setItem(lastSessionKey, created.session_id);
        setSessionId(created.session_id);
        void queryClient.invalidateQueries({ queryKey: ["agentSessions", scope.memberId] });
      } catch {
        if (!disposed) setSessionError("会话列表加载失败，请刷新重试");
      }
    })();
    return () => {
      disposed = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.operatorId, scope.familyId, scope.memberId]);

  const chat = useAgentChat(sessionId, () => {
    void queryClient.invalidateQueries({ queryKey: ["pin", matterId] });
    void queryClient.invalidateQueries({ queryKey: ["matters", scope.memberId] });
  });

  // 输出流自动吸底：用户上翻超过阈值时暂停跟随，回到底部恢复
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  // 过程条展开/收起算用户接管视口：暂停吸底跟随，滚回底部时由 onScroll 自动恢复
  const pauseFollow = () => {
    stickRef.current = false;
  };
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
  };
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [chat.entries, chat.streaming, chat.activity, chat.card]);

  const lastEntry = chat.entries[chat.entries.length - 1];
  const lastEntryIsLiveTurn = lastEntry?.kind === "turn" && lastEntry.turn.live;

  const startNewSession = async () => {
    setCreating(true);
    setSessionError("");
    try {
      const created = await healthApi.openAgentSession(scope, matterId, true);
      localStorage.setItem(lastSessionKey, created.session_id);
      setSessionId(created.session_id);
      void queryClient.invalidateQueries({ queryKey: ["agentSessions", scope.memberId] });
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : "创建会话失败");
    } finally {
      setCreating(false);
    }
  };

  const selectSession = (id: string) => {
    localStorage.setItem(lastSessionKey, id);
    setSessionId(id);
  };

  // 聊天附件：选完即上传到 /v1/files，发送时把 file_id 列表随消息提交。
  const pickChatFiles = async (list: FileList | null) => {
    if (!list || list.length === 0) return;
    setFileError("");
    setUploadingFiles(true);
    try {
      const uploaded: ChatAttachment[] = [];
      for (const file of Array.from(list)) {
        const rec = await healthApi.uploadChatFile(file);
        uploaded.push({
          type: (file.type || "").startsWith("image/") ? "image" : "file",
          file_id: rec.id,
          filename: rec.filename,
          mime_type: file.type || undefined,
        });
      }
      setChatFiles((prev) => [...prev, ...uploaded]);
    } catch (err) {
      setFileError(err instanceof Error ? err.message : "文件上传失败");
    } finally {
      setUploadingFiles(false);
    }
  };

  // 加号菜单选项：先设 accept 再打开选择器；图片走模型视觉，文件交给 agent 读取。
  const openPicker = (accept: string) => {
    setAttachMenuOpen(false);
    setFileError("");
    if (fileInputRef.current) {
      fileInputRef.current.accept = accept;
      fileInputRef.current.click();
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <aside className="flex w-52 shrink-0 flex-col overflow-auto border-r border-zinc-800 p-3">
        <button className={primaryBtn} type="button" disabled={creating} onClick={() => void startNewSession()}>
          {creating ? "创建中…" : "新会话"}
        </button>
        <ul className="mt-3 space-y-1">
          {(sessions.data?.items ?? []).map((item) => (
            <li key={item.session_id}>
              <button
                type="button"
                onClick={() => selectSession(item.session_id)}
                className={
                  "w-full rounded-md px-2 py-2 text-left text-xs " +
                  (item.session_id === sessionId ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:bg-zinc-900")
                }
              >
                <div className="font-medium">{item.matter_title ?? "自由对话"}</div>
                <div className="mt-0.5 text-zinc-600">{new Date(item.created_at).toLocaleString()}</div>
              </button>
            </li>
          ))}
        </ul>
      </aside>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-white">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="chat-scroll min-h-0 min-w-0 flex-1 space-y-3 overflow-auto p-4 text-sm text-zinc-800"
        >
          {chat.entries.length === 0 && !chat.streaming && !chat.activity && (
            <div className="flex h-full min-h-40 items-center justify-center">
              <p className="text-sm text-zinc-400">说说这次的血压、用药或复诊安排，我会对照档案跟进</p>
            </div>
          )}
          {chat.entries.map((entry) =>
            entry.kind === "user" ? (
              <div key={entry.id} className="flex w-full min-w-0 flex-col items-end gap-1">
                {entry.text ? (
                  <p className="max-w-[75%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-indigo-600 px-3.5 py-2 text-white shadow-sm">
                    {entry.text}
                  </p>
                ) : null}
                {entry.files && entry.files.length > 0 ? (
                  <div className="flex max-w-[75%] flex-wrap justify-end gap-1 text-xs text-zinc-500">
                    {entry.files.map((name, index) => (
                      <span key={name + "-" + index} className="rounded-full bg-zinc-100 px-2 py-0.5">
                        附件：{name}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              <TurnCard
                key={entry.id}
                turn={entry.turn}
                streaming={chat.streaming}
                activity={chat.activity}
                scrollRef={scrollRef}
                onProcessToggle={pauseFollow}
              />
            ),
          )}
          {chat.activity && !lastEntryIsLiveTurn && <ActivityRow text={chat.activity} />}
          {chat.card && (
            <div className="rounded-md border border-amber-300 bg-amber-50 p-3">
              <p className="font-semibold text-amber-800">{chat.card.question}</p>
              {chat.card.context && <p className="mt-1 text-xs text-amber-700/80">{chat.card.context}</p>}
              <div className="mt-2 flex flex-wrap gap-2">
                {chat.card.options.map((option) => (
                  <button
                    key={option}
                    type="button"
                    className="rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs text-amber-900 hover:bg-amber-100"
                    onClick={() => void chat.resolveChoice(option)}
                  >
                    {option}
                  </button>
                ))}
              </div>
              <form
                className="mt-2 flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (choiceText.trim()) {
                    void chat.resolveChoice(choiceText.trim());
                    setChoiceText("");
                  }
                }}
              >
                <input
                  className="min-w-0 flex-1 rounded-md border border-amber-300 bg-white px-2 py-1.5 text-sm text-zinc-800 placeholder:text-zinc-400"
                  value={choiceText}
                  onChange={(e) => setChoiceText(e.target.value)}
                  placeholder="或输入你自己的答案"
                />
                <button className={primaryBtn} type="submit">回答</button>
              </form>
            </div>
          )}
          {(chat.error || sessionError) && <p className="text-red-600">{chat.error ?? sessionError}</p>}
          {chat.status === "reconnecting" && <p className="text-xs text-zinc-500">连接中断，正在重连…</p>}
        </div>
        <form
          className="border-t border-zinc-200 bg-white p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (message.trim() || chatFiles.length > 0) {
              void chat.send(message, chatFiles);
              setMessage("");
              setChatFiles([]);
            }
          }}
        >
          {chatFiles.length > 0 ? (
            <div className="mb-2 flex flex-wrap gap-1.5">
              {chatFiles.map((file) => (
                <span key={file.file_id} className="inline-flex items-center gap-1 rounded-full bg-zinc-100 px-2 py-0.5 text-xs text-zinc-600">
                  {file.type === "image" ? "图片" : "文件"}：{file.filename}
                  <button
                    type="button"
                    className="text-zinc-400 hover:text-zinc-700"
                    onClick={() => setChatFiles((prev) => prev.filter((x) => x.file_id !== file.file_id))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          {fileError ? <p className="mb-2 text-xs text-red-600">{fileError}</p> : null}
          <div className="flex gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              accept="image/*,.pdf,.txt,.md,.csv,.json"
              onChange={(e) => {
                void pickChatFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <div className="relative shrink-0">
              <button
                className="flex h-9 w-9 items-center justify-center rounded-md border border-zinc-300 text-zinc-600 hover:bg-zinc-50 disabled:opacity-50"
                type="button"
                title="添加图片或文件，图片会直接给模型看，文件交给 agent 在会话里读取"
                disabled={uploadingFiles || chat.sending || !sessionId}
                onClick={() => setAttachMenuOpen((open) => !open)}
              >
                {uploadingFiles ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              </button>
              {attachMenuOpen ? (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setAttachMenuOpen(false)} />
                  <div className="absolute bottom-full left-0 z-20 mb-2 w-56 rounded-lg border border-zinc-200 bg-white py-1 shadow-lg">
                    <button
                      type="button"
                      className="flex w-full items-start gap-2 px-3 py-2 text-left text-sm text-zinc-700 hover:bg-zinc-50"
                      onClick={() => openPicker("image/*")}
                    >
                      <ImagePlus className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" />
                      <span>
                        图片
                        <span className="block text-xs font-normal text-zinc-400">拍照或截图，直接给模型看</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="flex w-full items-start gap-2 px-3 py-2 text-left text-sm text-zinc-700 hover:bg-zinc-50"
                      onClick={() => openPicker(".pdf,.txt,.md,.csv,.json,.doc,.docx,.xls,.xlsx")}
                    >
                      <FileText className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" />
                      <span>
                        文件
                        <span className="block text-xs font-normal text-zinc-400">报告或记录，agent 在会话里读取</span>
                      </span>
                    </button>
                  </div>
                </>
              ) : null}
            </div>
            <input className={lightInput} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="说说这次的情况，我会对照记忆跟进" />
            <button
              className={primaryBtn}
              type="submit"
              disabled={chat.sending || uploadingFiles || !sessionId || (!message.trim() && chatFiles.length === 0)}
            >
              发送
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** 助手回合卡：过程条（思考+工具，默认收起）+ Markdown 答复；流式文字长在卡内。 */
function processSummary(turn: AssistantTurn): string {
  const parts: string[] = [];
  const thinkingCount = turn.steps.filter((step) => step.kind === "thinking").length;
  const thinkingChars = turn.steps.reduce((n, step) => (step.kind === "thinking" ? n + step.text.length : n), 0);
  if (thinkingCount === 1) parts.push("思考 " + thinkingChars + " 字");
  else if (thinkingCount > 1) parts.push("思考 ×" + thinkingCount);
  const compact: string[] = [];
  for (const label of turn.steps.filter((step) => step.kind === "tool").map((step) => toolLabel(step.trace.name))) {
    const last = compact[compact.length - 1];
    if (!last) {
      compact.push(label);
      continue;
    }
    const counted = last.match(/^(.+) ×(\d+)$/);
    if (counted && counted[1] === label) {
      compact[compact.length - 1] = label + " ×" + (Number(counted[2]) + 1);
    } else if (last === label) {
      compact[compact.length - 1] = label + " ×2";
    } else {
      compact.push(label);
    }
  }
  return parts.concat(compact).join("、");
}

function TurnCard({
  turn,
  streaming,
  activity,
  scrollRef,
  onProcessToggle,
}: {
  turn: AssistantTurn;
  streaming: string;
  activity: string | null;
  scrollRef: { current: HTMLDivElement | null };
  onProcessToggle?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const stripBtnRef = useRef<HTMLButtonElement | null>(null);
  /**
   * 展开/收起过程条时的视口稳定策略：
   * 面板长在按钮下方，按钮在视口内时按钮及其上方内容（含 user 消息）一律不动；
   * 仅当按钮整行被卷到视口上方（键盘切换等场景）时按高度差补偿，保住视口内答复。
   */
  const toggleWithCompensation = (toggle: () => void) => {
    const card = cardRef.current;
    const scroll = scrollRef.current;
    const btn = stripBtnRef.current;
    if (!card || !scroll || !btn) {
      toggle();
      return;
    }
    onProcessToggle?.();
    const before = card.getBoundingClientRect().bottom;
    const scrollBefore = scroll.scrollTop;
    const btnTopBefore = btn.getBoundingClientRect().top;
    flushSync(toggle);
    const after = card.getBoundingClientRect().bottom;
    const delta = after - before;
    if (delta === 0) return;
    // WebKit 等内核在 DOM 高度变化时可能自行调整 scrollTop，先恢复，保证视口由这里统一控制
    if (scroll.scrollTop !== scrollBefore) scroll.scrollTop = scrollBefore;
    const btnTopAfter = btn.getBoundingClientRect().top;
    const shift = btnTopAfter - btnTopBefore;
    if (Math.abs(shift) >= 1) {
      scroll.scrollTop += shift;
      return;
    }
    const scrollRect = scroll.getBoundingClientRect();
    if (btn.getBoundingClientRect().bottom <= scrollRect.top + 2) scroll.scrollTop += delta;
  };
  const liveText = turn.live ? streaming : "";
  const answer = turn.answer || liveText;
  const pending = turn.live && !answer;
  const hasProcess = turn.steps.length > 0;
  const summary = processSummary(turn);

  return (
    <div ref={cardRef} className="max-w-[92%] min-w-0 overflow-hidden rounded-2xl rounded-tl-sm border border-zinc-200 bg-white px-3.5 py-2.5 shadow-sm">
      {hasProcess && (
        <div className={answer ? "mb-1.5" : "mb-0.5"}>
          <button
            ref={stripBtnRef}
            type="button"
            onClick={() => toggleWithCompensation(() => setOpen((v) => !v))}
            className="flex items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-600"
          >
            <Brain className="h-3.5 w-3.5 shrink-0 text-indigo-400" />
            <span>过程{summary ? " · " + summary : ""}</span>
            <span className="text-zinc-300">{open ? "收起" : "展开"}</span>
          </button>
          {open && (
            <div className="mt-1.5 max-h-72 min-w-0 space-y-1.5 overflow-auto rounded-lg bg-zinc-50 p-2">
              {turn.steps.map((step, index) =>
                step.kind === "thinking" ? (
                  <ProcessStep
                    key={step.id}
                    icon={<Brain className="h-3 w-3 shrink-0 text-indigo-400" />}
                    title="思考"
                    meta={step.text.length + " 字"}
                  >
                    <p className="max-h-40 overflow-y-auto whitespace-pre-wrap text-xs leading-5 text-zinc-500">
                      {step.text}
                    </p>
                  </ProcessStep>
                ) : (
                  <ProcessStep
                    key={step.trace.toolUseId || step.id || "tool-" + index}
                    icon={
                      <span
                        className={
                          "h-1.5 w-1.5 shrink-0 rounded-full " +
                          (step.trace.status === "running"
                            ? "animate-pulse bg-indigo-400"
                            : step.trace.status === "error"
                              ? "bg-red-500"
                              : "bg-emerald-500")
                        }
                      />
                    }
                    title={toolLabel(step.trace.name)}
                    meta={step.trace.input}
                    running={step.trace.status === "running"}
                    error={step.trace.status === "error"}
                  >
                    <div className="space-y-1 text-[11px] leading-4 text-zinc-500">
                      {step.trace.input && <p className="break-all font-mono">{step.trace.input}</p>}
                      {step.trace.output && <p className="max-h-40 overflow-auto break-all whitespace-pre-wrap">{step.trace.output}</p>}
                    </div>
                  </ProcessStep>
                ),
              )}
            </div>
          )}
        </div>
      )}
      {answer ? (
        <div className="md-prose md-light">
          <MarkdownText text={answer} />
          {turn.live && (
            <span className="pa-dots mt-0.5 inline-flex">
              <span />
              <span />
              <span />
            </span>
          )}
        </div>
      ) : pending ? (
        <ActivityRow text={activity ?? "正在处理…"} />
      ) : null}
    </div>
  );
}

/** 回合进行中的状态行（思考中 / 工具执行中）。 */
function ActivityRow({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-2 text-xs text-zinc-400">
      <span className="pa-dots inline-flex">
        <span />
        <span />
        <span />
      </span>
      <span>{text}</span>
    </div>
  );
}

/** 过程条里的单个步骤（思考 / 一次工具调用）：默认收起，展开看详情。 */
function ProcessStep({
  icon,
  title,
  meta,
  children,
  running = false,
  error = false,
}: {
  icon: ReactNode;
  title: string;
  meta?: string;
  children: ReactNode;
  running?: boolean;
  error?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="overflow-hidden rounded-md border border-zinc-200/80 bg-white">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full min-w-0 items-center gap-1.5 px-2 py-1.5 text-left text-xs hover:bg-zinc-100/80"
      >
        {open ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-zinc-400" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-zinc-400" />
        )}
        {icon}
        <span className={"shrink-0 font-medium " + (error ? "text-red-600" : "text-zinc-600")}>{title}</span>
        {meta && <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-zinc-400">{meta}</span>}
        {running && <span className="ml-auto shrink-0 text-[10px] text-indigo-400">执行中</span>}
      </button>
      {open && <div className="border-t border-zinc-200/70 px-2.5 py-1.5">{children}</div>}
    </div>
  );
}

/** 助手回复的 Markdown 渲染：标题、列表、加粗重点都有轻量样式（浅色底）。 */
function MarkdownText({ text }: { text: string }) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
  );
}

function PinColumn({ title, items }: { title: string; items: PinItem[] }) {
  return (
    <section className="rounded-lg border border-zinc-800 p-3">
      <h3 className="text-xs font-medium text-zinc-400">{title}</h3>
      <ul className="mt-2 space-y-2 text-sm">
        {items.length === 0 && <li className="text-zinc-600">暂无</li>}
        {items.map((item) => (
          <li key={item.id} className="whitespace-pre-wrap">
            {item.unconfirmed && <span className="mr-1 text-amber-300">未确认</span>}
            {item.text}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Field({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <label className="text-xs text-zinc-400">
      {label}
      <input className={inputClass} value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

type LabRow = {
  item_name: string;
  value_text: string;
  unit: string;
  ref_range: string;
  certainty: "determined" | "uncertain";
};

function updateRow(
  setRows: Dispatch<SetStateAction<LabRow[]>>,
  index: number,
  patch: Partial<LabRow>,
) {
  setRows((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
}

const inputClass = "mt-1 w-full rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-100";
const lightInput = "min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 placeholder:text-zinc-400";
const primaryBtn = "rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50";
const ghostBtn = "rounded-md border border-zinc-700 px-3 py-1.5 text-xs text-zinc-200";
