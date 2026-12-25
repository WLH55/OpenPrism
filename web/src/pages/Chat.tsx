import { useCallback, useEffect, useRef, useState } from "react";
import { api, api2, imageSrcOf, openConversationStream, type AgentLoose, type BlockLoose, type ConversationEntry, type ConversationMetaLoose, type FaceLoose, type LiveEventLoose, type ModelProvider, type SessionEventLoose, type SkillLoose } from "../api";
import { takeChatPrefill } from "../prefill";
import { CheckSolidIcon, ChevronDownIcon, CloseIcon, SlidersIcon, StopIcon, SwitchPartnerIcon } from "../icons";
import { FaceAvatar } from "../components/FaceEditor";
import { AttachmentTray, toAttachmentInputs, type PendingAttachment } from "../components/Attachments";
import { Markdown } from "../markdown";
import { useLightbox } from "../lightbox";

/** 历史分段加载的每页条数（2026-09-23）：首屏取最近一段，触顶续取更早一段 */
const EVENTS_PAGE_SIZE = 50;

/** 渲染项：从会话日志事件折叠出的 UI 气泡/回执/切换分割线 */
type RenderItem =
  | { kind: "user"; key: string; text: string; images: BlockLoose[]; files: string[] }
  | { kind: "assistant"; key: string; text: string; reasoning: string; agentId?: string; interrupted?: boolean; model?: string }
  | { kind: "receipt"; key: string; name: string; ok: boolean; text: string; artifacts?: { sid: string; ref: string; name: string; mediaType: string }[] }
  | { kind: "turn-error"; key: string }
  | { kind: "switch"; key: string; label: string };

/** 工具回执文本拆出产物标记行（skill_exec 的 render 约定：〔artifact〕sid|ref|name|mediaType|size） */
function parseReceiptContent(raw: string): { text: string; artifacts: { sid: string; ref: string; name: string; mediaType: string }[] } {
  const lines = raw.split("\n");
  const artifacts = lines
    .filter((line) => line.startsWith("〔artifact〕"))
    .map((line) => {
      const [sid, ref, name, mediaType] = line.replace("〔artifact〕", "").split("|");
      return { sid: sid ?? "", ref: ref ?? "", name: name ?? "", mediaType: mediaType ?? "" };
    })
    .filter((a) => a.sid !== "" && a.ref !== "");
  const text = lines.filter((line) => !line.startsWith("〔artifact〕")).join("\n");
  return { text, artifacts };
}

/** 等待队列条目（2026-09-27）：AI 输出期间发送的消息（文本 + 附件），排队在输入框上方 */
type QueuedMessage = { key: string; text: string; attachments: PendingAttachment[] };

function foldEvents(
  events: SessionEventLoose[],
  switches: { ts: number; agentId: string }[] = [],
  agentName: (id: string) => string,
  agentIdAt: (ts: number | undefined) => string | undefined,
): RenderItem[] {
  const items: RenderItem[] = [];
  // 模型身份标记（2026-10-19 模型身份可见性）：request/header 指纹变化才落一条，
  // 该 header 之后至下一条 header 之前的 assistant 消息都挂同一个 model（区间映射）
  let currentModel: string | undefined;
  for (const event of events) {
    // 切换分割线：插到第一条晚于切换时刻的事件前（D4.2 消息归属可视）
    for (const sw of switches) {
      if ((event.ts ?? 0) >= sw.ts && !items.some((i) => i.kind === "switch" && i.key === `sw-${sw.ts}`)) {
        items.push({ kind: "switch", key: `sw-${sw.ts}`, label: `${agentName(sw.agentId)} 加入对话` });
      }
    }
    if (event.type === "user/message") {
      const blocks = event.message?.content ?? [];
      items.push({
        kind: "user",
        key: `u${event.seq}`,
        text: blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join(""),
        images: blocks.filter((b) => b.type === "image"),
        files: blocks.filter((b) => b.type === "file").map((b) => b.name ?? "附件"),
      });
    } else if (event.type === "assistant/message") {
      const text = (event.message?.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("");
      items.push({
        kind: "assistant",
        key: `a${event.seq}`,
        text: text || "…",
        reasoning: event.message?.reasoning ?? "",
        agentId: agentIdAt(event.ts),
        interrupted: event.message?.interrupted === true,
        ...(currentModel !== undefined ? { model: currentModel } : {}),
      });
    } else if (event.type === "tool/call") {
      items.push({ kind: "receipt", key: `t${event.id}`, name: event.name ?? "?", ok: true, text: "执行中…" });
    } else if (event.type === "tool/result") {
      const pending = [...items].reverse().find((i) => i.kind === "receipt" && i.key === `t${event.id}`);
      if (pending && pending.kind === "receipt") {
        const rawText = typeof event.uiSummary === "string" && event.uiSummary !== ""
          ? event.uiSummary
          : (event.content ?? []).map((b) => b.text ?? "").join("");
        const parsed = parseReceiptContent(rawText);
        pending.ok = !event.isError;
        pending.text = parsed.text || (event.isError ? "失败" : "完成");
        if (parsed.artifacts.length > 0) pending.artifacts = parsed.artifacts;
      }
    } else if (event.type === "request/header") {
      if (event.model !== undefined && event.model !== "") currentModel = event.model;
    } else if (event.type === "turn/end" && event.reason === "error") {
      // 失败回合持久标记：错误详情只在直播流里（不落日志），重载后至少留痕
      items.push({ kind: "turn-error", key: `te${event.seq}` });
    }
  }
  return items;
}

export function Chat({
  conversations,
  reloadConversations,
  activeConvId,
  setActiveConvId,
  username,
  userFace,
}: {
  conversations: ConversationEntry[];
  reloadConversations: () => Promise<ConversationEntry[]>;
  activeConvId: string | null;
  setActiveConvId: (id: string | null) => void;
  username: string;
  userFace: FaceLoose;
}) {
  const [agents, setAgents] = useState<AgentLoose[]>([]);
  const [currentAgentId, setCurrentAgentId] = useState<string | undefined>(undefined);
  const [providers, setProviders] = useState<ModelProvider[]>([]);
  const [globalActiveId, setGlobalActiveId] = useState<string | null>(null);
  const [modelProviderId, setModelProviderId] = useState<string | undefined>(undefined);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [items, setItems] = useState<RenderItem[]>([]);
  // 流式中的增量（turn 结束后以日志为准清空）
  const [stream, setStream] = useState<{ reasoning: string; text: string } | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  // AI 正在输出（2026-09-27 打断与排队）：SSE status/turn-end 事件驱动，发送按钮据此变形
  const [generating, setGenerating] = useState(false);
  // 等待队列：AI 输出期间发送的消息暂存于此，回复完成后按入队顺序自动发出
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  const openImage = useLightbox();
  // 思维链开关：显示 + 生成双语义——对支持思考参数的模型（智谱 coding 等）随消息下发 thinking，
  // 档位持久化在本地（不写会话，跨设备各管各的）；默认开（沿用原显示开关的缺省）
  const [showReasoning, setShowReasoning] = useState(() => {
    try {
      return localStorage.getItem("op-thinking") !== "0";
    } catch {
      return true;
    }
  });
  const toggleReasoning = (on: boolean) => {
    setShowReasoning(on);
    try {
      localStorage.setItem("op-thinking", on ? "1" : "0");
    } catch {
      /* 无 localStorage 也无妨 */
    }
  };
  const [pickerOpen, setPickerOpen] = useState(false);
  // /技能名 自动补全（2026-10-21 手动调用；同日绑定裁决收口）：只弹当前伙伴绑定的可用技能——绑定才可见可用
  const [slashSkills, setSlashSkills] = useState<SkillLoose[]>([]);
  const [slashActive, setSlashActive] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const slashQuery = /^\/([^\s]*)$/.exec(input);
  // 绑定才可见：当前伙伴绑定集内且名称匹配的可用技能（2026-10-21 绑定裁决，与目录层同口径）
  const boundSkillIds = new Set(agents.find((a) => a.id === currentAgentId)?.binding.skills ?? []);
  const slashMatches =
    slashQuery && !slashDismissed
      ? slashSkills
          .filter((s) => boundSkillIds.has(s.id) && s.name.toLowerCase().includes(slashQuery[1]!.toLowerCase()))
          .slice(0, 6)
      : [];
  const slashIndex = Math.min(slashActive, Math.max(slashMatches.length - 1, 0));
  // 窄屏「会话设置」面板（模型 / 思维链 / 切换伙伴收进来；桌面这三件在头部一行摆开）
  const [sessionPanel, setSessionPanel] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = activeConvId;
  // SSE 回调要读最新值的镜像（activeIdRef 同款模式）：队列、自动出队的在途标记、发送管线
  const queueRef = useRef<QueuedMessage[]>([]);
  const flushInFlightRef = useRef(false);
  const deliverRef = useRef<(text: string, attachments: PendingAttachment[]) => Promise<boolean>>(async () => false);

  const agentName = useCallback(
    (id: string): string => agents.find((a) => a.id === id)?.name ?? "新伙伴",
    [agents],
  );
  const currentAgent = agents.find((a) => a.id === currentAgentId);

  // 分段加载的载入态（2026-09-23）：loadedRef = 已载事件（升序）；historyEnd = 更早的历史已全部载入
  const loadedRef = useRef<SessionEventLoose[]>([]);
  const loadedCidRef = useRef<string | null>(null);
  const switchesRef = useRef<{ ts: number; agentId: string }[]>([]);
  const agentIdAtRef = useRef<(ts: number | undefined) => string | undefined>(() => undefined);
  const historyEndRef = useRef(true);
  const loadingOlderRef = useRef(false);
  const keepScrollRef = useRef(false);
  const pendingHeightRef = useRef(0);
  const [historyEnd, setHistoryEnd] = useState(true);

  const loadEvents = useCallback(
    async (cid: string) => {
      const [tail, meta] = await Promise.all([
        api.conversationEvents(cid, { limit: EVENTS_PAGE_SIZE }),
        api2.convMeta(cid).catch(() => ({ switches: [] as { ts: number; agentId: string }[] }) as ConversationMetaLoose),
      ]);
      if (loadedCidRef.current !== cid) {
        loadedRef.current = []; // 换会话：丢弃上一会话已载的事件
        loadedCidRef.current = cid;
      }
      // 已向上翻出的更早事件保留（回合结束重放日志时 tail 会刷新，老段不能丢）
      const firstSeq = tail.length > 0 ? (tail[0]!.seq ?? 0) : 0;
      const older = loadedRef.current.filter((e) => (e.seq ?? 0) < firstSeq);
      const merged = older.concat(tail);
      loadedRef.current = merged;
      switchesRef.current = meta.switches;
      const agentIdAt = (ts: number | undefined) => {
        // 消息归属：按切换时刻取最近一次加入的伙伴；没有切换记录时以会话当前伙伴为准
        if (meta.switches.length === 0) return meta.agentId;
        if (ts === undefined) return meta.switches[meta.switches.length - 1]!.agentId;
        let hit: string | undefined;
        for (const sw of meta.switches) if (sw.ts <= ts) hit = sw.agentId;
        return hit;
      };
      agentIdAtRef.current = agentIdAt;
      // tail 不足一页或已顶到 seq 0 = 更早的历史全部载入
      const end = tail.length < EVENTS_PAGE_SIZE || firstSeq <= 0;
      historyEndRef.current = end;
      setHistoryEnd(end);
      setItems(foldEvents(merged, meta.switches, agentName, agentIdAt));
      setCurrentAgentId(meta.agentId);
      setModelProviderId(meta.modelProviderId);
    },
    [agentName],
  );

  /** 触顶续取更早一段：合并后按滚动高度差回补位置，阅读处不跳 */
  const loadOlder = useCallback(
    async (cid: string) => {
      if (loadingOlderRef.current || historyEndRef.current || loadedCidRef.current !== cid) return;
      const loaded = loadedRef.current;
      const before = loaded.length > 0 ? (loaded[0]!.seq ?? 0) : 0;
      if (before <= 0) {
        historyEndRef.current = true;
        setHistoryEnd(true);
        return;
      }
      loadingOlderRef.current = true;
      try {
        const older = await api.conversationEvents(cid, { before, limit: EVENTS_PAGE_SIZE });
        if (older.length === 0) {
          historyEndRef.current = true;
          setHistoryEnd(true);
          return;
        }
        if (scrollRef.current) pendingHeightRef.current = scrollRef.current.scrollHeight;
        keepScrollRef.current = true;
        loadedRef.current = older.concat(loaded);
        setItems(foldEvents(loadedRef.current, switchesRef.current, agentName, agentIdAtRef.current));
        if (older.length < EVENTS_PAGE_SIZE) {
          historyEndRef.current = true;
          setHistoryEnd(true);
        }
      } finally {
        loadingOlderRef.current = false;
      }
    },
    [agentName],
  );

  useEffect(() => {
    void api2
      .listAgents()
      .then(setAgents)
      .catch(() => undefined);
  }, []);

  // 技能卡片「使用」预填 /技能名（2026-10-21）；挂载时取走一次
  useEffect(() => {
    const prefill = takeChatPrefill();
    if (prefill !== "") setInput(prefill);
  }, []);

  useEffect(() => {
    void api
      .getModels()
      .then((result) => {
        setProviders(result.providers);
        setGlobalActiveId(result.activeId);
      })
      .catch(() => undefined);
  }, []);

  // 首次敲 / 时拉一次可用技能列表（ready 且启用；之后缓存），同时刷新伙伴列表——
  // 绑定集从最新伙伴数据现算（绑定可能在伙伴页改过），过滤在渲染处按当前会话伙伴算
  useEffect(() => {
    if (input.startsWith("/") && slashSkills.length === 0) {
      void api2
        .listAgents()
        .then(setAgents)
        .catch(() => undefined);
      void api2
        .listSkills()
        .then((all) => setSlashSkills(all.filter((s) => (s.status ?? "ready") === "ready" && (s.enabled ?? true))))
        .catch(() => undefined);
    }
  }, [input, slashSkills.length]);

  /** 实际发送一条消息（2026-09-27 从 send 抽出，队列出队复用）：乐观插本地气泡；失败撤泡 + 提示，内容回退由调用方决定 */
  const deliver = async (text: string, outgoing: PendingAttachment[]): Promise<boolean> => {
    if (!activeConvId) return false;
    const localKey = `local-${Date.now()}`;
    setItems((prev) => [
      ...prev,
      {
        kind: "user",
        key: localKey,
        text,
        images: outgoing.filter((item) => item.kind === "image").map((item) => ({ type: "image", mediaType: item.mediaType, data: item.dataBase64 })),
        files: outgoing.filter((item) => item.kind === "file").map((item) => item.name),
      },
    ]);
    try {
      await api.sendMessage(activeConvId, text, toAttachmentInputs(outgoing), showReasoning);
      return true;
    } catch (e) {
      const error = e as Error & { status?: number; code?: string };
      setItems((prev) => prev.filter((item) => item.key !== localKey));
      if (error.code === "model_not_configured") setBanner("还没有配置模型——去左下角菜单「模型接入」填 baseURL / API Key / 模型");
      else if (error.code === "model_not_multimodal") setComposerError(error.message);
      else setBanner(`发送失败：${error.message}`);
      return false;
    }
  };
  deliverRef.current = deliver;

  /**
   * 回合收尾（turn-end / status idle / error / budget-exhausted）：置闲 + 幂等出队队首。
   * 在途标记保证同一收尾事件只发一条（turn-end 与 status idle 常背靠背到达）；
   * 发送失败退回队首——此时无回合在跑，不会再触发自动发送，等用户处理。
   */
  const settleAndFlush = () => {
    setGenerating(false);
    if (flushInFlightRef.current) return;
    const next = queueRef.current[0];
    if (!next) return;
    flushInFlightRef.current = true;
    queueRef.current = queueRef.current.slice(1);
    setQueue(queueRef.current);
    void deliverRef.current(next.text, next.attachments).then((ok) => {
      flushInFlightRef.current = false;
      if (!ok) {
        queueRef.current = [next, ...queueRef.current];
        setQueue(queueRef.current);
      }
    });
  };

  /** 点击发送：空闲直接发；AI 输出中入等待队列（回复完成后自动发出，可立即发送/删除） */
  const send = () => {
    const text = input.trim();
    if ((text === "" && attachments.length === 0) || !activeConvId) return;
    // 手动压缩命令（2026-10-19）：精确匹配 /compact 时不发给 AI，直接触发压缩（结果横幅提示，SSE 事件到达时覆盖为同文案）
    if (text === "/compact" && attachments.length === 0) {
      setInput("");
      setComposerError(null);
      void api
        .compactConversation(activeConvId)
        .then(() => setBanner("已压缩：较早的对话已摘要化"))
        .catch((e: Error) => setBanner(`压缩失败：${e.message}`));
      return;
    }
    setInput("");
    setAttachments([]);
    setComposerError(null);
    if (generating) {
      queueRef.current = [...queueRef.current, { key: `q-${Date.now()}`, text, attachments }];
      setQueue(queueRef.current);
      return;
    }
    void deliver(text, attachments).then((ok) => {
      // 发送失败：把内容还给输入区，用户改完模型就能直接重发
      if (!ok) {
        setInput(text);
        setAttachments(attachments);
      }
    });
  };

  /** 停止 AI 输出：中止当前回合（已生成的部分保留并标「已中止」） */
  const stopGenerating = async () => {
    if (!activeConvId) return;
    try {
      await api.stopConversation(activeConvId);
    } catch {
      /* 停止失败静默：以 SSE 事件为准，回合结束会自行收尾 */
    }
  };

  /** 队列条目「立即发送」：先中止当前输出，随后立即发出；失败退回队列 */
  const sendQueuedNow = async (item: QueuedMessage) => {
    queueRef.current = queueRef.current.filter((q) => q.key !== item.key);
    setQueue(queueRef.current);
    if (generating) await stopGenerating();
    const ok = await deliver(item.text, item.attachments);
    if (!ok) {
      queueRef.current = [item, ...queueRef.current.filter((q) => q.key !== item.key)];
      setQueue(queueRef.current);
    }
  };

  /** 队列条目「删除」：取消这段待发内容 */
  const removeQueued = (key: string) => {
    queueRef.current = queueRef.current.filter((q) => q.key !== key);
    setQueue(queueRef.current);
  };

  // 会话的确保与选中在壳子完成；此处只订阅当前会话
  useEffect(() => {
    // 换会话/删光会话（activeConvId 变 null 而 Chat 仍挂载）：清流式残留与等待队列——
    // 队列是原会话的待发内容，不能带去新会话，也不能挂在无会话的空界面上
    setStream(null);
    setGenerating(false);
    queueRef.current = [];
    setQueue([]);
    if (!activeConvId) return;
    void loadEvents(activeConvId).catch(() => undefined);
    const close = openConversationStream(activeConvId, (event: LiveEventLoose) => {
      if (activeIdRef.current !== activeConvId) return;
      if (event.type === "status") {
        // 连接时服务端先推当前状态；断线重连也会重推（此处出队幂等，不会重发）
        if (event.status === "running") setGenerating(true);
        else settleAndFlush();
      } else if (event.type === "reasoning-delta") {
        setStream((s) => ({ reasoning: (s?.reasoning ?? "") + (event.text ?? ""), text: s?.text ?? "" }));
      } else if (event.type === "text-delta") {
        setStream((s) => ({ reasoning: (s?.reasoning ?? ""), text: (s?.text ?? "") + (event.text ?? "") }));
      } else if (event.type === "assistant") {
        // 最终消息以日志为准，先把增量清掉；turn-end 时统一重放
        setStream(null);
      } else if (event.type === "turn-end" || event.type === "error" || event.type === "budget-exhausted") {
        setStream(null);
        if (event.type === "error") {
          setBanner(
            event.error === "model_not_configured"
              ? "还没有配置模型——去左下角菜单「模型接入」填 baseURL / API Key / 模型"
              : `回复失败：${event.error ?? "未知错误"}`,
          );
        } else if (event.type === "turn-end" && event.reason === "error") {
          // error 事件先到时已带详情；直播断线错过 error 的场景在这里兜底
          setBanner((cur) => cur ?? "这一回合回复失败");
        } else {
          setBanner(null);
        }
        void loadEvents(activeConvId).catch(() => undefined);
        // 首回合后自动命名（后端只对默认标题生效）；失败静默，标题回退为消息截断
        void api
          .autoTitle(activeConvId)
          .then(() => reloadConversations())
          .catch(() => undefined);
        settleAndFlush();
      } else if (event.type === "compaction") {
        // 压缩结果（2026-10-19 手动压缩入口）：AI 工具路径的压缩发生在回合结束后（接口无法同步返回），结果经此到达；
        // 自动压缩（阈值触发）完成同样提示——压缩透明化，用户可感知上下文何时被摘要。
        // 失败原因的两条 harness 内部错误转可读中文（与 HTTP 入口 compactNow 同口径）
        const raw = event.error;
        const reason =
          raw === undefined
            ? undefined
            : raw.includes("nothing compressible")
              ? "会话还太短，暂时没有可压缩的内容"
              : raw.includes("shrink")
                ? "摘要没能小于原历史，请稍后再试"
                : raw;
        setBanner(event.ok ? "已压缩：较早的对话已摘要化" : `压缩失败：${reason ?? "未知错误"}`);
      } else if (event.type === "tool-call") {
        setItems((prev) => [
          ...prev,
          { kind: "receipt", key: `live-${event.id}`, name: event.name ?? "?", ok: true, text: "执行中…" },
        ]);
      } else if (event.type === "tool-result") {
        setItems((prev) =>
          prev.map((item) => {
            if (!(item.kind === "receipt" && (item.key === `live-${event.id}` || item.key === `t${event.id}`))) return item;
            const rawText = typeof event.uiSummary === "string" && event.uiSummary !== ""
              ? event.uiSummary
              : (event.content ?? []).map((b) => b.text ?? "").join("");
            const parsed = parseReceiptContent(rawText);
            return {
              ...item,
              ok: !event.isError,
              text: parsed.text || (event.isError ? "失败" : "完成"),
              ...(parsed.artifacts.length > 0 ? { artifacts: parsed.artifacts } : {}),
            };
          }),
        );
      }
    });
    return close;
  }, [activeConvId, loadEvents]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (keepScrollRef.current) {
      // 续取了更早一段：回补 prepend 增加的高度，视口停在原阅读处
      keepScrollRef.current = false;
      el.scrollTop = el.scrollHeight - pendingHeightRef.current;
      return;
    }
    el.scrollTo({ top: el.scrollHeight });
  }, [items, stream]);

  // 点外部收起伙伴/模型下拉
  useEffect(() => {
    const onDoc = (event: MouseEvent) => {
      if (!headerRef.current?.contains(event.target as Node)) {
        setPickerOpen(false);
        setModelPickerOpen(false);
        setSessionPanel(false);
      }
    };
    document.addEventListener("click", onDoc);
    return () => document.removeEventListener("click", onDoc);
  }, []);

  const pickPartner = async (id: string) => {
    setPickerOpen(false);
    if (!activeConvId || id === (currentAgentId ?? "")) return;
    if (id === "") {
      // 切回默认助手：后端 meta.agentId 置空语义暂缺——与旧实现一致 no-op
      setBanner("会话中途切回默认助手暂不支持——请新建一个对话");
      return;
    }
    try {
      await api2.switchAgent(activeConvId, id);
      setCurrentAgentId(id);
      await loadEvents(activeConvId);
    } catch (err) {
      setBanner(`切换失败：${(err as Error).message}`);
    }
  };

  // 会话级模型绑定：null = 跟随全局激活（后端弃池，下一回合按新模型装配）
  const pickModel = async (providerId: string | null) => {
    setModelPickerOpen(false);
    if (!activeConvId || providerId === (modelProviderId ?? null)) return;
    try {
      await api2.setConversationModel(activeConvId, providerId);
      setModelProviderId(providerId ?? undefined);
    } catch (err) {
      setBanner(`切换模型失败：${(err as Error).message}`);
    }
  };

  const partnerAvatar = (name: string, warm = false) => (
    <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${warm ? "bg-warm2 text-warm" : "bg-accent3 text-accent"}`}>
      {name.slice(0, 1)}
    </span>
  );

  const boundProvider = modelProviderId !== undefined ? providers.find((p) => p.id === modelProviderId) : undefined;
  const agentDefaultProvider = currentAgent?.identity?.modelProviderId ? providers.find((p) => p.id === currentAgent.identity.modelProviderId) : undefined;
  const globalProvider = globalActiveId !== null ? providers.find((p) => p.id === globalActiveId) : undefined;
  const effectiveProvider = boundProvider ?? agentDefaultProvider ?? globalProvider;
  const modelShortLabel = effectiveProvider ? `${effectiveProvider.platform || "自定义"} · ${effectiveProvider.model}` : "未配置模型";
  const windowLabel = (p: ModelProvider): string => (p.contextWindow === null ? "默认 64K" : `${Math.round(p.contextWindow / 1000)}K`);
  // 图片能不能发，取决于当前生效的模型（会话绑定 → 伙伴默认 → 全局）
  const modelSupportsImages = effectiveProvider?.multimodal === true;
  const imageBlockedHint = effectiveProvider
    ? `当前模型 ${effectiveProvider.model} 不支持图片识别`
    : "还没有配置模型";

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-surface">
      {/* 聊天主区（会话列表在壳子左侧栏） */}
      <main className="flex min-w-0 flex-1 flex-col">
        {/* 头部：当前伙伴 + 思维链开关 + 切换伙伴 */}
        <header className="relative flex items-center justify-between border-b border-line px-4 py-3" ref={headerRef}>
          <button
            className="flex items-center gap-2 rounded-lg px-1.5 py-1 transition hover:bg-surface2"
            onClick={(e) => { e.stopPropagation(); setPickerOpen(!pickerOpen); }}
          >
            {currentAgent ? <FaceAvatar name={currentAgent.name} face={currentAgent.identity} size={32} /> : partnerAvatar("助")}
            <div className="text-left">
              <div className="flex items-center gap-1 text-sm font-semibold text-ink">
                <span>{currentAgent?.name ?? "默认助手"}</span>
                <ChevronDownIcon className="h-3.5 w-3.5 text-ink3" />
              </div>
              <div className="text-xs text-ink3">陪你谈心 · 也盯着你进步</div>
            </div>
          </button>
          <div className="flex items-center gap-2">
            <button
              className="hidden max-w-52 items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink transition hover:bg-surface2 md:flex"
              onClick={(e) => { e.stopPropagation(); setPickerOpen(false); setModelPickerOpen(!modelPickerOpen); }}
            >
              <span className="truncate">{modelShortLabel}</span>
              <span className={`shrink-0 rounded px-1 py-0.5 text-[10px] font-normal ${boundProvider ? "bg-accent3 text-accent" : "bg-surface2 text-ink3"}`}>
                {boundProvider ? "本会话" : agentDefaultProvider ? "伙伴默认" : "全局"}
              </span>
              <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-ink3" />
            </button>
            <label className="hidden cursor-pointer items-center gap-2 text-xs text-ink2 md:flex">
              <span>思维链</span>
              <span className="relative inline-block h-5 w-9">
                <input type="checkbox" className="peer sr-only" checked={showReasoning} onChange={(e) => toggleReasoning(e.target.checked)} />
                <span className="absolute inset-0 rounded-full bg-ink3/40 transition peer-checked:bg-accent2" />
                <span className="absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-surface shadow transition peer-checked:translate-x-4" />
              </span>
            </label>
            <button
              className="hidden items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink transition hover:bg-surface2 md:flex"
              onClick={(e) => { e.stopPropagation(); setModelPickerOpen(false); setPickerOpen(!pickerOpen); }}
            >
              <SwitchPartnerIcon className="h-4 w-4 text-ink2" />
              切换伙伴
            </button>
            {/* 窄屏：模型 / 思维链 / 切换伙伴收进这块可展开面板 */}
            <button
              className="flex items-center rounded-lg border border-line bg-surface px-2.5 py-2 text-ink2 transition hover:bg-surface2 md:hidden"
              onClick={(e) => { e.stopPropagation(); setPickerOpen(false); setModelPickerOpen(false); setSessionPanel(!sessionPanel); }}
              title="会话设置"
            >
              <SlidersIcon className="h-4 w-4" />
            </button>
          </div>

          {/* 伙伴切换下拉 */}
          {pickerOpen && (
            <div className="absolute right-4 top-full z-20 mt-1 w-64 overflow-hidden rounded-xl border border-line bg-surface shadow-lg">
              <div className="px-3 py-2.5 text-xs text-ink3">切换伙伴</div>
              <button
                className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition hover:bg-surface2"
                onClick={() => void pickPartner("")}
              >
                {partnerAvatar("助")}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px] font-medium text-ink">默认助手</span>
                  <span className="block text-xs text-ink3">不带人设的基线伙伴</span>
                </span>
                {!currentAgentId && <span className="h-2 w-2 shrink-0 rounded-full bg-accent" />}
              </button>
              {agents.map((agent) => (
                <button
                  key={agent.id}
                  className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition hover:bg-surface2"
                  onClick={() => void pickPartner(agent.id)}
                >
                  {partnerAvatar(agent.name, true)}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[14px] font-medium text-ink">{agent.name}</span>
                    <span className="block text-xs text-ink3">自定义伙伴</span>
                  </span>
                  {currentAgentId === agent.id && <span className="h-2 w-2 shrink-0 rounded-full bg-accent" />}
                </button>
              ))}
            </div>
          )}

          {/* 模型切换下拉（会话级绑定） */}
          {modelPickerOpen && (
            <div className="absolute right-4 top-full z-20 mt-1 w-72 overflow-hidden rounded-xl border border-line bg-surface shadow-lg">
              <div className="px-3 py-2.5 text-xs text-ink3">对话模型（只影响当前会话）</div>
              <button
                className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition hover:bg-surface2"
                onClick={() => void pickModel(null)}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px] font-medium text-ink">自动{agentDefaultProvider ? `（${currentAgent?.name} 默认）` : ""}</span>
                  <span className="block truncate text-xs text-ink3">
                    {(agentDefaultProvider ?? globalProvider)
                      ? `${(agentDefaultProvider ?? globalProvider)!.platform || "自定义"} · ${(agentDefaultProvider ?? globalProvider)!.model}`
                      : "未配置模型"}
                  </span>
                </span>
                {!modelProviderId && <span className="h-2 w-2 shrink-0 rounded-full bg-accent" />}
              </button>
              {providers.map((p) => (
                <button
                  key={p.id}
                  className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition hover:bg-surface2"
                  onClick={() => void pickModel(p.id)}
                >
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-[14px] font-medium text-ink">
                      <span className="truncate">{p.platform || "自定义"}</span>
                      {p.multimodal && <span className="shrink-0 rounded bg-accent3 px-1 py-0.5 text-[10px] font-normal text-accent">图片</span>}
                    </span>
                    <span className="block truncate text-xs text-ink3">
                      {p.model} · 窗口 {windowLabel(p)}
                      {p.hasKey ? "" : " · 未配 Key"}
                    </span>
                  </span>
                  {modelProviderId === p.id && <span className="h-2 w-2 shrink-0 rounded-full bg-accent" />}
                </button>
              ))}
              {providers.length === 0 && (
                <div className="px-3 py-2.5 text-xs text-ink3">还没有配置模型——去左下角菜单「模型接入」新增</div>
              )}
            </div>
          )}

          {/* 窄屏会话设置面板（2026-09-23）：桌面摆在头部一行，窄屏收进这块 */}
          {sessionPanel && (
            <div className="absolute inset-x-0 top-full z-10 space-y-2 border-b border-line bg-surface px-4 py-3 shadow-sm md:hidden">
              <button
                className="flex w-full items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-sm font-medium text-ink"
                onClick={(e) => { e.stopPropagation(); setPickerOpen(false); setModelPickerOpen(!modelPickerOpen); }}
              >
                <span className="truncate">{modelShortLabel}</span>
                <span className={`shrink-0 rounded px-1 py-0.5 text-[10px] font-normal ${boundProvider ? "bg-accent3 text-accent" : "bg-surface2 text-ink3"}`}>
                  {boundProvider ? "本会话" : agentDefaultProvider ? "伙伴默认" : "全局"}
                </span>
                <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-ink3" />
              </button>
              <label className="flex cursor-pointer items-center justify-between text-sm text-ink2">
                <span>思维链</span>
                <span className="relative inline-block h-5 w-9">
                  <input type="checkbox" className="peer sr-only" checked={showReasoning} onChange={(e) => toggleReasoning(e.target.checked)} />
                  <span className="absolute inset-0 rounded-full bg-ink3/40 transition peer-checked:bg-accent2" />
                  <span className="absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-surface shadow transition peer-checked:translate-x-4" />
                </span>
              </label>
              <button
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-2 text-sm font-medium text-ink transition hover:bg-surface2"
                onClick={(e) => { e.stopPropagation(); setModelPickerOpen(false); setPickerOpen(!pickerOpen); }}
              >
                <SwitchPartnerIcon className="h-4 w-4 text-ink2" />
                切换伙伴
              </button>
            </div>
          )}
        </header>

        {banner && (
          <div className="bg-warm2 px-4 py-2 text-sm text-warm">{banner}</div>
        )}

        {/* 消息流 */}
        <div
          className="flex-1 space-y-5 overflow-y-auto overscroll-contain px-4 py-5"
          ref={scrollRef}
          onScroll={() => {
            const el = scrollRef.current;
            if (el && el.scrollTop < 80 && activeConvId) void loadOlder(activeConvId);
          }}
        >
          {!historyEnd && <div className="py-1 text-center text-xs text-ink3">上滑加载更早的消息…</div>}
          {items.map((item) =>
            item.kind === "switch" ? (
              <div key={item.key} className="flex items-center gap-3 text-xs text-ink3">
                <span className="h-px flex-1 bg-line" />
                {item.label}
                <span className="h-px flex-1 bg-line" />
              </div>
            ) : item.kind === "turn-error" ? (
              <div key={item.key} className="flex items-center gap-3 text-xs text-warm">
                <span className="h-px flex-1 bg-line" />
                ⚠️ 这一回合回复失败
                <span className="h-px flex-1 bg-line" />
              </div>
            ) : item.kind === "user" ? (
              <div key={item.key} className="flex justify-end gap-2.5">
                <div className="flex max-w-[85%] flex-col items-end gap-1.5">
                  {item.images.length > 0 && (
                    <div className="flex flex-wrap justify-end gap-1.5">
                      {item.images.map((image, index) => {
                        // 双形态（2026-10-17 媒体膨胀治理）：老事件内联 base64，新事件 blobRef 走接口按需取
                        const src = imageSrcOf(activeConvId ?? "", image);
                        return (
                          <button
                            key={index}
                            type="button"
                            title="点击看大图"
                            className="cursor-zoom-in transition hover:opacity-90"
                            onClick={() => openImage({ src, name: `发送的图片 ${index + 1}` })}
                          >
                            <img src={src} alt="发送的图片" loading="lazy" className="max-h-52 rounded-xl border border-line object-cover" />
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {item.files.length > 0 && (
                    <div className="flex flex-wrap justify-end gap-1.5">
                      {item.files.map((name, index) => (
                        <span key={index} className="rounded-lg border border-line bg-surface2 px-2.5 py-1.5 text-xs text-ink2">
                          📄 {name}
                        </span>
                      ))}
                    </div>
                  )}
                  {item.text !== "" && (
                    <div className="whitespace-pre-wrap rounded-2xl rounded-tr-md bg-accent2 px-4 py-3 text-[15px] leading-relaxed text-white">
                      {item.text}
                    </div>
                  )}
                </div>
                <FaceAvatar name={username} face={userFace} size={32} />
              </div>
            ) : item.kind === "assistant" ? (
              <div key={item.key} className="flex max-w-[85%] gap-2.5">
                {(() => {
                  const speaker = agents.find((a) => a.id === item.agentId);
                  return speaker ? <FaceAvatar name={speaker.name} face={speaker.identity} size={32} /> : partnerAvatar("助");
                })()}
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  {showReasoning && item.reasoning !== "" && (
                    <details className="group">
                      <summary className="cursor-pointer list-none text-xs text-ink3 transition hover:text-ink">思考过程 · 点击展开</summary>
                      <div className="mt-1.5 rounded-lg border-l-2 border-accent bg-accent3/60 px-3 py-2 text-xs leading-relaxed text-ink2">
                        {item.reasoning}
                      </div>
                    </details>
                  )}
                  <div className="rounded-2xl rounded-tl-md bg-surface2 px-4 py-3 text-[15px] leading-relaxed text-ink">
                    <Markdown text={item.text} />
                  </div>
                  {item.interrupted && (
                    <span className="w-fit rounded-md bg-warm2 px-2 py-0.5 text-[11px] text-warm">已中止</span>
                  )}
                  {item.model !== undefined && (
                    <span className="w-fit rounded-md bg-surface2 px-2 py-0.5 text-[11px] text-ink3" title="这条回复的生成模型">{item.model}</span>
                  )}
                </div>
              </div>
            ) : (
              <div key={item.key} className="flex gap-2.5">
                <div className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${item.ok ? "bg-accent3 text-accent" : "bg-warm2 text-warm"}`}>
                  {item.ok ? <CheckSolidIcon className="h-4 w-4" /> : <span className="text-xs font-bold">✕</span>}
                </div>
                <div className="rounded-xl border border-line bg-accent3/50 px-3 py-2 text-sm">
                  <div className="font-medium text-ink">{item.name}</div>
                  <div className="whitespace-pre-wrap text-ink2">{item.text}</div>
                  {item.artifacts !== undefined && item.artifacts.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {item.artifacts.map((artifact) => (
                        <a
                          key={artifact.ref}
                          href={`/api/skills/${artifact.sid}/artifacts/${artifact.ref}`}
                          download
                          className="rounded-md bg-surface px-2 py-1 text-xs text-accent underline-offset-2 transition hover:underline"
                          title={artifact.mediaType}
                        >
                          ⬇ {artifact.name}
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ),
          )}

          {stream && (
            <div className="flex max-w-[85%] flex-col gap-1.5">
              {stream.reasoning !== "" && (
                <details open className="group">
                  <summary className="cursor-pointer list-none text-xs text-ink3">思考中…</summary>
                  <div className="mt-1.5 rounded-lg border-l-2 border-accent bg-accent3/60 px-3 py-2 text-xs leading-relaxed text-ink2">
                    {stream.reasoning}
                  </div>
                </details>
              )}
              {stream.text !== "" && (
                <div className="rounded-2xl rounded-tl-md bg-surface2 px-4 py-3 text-[15px] leading-relaxed text-ink">
                  <Markdown text={stream.text} />
                </div>
              )}
            </div>
          )}
        </div>

        {/* 输入区 */}
        <footer className="border-t border-line px-4 py-3">
          <AttachmentTray
            items={attachments}
            onChange={setAttachments}
            allowImages={modelSupportsImages}
            imageHint={`${imageBlockedHint}——图片发不出去，文字文件仍可上传`}
            onError={setComposerError}
          />
          {composerError && (
            <p className="mb-2 rounded-lg border border-warm/40 bg-warm2/50 px-3 py-2 text-xs leading-relaxed text-warm">{composerError}</p>
          )}
          {/* 等待队列（2026-09-27）：AI 输出期间发送的消息排队于此，回复完成后自动发出；可立即发送或删除 */}
          {queue.map((item) => (
            <div key={item.key} className="mb-1.5 flex items-center gap-2 rounded-xl border border-line bg-surface2 px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-ink">{item.text !== "" ? item.text : `（${item.attachments.length} 个附件）`}</p>
                <p className="text-xs text-ink3">
                  AI 回复完成后自动发送{item.attachments.length > 0 ? ` · ${item.attachments.length} 个附件` : ""}
                </p>
              </div>
              <button
                className="shrink-0 rounded-lg bg-accent2 px-2.5 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 active:scale-[0.98]"
                onClick={() => void sendQueuedNow(item)}
              >
                立即发送
              </button>
              <button
                className="shrink-0 rounded-lg border border-line bg-surface p-1.5 text-ink3 transition hover:bg-surface2 hover:text-ink"
                onClick={() => removeQueued(item.key)}
                title="删除这段待发内容"
              >
                <CloseIcon className="h-4 w-4" />
              </button>
            </div>
          ))}
          <div className="relative flex items-end gap-2">
            {slashMatches.length > 0 && (
              <div className="absolute bottom-full left-0 z-20 mb-2 w-72 overflow-hidden rounded-xl border border-line bg-surface shadow-lg">
                {slashMatches.map((skill, index) => (
                  <button
                    key={skill.id}
                    className={`flex w-full flex-col items-start px-3 py-2 text-left text-sm transition ${index === slashIndex ? "bg-surface2" : ""}`}
                    onMouseEnter={() => setSlashActive(index)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setInput(`/${skill.name} `);
                    }}
                  >
                    <span className="text-ink">/{skill.name}</span>
                    <span className="w-full truncate text-xs text-ink3">{skill.description}</span>
                  </button>
                ))}
              </div>
            )}
            <textarea
              rows={1}
              placeholder="说点什么，或随手记一笔…（📎 可上传图片与文本文件）"
              className="max-h-32 flex-1 resize-none rounded-xl border border-line bg-surface px-3 py-2.5 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
              value={input}
              onChange={(e) => {
                const next = e.target.value;
                setInput(next);
                if (!next.startsWith("/") || next.includes(" ")) setSlashDismissed(false);
              }}
              onKeyDown={(e) => {
                // /技能名 补全浮层开着时：上下选、回车补全、Esc 关闭
                if (slashMatches.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setSlashActive((slashIndex + 1) % slashMatches.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setSlashActive((slashIndex - 1 + slashMatches.length) % slashMatches.length);
                    return;
                  }
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    setInput(`/${slashMatches[slashIndex]!.name} `);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setSlashDismissed(true);
                    return;
                  }
                }
                // isComposing：中文输入法组词时的 Enter 是确认候选词，不是发送
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send();
                }
              }}
            />
            {/* AI 输出中：输入区为空 → 停止键（中止当前回合）；有内容 → 发送（入等待队列） */}
            {generating && input.trim() === "" && attachments.length === 0 ? (
              <button
                className="flex items-center gap-1.5 rounded-xl bg-warm2 px-4 py-2.5 text-sm font-semibold text-warm transition hover:opacity-90 active:scale-[0.98]"
                onClick={() => void stopGenerating()}
                title="停止 AI 输出（保留已生成的部分）"
              >
                <StopIcon className="h-4 w-4" />
                停止
              </button>
            ) : (
              <button
                className="rounded-xl bg-accent2 px-4 py-2.5 text-sm font-semibold text-white transition hover:opacity-90 active:scale-[0.98]"
                onClick={() => send()}
              >
                发送
              </button>
            )}
          </div>
        </footer>
      </main>
    </div>
  );
}
