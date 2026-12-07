import { useQueryClient } from "@tanstack/react-query";
import { Cpu, FolderHeart, KeyRound, ListChecks, MessageSquare, House } from "lucide-react";
import { useEffect } from "react";
import { getApiKey } from "./api/client";
import { AuthModal } from "./components/AuthModal";
import { AgentPage, ArchivePage, HomePage, MatterPage } from "./components/health/HealthPages";
import { MemberSwitcher } from "./components/health/MemberSwitcher";
import { useAppStore, type NavTab } from "./store/useAppStore";

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof House }> = [
  { id: "home", label: "家庭首页", icon: House },
  { id: "archive", label: "健康档案", icon: FolderHeart },
  { id: "matter", label: "健康事项", icon: ListChecks },
  { id: "agent", label: "健康 Agent", icon: MessageSquare },
];

export function App() {
  const qc = useQueryClient();
  const { activeTab, setActiveTab, authModalOpen, setAuthModalOpen } = useAppStore();

  useEffect(() => {
    if (!getApiKey()) {
      setAuthModalOpen(true);
    }
  }, [setAuthModalOpen]);

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-zinc-950 text-zinc-100">
      {/* Top Navbar */}
      <nav className="flex h-12 shrink-0 items-center justify-between border-b border-zinc-800 bg-zinc-950 px-4">
        <div className="flex items-center gap-6">
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-600 text-white">
              <Cpu className="h-4 w-4" />
            </div>
            <div className="leading-tight">
              <span className="text-sm font-semibold tracking-tight text-zinc-100">
                家庭健康
              </span>
              <span className="ml-2 rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                assistant-ui
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                    active
                      ? "bg-zinc-800 text-zinc-100"
                      : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                  }`}
                >
                  <Icon className={`h-3.5 w-3.5 ${active ? "text-indigo-400" : ""}`} />
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <MemberSwitcher />
          <button
            type="button"
            onClick={() => setAuthModalOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/70 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            <KeyRound className="h-3.5 w-3.5 text-indigo-400" />
            API Key 配置
          </button>
        </div>
      </nav>

      {/* Active Page */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {activeTab === "home" && <HomePage />}
        {activeTab === "archive" && <ArchivePage />}
        {activeTab === "matter" && <MatterPage />}
        {activeTab === "agent" && <AgentPage />}
      </div>

      <AuthModal
        open={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        onAuthenticated={() => void qc.invalidateQueries()}
      />
    </div>
  );
}
export default App;
