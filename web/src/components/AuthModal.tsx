import { KeyRound, ShieldCheck, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api, getApiBase, getApiKey, setApiBase, setApiKey } from "../api/client";

interface AuthModalProps {
  open: boolean;
  onClose: () => void;
  onAuthenticated: () => void;
}

const INPUT_CLS =
  "w-full rounded-md border border-[#CBD4E1] bg-[#FFFFFF] px-3 py-2 font-mono text-xs text-[#141923] placeholder:text-[#94A3B8] transition focus:border-[#1D4ED8] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]/10";

export function AuthModal({ open, onClose, onAuthenticated }: AuthModalProps) {
  const [keyInput, setKeyInput] = useState(() => getApiKey());
  const [baseInput, setBaseInput] = useState(() => getApiBase());
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && getApiKey()) onClose();
    };
    if (open) {
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }
  }, [open, onClose]);

  if (!open) return null;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setTesting(true);
    try {
      setApiKey(keyInput);
      setApiBase(baseInput);
      await api.getToolProviders();
      onAuthenticated();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "认证失败，请检查 API Key 或服务地址");
    } finally {
      setTesting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#141923]/30 p-4 backdrop-blur-[2px]"
      onClick={(e) => {
        if (e.target === e.currentTarget && getApiKey()) onClose();
      }}
    >
      <div className="w-full max-w-md overflow-hidden rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] shadow-[0_16px_48px_rgba(15,23,42,0.14)]">
        <div className="flex items-center justify-between border-b border-[#E2E7EE] px-6 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-md border border-[#BFDBFE] bg-[#EEF3FC] text-[#1D4ED8]">
              <KeyRound className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-[#141923]">连接 Agent Harness 服务</h2>
              <p className="text-xs text-[#5C6676]">输入 Bearer API Key 以验证工作台连接</p>
            </div>
          </div>
          {getApiKey() && (
            <button
              type="button"
              aria-label="关闭弹窗"
              onClick={onClose}
              className="rounded-md p-1 text-[#64748B] transition hover:bg-[#F1F5F9] hover:text-[#141923]"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        <form onSubmit={handleSave} className="space-y-4 p-6">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#374151]">
              Harness API Key <span className="text-[#BE123C]">*</span>
            </label>
            <input
              type="password"
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
              placeholder="hk_..."
              required
              className={INPUT_CLS}
            />
            <p className="mt-1.5 text-[11px] leading-relaxed text-[#64748B]">
              可在宿主机{" "}
              <code className="rounded border border-[#E2E7EE] bg-[#F5F7F9] px-1 py-0.5 text-[#141923]">
                ./data/config.json
              </code>{" "}
              的{" "}
              <code className="rounded border border-[#E2E7EE] bg-[#F5F7F9] px-1 py-0.5 text-[#141923]">
                server.api_key
              </code>{" "}
              字段查看。
            </p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#374151]">
              后端地址（留空默认走同源反代）
            </label>
            <input
              type="text"
              value={baseInput}
              onChange={(e) => setBaseInput(e.target.value)}
              placeholder="例如 http://127.0.0.1:8787"
              className={INPUT_CLS}
            />
          </div>

          {error && (
            <div className="rounded-md border border-[#FECDD3] bg-[#FFF1F2] px-3 py-2 text-xs text-[#BE123C]">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 border-t border-[#EDF1F5] pt-4">
            <button
              type="submit"
              disabled={testing || !keyInput.trim()}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1D4ED8] px-4 py-2 text-xs font-medium text-white transition hover:bg-[#1E40AF] disabled:opacity-50"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              {testing ? "验证中..." : "验证并保存"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
