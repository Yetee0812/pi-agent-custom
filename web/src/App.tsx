import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BarChart3,
  Bot,
  Box,
  HeartPulse,
  KeyRound,
  MessageSquare,
} from "lucide-react";
import { useEffect } from "react";
import { api, getApiKey } from "./api/client";
import { AgentsPage } from "./components/AgentsPage";
import { AuthModal } from "./components/AuthModal";
import { ChatWorkbench } from "./components/ChatWorkbench";
import { EnvironmentsPage } from "./components/EnvironmentsPage";
import { MemoryHubPage } from "./components/MemoryHubPage";
import { UsageVaultsPage } from "./components/UsageVaultsPage";
import { useAppStore, type NavTab } from "./store/useAppStore";

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  shortLabel: string;
  icon: typeof MessageSquare;
}> = [
  { id: "workbench", label: "对话工作台", shortLabel: "工作台", icon: MessageSquare },
  { id: "memory", label: "家庭长期记忆", shortLabel: "记忆", icon: HeartPulse },
  { id: "environments", label: "沙箱模板", shortLabel: "沙箱", icon: Box },
  { id: "agents", label: "Agent 配置", shortLabel: "Agent", icon: Bot },
  { id: "usage", label: "用量与凭证", shortLabel: "用量", icon: BarChart3 },
];

export function App() {
  const qc = useQueryClient();
  const { activeTab, setActiveTab, authModalOpen, setAuthModalOpen } = useAppStore();
  const hasApiKey = Boolean(getApiKey());

  const memoryOverviewQ = useQuery({
    queryKey: ["memory-overview"],
    queryFn: () => api.getMemoryOverview(),
    enabled: hasApiKey,
    refetchInterval: 20_000,
    retry: false,
  });
  const pendingMemoryCount = memoryOverviewQ.data?.pending_proposals_count ?? 0;

  useEffect(() => {
    if (!getApiKey()) {
      setAuthModalOpen(true);
    }
  }, [setAuthModalOpen]);

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#FFFFFF] text-[#141923] md:flex-row">
      {/* Primary Navigation Rail (Left rail on desktop, compact top bar on mobile) */}
      <nav
        aria-label="主导航"
        className="flex shrink-0 items-center justify-between border-b border-[#DCE2EA] bg-[#EBEEF2] px-3 py-2 md:w-[68px] md:flex-col md:border-r md:border-b-0 md:px-0 md:py-3"
      >
        {/* Brand Emblem */}
        <div className="flex items-center gap-2.5 md:flex-col md:gap-4">
          <button
            type="button"
            onClick={() => setActiveTab("workbench")}
            title="Agent Harness 工作台"
            className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#141923] text-white shadow-[0_1px_2px_rgba(20,25,35,0.18)] transition hover:bg-[#1E2738]"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              className="h-[18px] w-[18px]"
              aria-hidden="true"
            >
              <rect
                x="3.5"
                y="3.5"
                width="7"
                height="7"
                rx="1.5"
                stroke="currentColor"
                strokeWidth="1.9"
              />
              <rect
                x="13.5"
                y="13.5"
                width="7"
                height="7"
                rx="1.5"
                stroke="currentColor"
                strokeWidth="1.9"
              />
              <path
                d="M10.5 7H15.5C16.3284 7 17 7.67157 17 8.5V13.5"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
              />
              <path
                d="M13.5 17H8.5C7.67157 17 7 16.3284 7 15.5V10.5"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
              />
            </svg>
          </button>

          {/* Navigation Items */}
          <div className="flex items-center gap-1 md:flex-col md:gap-1.5">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  title={item.label}
                  aria-current={active ? "page" : undefined}
                  onClick={() => setActiveTab(item.id)}
                  className={`relative flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition md:w-[54px] md:flex-col md:gap-1 md:px-1 md:py-2 ${
                    active
                      ? "bg-[#FFFFFF] text-[#1D4ED8] shadow-[0_1px_2px_rgba(15,23,42,0.08)]"
                      : "text-[#5C6676] hover:bg-[#E1E6EC] hover:text-[#141923]"
                  }`}
                >
                  {active && (
                    <span
                      aria-hidden="true"
                      className="hidden md:block absolute left-[-7px] top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-[#1D4ED8]"
                    />
                  )}
                  <Icon className="h-[17px] w-[17px] shrink-0" strokeWidth={active ? 2.1 : 1.8} />
                  <span className="text-[11px] leading-none">{item.shortLabel}</span>
                  {item.id === "memory" && pendingMemoryCount > 0 && (
                    <span className="absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[#BE123C] px-1 font-mono text-[9px] font-bold text-white">
                      {pendingMemoryCount > 99 ? "99+" : pendingMemoryCount}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Bottom API Key Trigger */}
        <button
          type="button"
          onClick={() => setAuthModalOpen(true)}
          title="连接与 API Key 配置"
          className="relative flex items-center gap-1.5 rounded-lg border border-[#D4DCE6] bg-[#FFFFFF]/80 px-2.5 py-1.5 text-xs font-medium text-[#374151] transition hover:border-[#B9C5D4] hover:bg-[#FFFFFF] md:w-[54px] md:flex-col md:gap-1 md:px-1 md:py-2"
        >
          <span className="relative">
            <KeyRound className="h-4 w-4 text-[#475569]" />
            <span
              className={`absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ring-2 ring-[#FFFFFF] ${
                hasApiKey ? "bg-[#0F766E]" : "bg-[#D97706]"
              }`}
            />
          </span>
          <span className="text-[11px] leading-none">密钥</span>
        </button>
      </nav>

      {/* Main Content Area */}
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-[#F5F7F9]">
        {activeTab === "workbench" && <ChatWorkbench />}
        {activeTab === "memory" && <MemoryHubPage />}
        {activeTab === "environments" && <EnvironmentsPage />}
        {activeTab === "agents" && <AgentsPage />}
        {activeTab === "usage" && <UsageVaultsPage />}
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
