import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, UserPlus, Users } from "lucide-react";
import { useState } from "react";
import { healthApi, type HealthScope } from "../../api/health";
import { useHealthStore } from "../../store/useHealthStore";

/**
 * 顶栏成员切换器（顶栏下拉＋简单创建）：
 * - 下拉列出当前家庭全部成员，切换后 scope 更新、事项自动清空重选；
 * - 新建成员只填姓名；同名/相似成员已存在时后端返回 entity_check，
 *   此时按钮升级为"确认仍要新建"（confirm_new）二段确认。
 * - 会话按 (operator, family, member) 绑定，切成员后对话自动用该成员的会话。
 */
export function MemberSwitcher() {
  const scope = useHealthStore((s) => s.scope);
  const setScope = useHealthStore((s) => s.setScope);
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [confirmNew, setConfirmNew] = useState(false);
  const [dupHint, setDupHint] = useState<string | null>(null);

  const members = useQuery({
    queryKey: ["members", scope?.familyId],
    queryFn: () => healthApi.members(scope!),
    enabled: scope !== null,
  });

  const create = useMutation({
    mutationFn: () => healthApi.createMember(scope!, name.trim(), confirmNew),
    onSuccess: (res) => {
      if (res.created && res.member) {
        // 新成员直接切换过去；setScope 会清空当前事项。
        setScope({ ...scope!, memberId: res.member.id, memberName: res.member.name });
        // 成员列表缓存必须立刻失效，否则下拉还是旧列表，
        // 新成员会被误显示成"未在列表"。
        void qc.invalidateQueries({ queryKey: ["members", scope!.familyId] });
        void qc.invalidateQueries({ queryKey: ["home", scope!.familyId] });
        closeDialog();
        return;
      }
      // 同名/相似候选：提示并升级为确认新建。
      const candidates = res.entity_check?.candidates ?? [];
      setConfirmNew(true);
      setDupHint(
        candidates.length > 0
          ? `已有相似成员：${candidates.map((c) => c.name).join("、")}。若确认是另一个人，再点一次创建。`
          : "已有同名成员。若确认是另一个人，再点一次创建。",
      );
    },
    onError: (err) => {
      setDupHint(err instanceof Error ? err.message : "创建失败，请重试");
    },
  });

  if (!scope) return null;

  function closeDialog() {
    setAdding(false);
    setName("");
    setConfirmNew(false);
    setDupHint(null);
  }

  function switchTo(memberId: string) {
    const target = members.data?.items.find((m) => m.id === memberId);
    if (!target || memberId === scope!.memberId) return;
    setScope({ ...scope!, memberId: target.id, memberName: target.name });
  }

  const items = members.data?.items ?? [];
  const currentExists = items.some((m) => m.id === scope.memberId);

  return (
    <div className="flex items-center gap-2">
      <div className="flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/70 px-2 py-1">
        <Users className="h-3.5 w-3.5 text-indigo-400" />
        <select
          aria-label="切换成员档案"
          value={currentExists ? scope.memberId : ""}
          onChange={(e) => switchTo(e.target.value)}
          className="max-w-36 cursor-pointer appearance-none bg-transparent text-xs font-medium text-zinc-200 outline-none"
        >
          {!currentExists && (
            <option value="" disabled>
              {scope.memberName}（未在列表）
            </option>
          )}
          {items.map((m) => (
            <option key={m.id} value={m.id} className="bg-zinc-900">
              {m.name}
              {m.relation && m.relation !== m.name ? `（${m.relation}）` : ""}
              {m.id === scope.memberId ? "（当前）" : ""}
            </option>
          ))}
        </select>
        <ChevronDown className="h-3 w-3 text-zinc-500" />
      </div>

      <button
        type="button"
        onClick={() => setAdding(true)}
        className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900/70 px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
        title="为这个家庭添加成员档案"
      >
        <UserPlus className="h-3.5 w-3.5 text-indigo-400" />
        添加成员
      </button>

      {adding && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={closeDialog}>
          <div
            className="w-80 rounded-xl border border-zinc-800 bg-zinc-900 p-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-semibold text-zinc-100">添加成员档案</h3>
            <p className="mt-1 text-xs text-zinc-500">
              只填姓名即可；过敏、慢病、长期用药等档案槽位建好后再到健康档案页补填。
            </p>
            <input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && name.trim()) create.mutate();
              }}
              placeholder="成员姓名，如：妈妈"
              className="mt-3 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 outline-none focus:border-indigo-500"
            />
            {dupHint && <p className="mt-2 text-xs text-amber-400">{dupHint}</p>}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={closeDialog}
                className="rounded-md px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!name.trim() || create.isPending}
                onClick={() => create.mutate()}
                className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {create.isPending ? "创建中…" : confirmNew ? "确认仍要新建" : "创建并切换"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

