import { KeyRound, ShieldCheck, X } from "lucide-react";
import { useState } from "react";
import { api, getApiBase, getApiKey, setApiBase, setApiKey } from "../api/client";

interface AuthModalProps {
  open: boolean;
  onClose: () => void;
  onAuthenticated: () => void;
}

export function AuthModal({ open, onClose, onAuthenticated }: AuthModalProps) {
  const [keyInput, setKeyInput] = useState(() => getApiKey());
  const [baseInput, setBaseInput] = useState(() => getApiBase());
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-500/15 text-indigo-400">
              <KeyRound className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">连接 Agent Harness 底座</h2>
              <p className="text-xs text-zinc-400">输入 Bearer API Key 以验证连接</p>
            </div>
          </div>
          {getApiKey() && (
            <button
              onClick={onClose}
              className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        <form onSubmit={handleSave} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-300">
              Harness API Key <span className="text-rose-400">*</span>
            </label>
            <input
              type="password"
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
              placeholder="hk_..."
              required
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-indigo-500 focus:outline-none"
            />
            <p className="mt-1.5 text-[11px] text-zinc-500">
              可在宿主机 <code className="rounded bg-zinc-800 px-1 text-zinc-300">./data/config.json</code> 的{" "}
              <code className="rounded bg-zinc-800 px-1 text-zinc-300">server.api_key</code> 字段查看。
            </p>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-300">
              后端地址（留空默认同源反代）
            </label>
            <input
              type="text"
              value={baseInput}
              onChange={(e) => setBaseInput(e.target.value)}
              placeholder="留空走 Nginx/Vite 反代，或填 http://127.0.0.1:8787"
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {error && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="submit"
              disabled={testing || !keyInput.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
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
