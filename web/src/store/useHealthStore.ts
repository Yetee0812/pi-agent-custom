import { create } from "zustand";
import type { HealthScope } from "../api/health";

const KEY = "pa_health_scope";

function loadScope(): HealthScope | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as HealthScope) : null;
  } catch {
    return null;
  }
}

type HealthState = {
  scope: HealthScope | null;
  matterId: string | null;
  setScope: (scope: HealthScope | null) => void;
  setMatterId: (matterId: string | null) => void;
};

/** 每个成员各自记住上次选的事项（2B 拍板）：key 按成员隔离。 */
function memberMatterKey(memberId: string): string {
  return `pa_matter:${memberId}`;
}

export const useHealthStore = create<HealthState>((set) => ({
  scope: loadScope(),
  matterId: localStorage.getItem("pa_health_matter"),
  setScope: (scope) => {
    const prev = useHealthStore.getState().scope;
    const prevMatter = useHealthStore.getState().matterId;
    // 切换成员时：旧成员存档当前事项，新成员恢复上次的事项（没有则清空）。
    let matterId: string | null = null;
    if (prev && prevMatter) localStorage.setItem(memberMatterKey(prev.memberId), prevMatter);
    if (scope) {
      localStorage.setItem(KEY, JSON.stringify(scope));
      matterId = localStorage.getItem(memberMatterKey(scope.memberId));
      localStorage.setItem("pa_health_matter", matterId ?? "");
    } else {
      localStorage.removeItem(KEY);
      localStorage.removeItem("pa_health_matter");
    }
    set({ scope, matterId });
  },
  setMatterId: (matterId) => {
    const current = useHealthStore.getState().scope;
    if (matterId) {
      localStorage.setItem("pa_health_matter", matterId);
      if (current) localStorage.setItem(memberMatterKey(current.memberId), matterId);
    } else {
      localStorage.removeItem("pa_health_matter");
      if (current) localStorage.removeItem(memberMatterKey(current.memberId));
    }
    set({ matterId });
  },
}));
