// IM 通道页（2026-12-25 Phase 1 收敛）：企业微信自建应用 + 微信插件为唯一微信双向入口。
// 个人微信扫码关注企业微信「微信插件」后，对话与定时提醒全部在个人微信同一聊天框内收发，零 12 小时断联限制。

import { useCallback, useEffect, useState } from "react";
import { api2, apiIm, type AgentLoose, type WecomConfigView } from "../api";

function fmtTime(ts: number | undefined): string {
  if (!ts) return "暂无";
  const d = new Date(ts);
  return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const inputCls = "w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none focus:border-accent";

export function IM() {
  const [cfg, setCfg] = useState<WecomConfigView | null>(null);
  const [corpId, setCorpId] = useState("");
  const [agentId, setAgentId] = useState("");
  const [secret, setSecret] = useState("");
  const [token, setToken] = useState("");
  const [encodingAesKey, setEncodingAesKey] = useState("");
  const [allowUser, setAllowUser] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [agents, setAgents] = useState<AgentLoose[]>([]);
  const [chatAgentId, setChatAgentId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [agentBusy, setAgentBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await apiIm.getConfig();
      setCfg(next);
      setCorpId(next.corpId ?? "");
      setAgentId(next.agentId ? String(next.agentId) : "");
      setAllowUser(next.allowUser ?? "");
      setEnabled(next.configured ? next.enabled : true);
      setSecret("");
      setToken("");
      setEncodingAesKey("");
      setError(null);
    } catch (e) {
      setError(`读取微信通道配置失败：${(e as Error).message}`);
    }
  }, []);

  useEffect(() => {
    void load();
    void api2.listAgents().then(setAgents).catch(() => undefined);
    void apiIm
      .bindAgentState()
      .then((r) => setChatAgentId(r.agentId))
      .catch(() => undefined);
  }, [load]);

  const callbackUrl = cfg ? `${window.location.origin}${cfg.callbackPath}` : "";

  const copyCallback = async () => {
    if (!callbackUrl) return;
    try {
      await navigator.clipboard.writeText(callbackUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("复制失败，请手动选中回调 URL 复制");
    }
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await apiIm.saveConfig({
        corpId,
        agentId: Number(agentId),
        ...(secret.trim() !== "" ? { secret } : {}),
        ...(token.trim() !== "" ? { token } : {}),
        ...(encodingAesKey.trim() !== "" ? { encodingAesKey } : {}),
        allowUser,
        enabled,
      });
      setCfg(saved);
      setSecret("");
      setToken("");
      setEncodingAesKey("");
      setNotice("已保存企业微信通道配置");
    } catch (e) {
      setError(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const testPush = async () => {
    setTesting(true);
    setError(null);
    setNotice(null);
    try {
      await apiIm.testSend();
      setNotice("测试消息已发送——请在个人微信「微信插件」里查收");
      await load();
    } catch (e) {
      setError(`测试推送失败：${(e as Error).message}`);
    } finally {
      setTesting(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiIm.deleteConfig();
      await load();
      setNotice("已清除企业微信通道配置");
    } catch (e) {
      setError(`清除失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const pickAgent = async (id: string | null) => {
    if (id === chatAgentId || agentBusy) return;
    setAgentBusy(true);
    try {
      await apiIm.bindAgent(id);
      setChatAgentId(id);
    } catch (e) {
      setError(`切换伙伴失败：${(e as Error).message}`);
    } finally {
      setAgentBusy(false);
    }
  };

  const active = cfg?.configured === true && cfg.enabled;

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <header className="mb-5">
        <div className="text-xs text-ink3">官方接口 · 零 12 小时断联</div>
        <h1 className="text-2xl font-semibold tracking-tight text-ink">IM 通道</h1>
      </header>

      {error && (
        <p className="mb-4 rounded-lg border border-warm/40 bg-warm2/50 px-3 py-2 text-xs leading-relaxed text-warm">{error}</p>
      )}
      {notice && (
        <p className="mb-4 rounded-lg border border-accent/30 bg-accent3/60 px-3 py-2 text-xs leading-relaxed text-accent">{notice}</p>
      )}

      <div className="rounded-xl border border-line bg-surface p-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-accent3 text-accent">微</div>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-semibold text-ink">微信通道（企业微信插件）</div>
            <div className="text-xs text-ink3">双向对话 + 定时提醒全部直达个人微信同一聊天框，永不断联</div>
          </div>
          {cfg === null ? (
            <span className="text-xs text-ink3">读取中…</span>
          ) : active ? (
            <span className="rounded-full bg-accent3 px-2.5 py-1 text-xs text-accent">已启用</span>
          ) : cfg.configured ? (
            <span className="rounded-full bg-warm2 px-2.5 py-1 text-xs text-warm">已停用</span>
          ) : (
            <span className="rounded-full bg-surface2 px-2.5 py-1 text-xs text-ink3">未配置</span>
          )}
        </div>

        {cfg !== null && (
          <div className="mt-4 space-y-3 border-t border-line pt-4">
            {cfg.configured && (
              <div className="grid grid-cols-2 gap-2 rounded-lg bg-surface2/60 px-3 py-2 text-xs text-ink3">
                <div>最近入站：{fmtTime(cfg.lastInboundTs)}</div>
                <div>最近推送：{fmtTime(cfg.lastPushTs)}</div>
                {cfg.lastPushErr && <div className="col-span-2 text-warm">最近推送错误：{cfg.lastPushErr}</div>}
              </div>
            )}

            <div>
              <div className="mb-1 text-xs font-medium text-ink2">专属回调 URL（填入企业微信「接收消息 → 设置 API 接收」）</div>
              <div className="flex gap-2">
                <input className={`${inputCls} font-mono text-xs`} readOnly value={callbackUrl} />
                <button
                  type="button"
                  className="shrink-0 rounded-lg border border-line bg-surface px-3 py-2 text-xs font-medium text-ink2 hover:bg-surface2"
                  onClick={() => void copyCallback()}
                >
                  {copied ? "已复制" : "复制"}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs text-ink2">CorpID（企业 ID）</label>
                <input className={inputCls} placeholder="ww..." value={corpId} onChange={(e) => setCorpId(e.target.value)} />
              </div>
              <div>
                <label className="mb-1 block text-xs text-ink2">AgentId（应用 ID）</label>
                <input className={inputCls} placeholder="1000002" value={agentId} onChange={(e) => setAgentId(e.target.value)} />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs text-ink2">
                应用 Secret {cfg.hasSecret && <span className="text-ink3">（已保存，留空则保持不变）</span>}
              </label>
              <input
                className={inputCls}
                type="password"
                placeholder={cfg.hasSecret ? "••••••••" : "自建应用 Secret"}
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs text-ink2">
                  回调 Token {cfg.hasToken && <span className="text-ink3">（已保存）</span>}
                </label>
                <input
                  className={inputCls}
                  type="password"
                  placeholder={cfg.hasToken ? "••••••••" : "随机 Token"}
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-ink2">
                  EncodingAESKey {cfg.hasAesKey && <span className="text-ink3">（已保存）</span>}
                </label>
                <input
                  className={inputCls}
                  type="password"
                  placeholder={cfg.hasAesKey ? "••••••••" : "43 位 Base64 密钥"}
                  value={encodingAesKey}
                  onChange={(e) => setEncodingAesKey(e.target.value)}
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs text-ink2">允许互动的企微 UserID（多个用逗号分隔，首个用于主动提醒）</label>
              <input className={inputCls} placeholder="例如：Lathan" value={allowUser} onChange={(e) => setAllowUser(e.target.value)} />
            </div>

            <div className="flex items-center justify-between gap-3 pt-1">
              <label className="flex items-center gap-2 text-sm text-ink2">
                <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                启用该通道
              </label>
              <div className="flex gap-2">
                {cfg.configured && (
                  <>
                    <button
                      type="button"
                      className="rounded-lg border border-line bg-surface px-3 py-2 text-xs font-medium text-ink2 hover:bg-surface2 disabled:opacity-50"
                      disabled={busy || testing}
                      onClick={() => void remove()}
                    >
                      清除
                    </button>
                    <button
                      type="button"
                      className="rounded-lg border border-accent/40 bg-accent3/60 px-3 py-2 text-xs font-medium text-accent hover:opacity-90 disabled:opacity-50"
                      disabled={busy || testing}
                      onClick={() => void testPush()}
                    >
                      {testing ? "发送中…" : "测试推送"}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="rounded-lg bg-accent2 px-4 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                  disabled={busy}
                  onClick={() => void save()}
                >
                  {busy ? "保存中…" : "保存配置"}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-line pt-3">
              <span className="shrink-0 text-sm text-ink2">对话伙伴</span>
              <select
                className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink"
                value={chatAgentId ?? ""}
                disabled={agentBusy}
                onChange={(e) => void pickAgent(e.target.value === "" ? null : e.target.value)}
              >
                <option value="">默认助手</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}
      </div>

      <div className="mt-5 rounded-xl border border-line bg-surface/60 p-4 text-xs leading-relaxed text-ink3">
        <div className="mb-1.5 font-semibold text-ink2">3 步在个人微信里使用（免费，无需装企业微信 App）</div>
        <ol className="list-decimal space-y-1 pl-4">
          <li>免费注册个人企业微信，在后台「应用管理」创建自建应用，记下 CorpID、AgentId 和 Secret；在「企业可信 IP」填入服务器公网 IP。</li>
          <li>在本页先保存一次（可先随机填 Token / EncodingAESKey），再将上方专属回调 URL、Token、EncodingAESKey 填入自建应用的「接收消息 → 设置 API 接收」完成校验。</li>
          <li>在企业微信后台「我的企业 → 微信插件」用个人微信扫码关注并开启接收消息，之后聊天与全部定时提醒都会直达个人微信且不会再 12 小时断联。</li>
        </ol>
      </div>
    </div>
  );
}
