import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { GitMerge } from "lucide-react";
import { useState } from "react";
import { healthApi, type HealthScope } from "../../api/health";
import { useHealthStore } from "../../store/useHealthStore";

/**
 * 档案页的成员合并入口（3B 拍板）：把当前成员的全部记忆/事项并入目标成员。
 * 合并语义（后端）：数据整体迁移、原名字留成目标成员的别名、源成员标记 merged_into，
 * 不可逆。合并后如果当前正看的是源成员，自动切到目标成员。
 */
export function MemberMergeDialog({ scope, onClose }: { scope: HealthScope; onClose: () => void }) {
  const setScope = useHealthStore((s) => s.setScope);
  const qc = useQueryClient();
  const [targetId, setTargetId] = useState("");
  const members = useQuery({
    queryKey: ["members", scope.familyId],
    queryFn: () => healthApi.members(scope),
  });

  const merge = useMutation({
    mutationFn: () => healthApi.mergeMember(scope, scope.memberId, targetId),
    onSuccess: async (target) => {
      // 合并后数据全量变化，全部刷新；若正看源成员则切到目标成员。
      if (scope.memberId !== target.id) {
        setScope({ ...scope, memberId: target.id, memberName: target.name });
      }
      await qc.invalidateQueries();
      onClose();
    },
  });

  const candidates = (members.data?.items ?? []).filter(
    (m) => m.id !== scope.memberId,
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={onClose}>
      <div
        className="w-96 rounded-xl border border-zinc-800 bg-zinc-900 p-4 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
          <GitMerge className="h-4 w-4 text-amber-400" />
          合并成员档案
        </h3>
        <p className="mt-2 text-xs leading-relaxed text-zinc-400">
          把 <span className="font-medium text-zinc-200">{scope.memberName}</span> 的全部记忆、事项、检验记录并入
          另一位成员，原名字会保留为对方的别名。 <span className="text-amber-400">操作不可撤销。</span>
        </p>
        <select
          aria-label="选择合并目标成员"
          value={targetId}
          onChange={(e) => setTargetId(e.target.value)}
          className="mt-3 w-full cursor-pointer rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 outline-none focus:border-indigo-500"
        >
          <option value="">选择要并入的成员…</option>
          {candidates.map((m) => (
            <option key={m.id} value={m.id} className="bg-zinc-900">
              {m.name}
            </option>
          ))}
        </select>
        {merge.isError && (
          <p className="mt-2 text-xs text-red-400">
            {merge.error instanceof Error ? merge.error.message : "合并失败，请重试"}
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-md px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200">
            取消
          </button>
          <button
            type="button"
            disabled={!targetId || merge.isPending}
            onClick={() => merge.mutate()}
            className="rounded-md bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
          >
            {merge.isPending ? "合并中…" : "确认合并"}
          </button>
        </div>
      </div>
    </div>
  );
}

