// 录入工具（D3.4 同源铁律：模型只能经工具写账本；UI 是另一写入方，source 语义不同）。
// 七件（2026-09-29 补 update_plan + 补撤卡）：record_flow / create_plan / update_plan（追加新版本+void 旧记录，planId 稳定）/
// checkin_plan（date/time 可补历史卡）/ query_ledger 只读（limit）/ void_flow（流水作废+打卡撤销）+ cancel_plan 走作废回路。
// 2026-09-30 目标层级下线（SDD 2026-09-30_00-29）：goal 三工具与 goalId 挂载参数移除；what=goals 下线。
// execute 返回 canonical JSON value；render 产出人话文本块（模型输入与 UI 回执共用）。
// 2026-11-13 守则段级注入：工具在注册处声明归属域（AppTool.domain），persona.ts 守则段表按域条件注入——
// 工具名与守则段的关联只有这一处真相（改工具名/加工具标对 domain 即跟随，守则段不列工具名）。

import { randomUUID } from "node:crypto";
import type { ContentBlock, ToolDefinition } from "../harness/index";
import { todayView } from "./fold";
import { mergePlanUpdate, normalizeWeekdays, parseAt, PLAN_DETAILS_MAX_CHARS } from "./plans";

/** 计划 ID 容错解析：精确 → 补 plan- 前缀 → 唯一前缀匹配；找不到则列出至多 5 条活跃计划供模型自纠错 */
function resolvePlanId(ledger: Ledger, rawId: string): PlanRecord {
  const input = rawId.trim();
  if (input === "") throw new Error("planId 不能为空");
  const plans = ledger.activeRecords().filter((r): r is PlanRecord => r.kind === "plan");
  const exact = plans.find((p) => p.planId === input);
  if (exact) return exact;
  const prefixed = input.startsWith("plan-") ? undefined : plans.find((p) => p.planId === `plan-${input}`);
  if (prefixed) return prefixed;
  const bare = input.startsWith("plan-") ? input.slice(5) : input;
  const matches =
    bare.length >= 4
      ? plans.filter((p) => p.planId.startsWith(input) || p.planId.startsWith(`plan-${bare}`))
      : [];
  if (matches.length === 1) return matches[0]!;
  const candidates = plans.slice(0, 5).map((p) => `${p.title}(${p.planId})`).join("、");
  if (matches.length > 1) {
    throw new Error(`planId "${rawId}" 匹配到多个计划：${matches.slice(0, 5).map((p) => `${p.title}(${p.planId})`).join("、")}`);
  }
  throw new Error(`planId "${rawId}" 不存在${candidates ? `，当前活跃计划示例：${candidates}` : "（当前无活跃计划）"}`);
}

function formatFlowLocalTime(ts: number, tzMin: number): string {
  const shifted = new Date(ts + tzMin * 60000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`;
}
import type { Ledger, LedgerActor, PlanRecord } from "./ledger";

/** 工具域：装配处按此派生在场域集合，守则段表（persona.ts RULE_SEGMENTS）据此条件注入 */
export type ToolDomain = "ledger" | "task" | "scene" | "widget" | "memory" | "skill";

/** app 层工具 = harness ToolDefinition + 可选域标注（域是 app 概念，不进 harness 类型） */
export type AppTool = ToolDefinition & { domain?: ToolDomain };

export interface LedgerToolsDeps {
  ledger: Ledger;
  now: () => number;
  /** 会话归属（D4.2：账本凭据按消息归属的伙伴记录） */
  actor?: () => LedgerActor;
  /** 用户档案时区（分钟；2026-09-29）：today/goals 视图与 flows 日期过滤按用户钟面折叠；缺省 0（UTC，测试口径） */
  tzOffsetMinutes?: () => number;
}

export function createLedgerTools(deps: LedgerToolsDeps): AppTool[] {
  const { ledger, now } = deps;
  const tz = () => deps.tzOffsetMinutes?.() ?? 0;
  const actor = () => ({ ...(deps.actor?.() ?? {}), agentName: deps.actor?.().agentName ?? "助手" });
  // 写入类工具统一以注入时钟落账（确定性；ts = 事件时刻）
  const append = (record: Parameters<Ledger["append"]>[0]) => ledger.append(record, now());

  const recordFlow: AppTool = {
    name: "record_flow",
    domain: "ledger",
    timeoutMs: 5_000,
    description: "记一笔生活流水：花钱、吃饭、运动、心情、任何发生的事。需要写入账本时必须调用本工具。",
    parameters: {
      type: "object",
      required: ["category"],
      properties: {
        category: { type: "string", description: "分类，用用户说过的词，如「餐饮」「运动」" },
        note: { type: "string" },
        value: { type: "number", description: "数值（金额或时长等）" },
        unit: { type: "string", description: "单位，如 ¥、分钟、公里" },
        time: { type: "string", description: "发生时刻 HH:mm，缺省为现在" },
      },
    },
    output: {
      schema: {
        type: "object",
        required: ["seq", "time", "category"],
        properties: { seq: { type: "integer" }, time: { type: "integer" }, category: { type: "string" }, value: { type: "number" }, unit: { type: "string" }, note: { type: "string" } },
      },
      render: (_args, value) => {
        const v = value as { seq: number; category: string; value?: number; unit?: string; note?: string };
        const amount = v.value !== undefined ? ` ${v.value}${v.unit ?? ""}` : "";
        const note = v.note ? `（${v.note}）` : "";
        return [{ type: "text", text: `已记一笔「${v.category}」${amount}${note}（#${v.seq}）` }];
      },
      renderForUi: (_args, value) => {
        const v = value as { category: string };
        return `已记一笔「${v.category}」`;
      },
    },
    async execute(args) {
      const input = (args ?? {}) as { category?: string; note?: string; value?: number; unit?: string; time?: string };
      if (typeof input.category !== "string" || input.category.trim() === "") {
        throw new Error("category 必填");
      }
      const time = input.time === undefined ? now() : parseAt(undefined, input.time, now(), tz());
      const record = await append({
        kind: "event",
        source: "agent",
        actor: actor(),
        time,
        category: input.category.trim(),
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.unit !== undefined ? { unit: input.unit } : {}),
      });
      const flow = record as { seq: number; time: number; category: string; value?: number; unit?: string; note?: string };
      return {
        seq: flow.seq,
        time: flow.time,
        category: flow.category,
        ...(flow.value !== undefined ? { value: flow.value } : {}),
        ...(flow.unit !== undefined ? { unit: flow.unit } : {}),
        ...(flow.note !== undefined ? { note: flow.note } : {}),
      };
    },
    isConcurrencySafe: () => false,
  };

  const createPlan: AppTool = {
    name: "create_plan",
    domain: "ledger",
    timeoutMs: 5_000,
    description: "建一个计划/待办：今天要做的事、本周目标、带截止日的任务等。",
    parameters: {
      type: "object",
      required: ["title", "scope"],
      properties: {
        title: { type: "string" },
        scope: {
          type: "string",
          enum: ["day", "week", "month", "year", "ndays", "deadline"],
          description:
            "day | week | month | year | ndays | deadline。周期习惯（每天/每周…重复做的事）用 day/week/month/year 并带 timesPerPeriod（如\"每天背单词\"=day+timesPerPeriod 1、\"每周运动三天\"=week+timesPerPeriod 3）——跨周期自动续期，配额达成才算完成。不带 timesPerPeriod 的 day/week/month/year 是只覆盖创建所在那个周期的一次性计划（\"今天要做的\"=day、\"这周目标\"=week），周期过了就淡出，不要拿它装习惯。ndays=最近 N 天窗口内的一次性冲刺；一次性带截止日的事用 deadline 并填 due（打过一次就算完成，如\"周五前交报告\"）。用户话里没有明确周期也没有截止日就先问一句要哪种，不要猜。",
        },
        due: {
          type: "string",
          description:
            "截止日 YYYY-MM-DD（scope=deadline 必填）。相对期限换算成该周期最后一天：本周内=本周日（周一起算）、本月内=月末、今年内=12-31，以系统注入的今天为准；用户说了具体日期就直接用，不要替他改。",
        },
        ndays: { type: "integer", description: "最近 N 天（scope=ndays 必填）" },
        timesPerPeriod: {
          type: "integer",
          description:
            "每周期目标数（≥1 整数，仅 day/week/month/year）：周期习惯必带。day=每天打卡几次（\"每天喝8杯水\"=8）；week/month/year=每期要覆盖几个不同日子（\"每周运动三天\"=3，同一天打两卡只算 1 天）。",
        },
        weekdays: {
          type: "array",
          items: { type: "integer", minimum: 1, maximum: 7 },
          description: "可选：仅在这些星期执行（1=周一 … 7=周日），如每周二/六有氧填 [2,6]；缺省不限星期。",
        },
        details: {
          type: "string",
          description:
            "执行内容（可选，≤8000 字自由文本）：具体步骤/组数×次数/发力要点/配方/流程等。用户给了具体做法就存进来——之后问\"这个怎么做/今天练什么\"会按它指导执行。改用 update_plan。",
        },
      },
    },
    output: {
      schema: {
        type: "object",
        required: ["planId", "title"],
        properties: { planId: { type: "string" }, title: { type: "string" }, scope: { type: "string" }, timesPerPeriod: { type: "integer" } },
      },
      render: (_args, value) => {
        const v = value as { planId: string; title: string; scope?: string; timesPerPeriod?: number; hasDetails?: boolean };
        const quota = v.timesPerPeriod !== undefined ? `（习惯：${{ day: "每天", week: "每周", month: "每月", year: "每年" }[v.scope ?? "day"] ?? "每期"} ${v.timesPerPeriod}${v.scope === "day" ? " 次" : " 天"}）` : "";
        return [{ type: "text", text: `已建计划「${v.title}」(${v.planId})${quota}${v.hasDetails === true ? "（已存执行内容）" : ""}` }];
      },
      renderForUi: (_args, value) => {
        const v = value as { title: string; scope?: string; timesPerPeriod?: number; hasDetails?: boolean };
        const quota = v.timesPerPeriod !== undefined ? `（习惯：${{ day: "每天", week: "每周", month: "每月", year: "每年" }[v.scope ?? "day"] ?? "每期"} ${v.timesPerPeriod}${v.scope === "day" ? " 次" : " 天"}）` : "";
        return `已建计划「${v.title}」${quota}${v.hasDetails === true ? "（已存执行内容）" : ""}`;
      },
    },
    async execute(args) {
      const input = (args ?? {}) as { title?: string; scope?: string; due?: string; ndays?: number; timesPerPeriod?: number; details?: string; weekdays?: number[]; goalId?: string };
      if (input.goalId !== undefined) throw new Error("目标层级（方向/阶段/项目）已下线，计划都是独立待办，不要传 goalId");
      if (typeof input.title !== "string" || input.title.trim() === "") throw new Error("title 必填");
      if (input.title.trim().length > 200) throw new Error("title 过长（≤200 字）");
      const details = typeof input.details === "string" ? input.details.trim() : undefined;
      if (details !== undefined && details.length > PLAN_DETAILS_MAX_CHARS) throw new Error(`details 过长（≤${PLAN_DETAILS_MAX_CHARS} 字），精简或分条存放`);
      const scopes = ["day", "week", "month", "year", "ndays", "deadline"] as const;
      const scope = scopes.find((s) => s === input.scope);
      if (!scope) throw new Error(`scope 必须是 ${scopes.join(" | ")}`);
      if (scope === "deadline" && (typeof input.due !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(input.due))) {
        throw new Error("scope=deadline 需要合法 due（YYYY-MM-DD）");
      }
      if (scope === "ndays" && (typeof input.ndays !== "number" || input.ndays < 1)) throw new Error("scope=ndays 需要 ndays ≥ 1");
      if (input.timesPerPeriod !== undefined && (!Number.isInteger(input.timesPerPeriod) || input.timesPerPeriod < 1)) {
        throw new Error("timesPerPeriod 需为 ≥1 的整数");
      }
      if (input.timesPerPeriod !== undefined && !(scope === "day" || scope === "week" || scope === "month" || scope === "year")) {
        throw new Error("timesPerPeriod 只支持 day | week | month | year（deadline/ndays 是一次性计划，没有每期配额）");
      }
      const weekdays = normalizeWeekdays(input.weekdays);
      const planId = `plan-${randomUUID().slice(0, 8)}`;
      await append({
        kind: "plan",
        source: "agent",
        actor: actor(),
        planId,
        title: input.title.trim(),
        scope,
        ...(input.due !== undefined ? { due: input.due } : {}),
        ...(input.ndays !== undefined ? { ndays: input.ndays } : {}),
        ...(input.timesPerPeriod !== undefined ? { timesPerPeriod: input.timesPerPeriod } : {}),
        ...(details !== undefined && details !== "" ? { details } : {}),
        ...(weekdays !== undefined && weekdays.length > 0 ? { weekdays } : {}),
      });
      return { planId, title: input.title.trim(), scope, ...(input.timesPerPeriod !== undefined ? { timesPerPeriod: input.timesPerPeriod } : {}), ...(details !== undefined && details !== "" ? { hasDetails: true } : {}) };
    },
    isConcurrencySafe: () => false,
  };

  const updatePlan: AppTool = {
    name: "update_plan",
    domain: "ledger",
    timeoutMs: 5_000,
    description: "修改计划：标题/截止日/周期/每期配额/执行内容，只传要改的字段，未提供的保持原值。比取消重建好——planId 不变，已打的卡都还在。",
    parameters: {
      type: "object",
      required: ["planId"],
      properties: {
        planId: { type: "string", description: "要改的计划 planId（query_ledger 的 plans 里有）" },
        title: { type: "string" },
        scope: { type: "string", enum: ["day", "week", "month", "year", "ndays", "deadline"], description: "day | week | month | year | ndays | deadline；周期换了就改成用户最新说法" },
        due: { type: "string", description: "截止日 YYYY-MM-DD（scope=deadline 必有）；相对期限换算规则同 create_plan" },
        ndays: { type: "integer", description: "最近 N 天（scope=ndays 必填）" },
        timesPerPeriod: {
          type: "integer",
          description: "改每周期目标数（≥1 整数，仅 day/week/month/year）：把普通计划升级成习惯（带上即跨周期续期），或改习惯配额（\"每周改成 4 天\"）。scope 换到 deadline/ndays 时不可带。",
        },
        weekdays: {
          type: "array",
          items: { type: "integer", minimum: 1, maximum: 7 },
          description: "仅在这些星期执行（1=周一 … 7=周日）；传 [] 清除；不传保持。",
        },
        details: {
          type: "string",
          description: "执行内容（≤8000 字自由文本）：组数×次数/步骤/要点。传了就整体替换；传空串 = 清除；不传 = 保持。",
        },
      },
    },
    output: {
      schema: {
        type: "object",
        required: ["planId", "title"],
        properties: { planId: { type: "string" }, title: { type: "string" }, hasDetails: { type: "boolean" }, detailsCleared: { type: "boolean" } },
      },
      render: (_args, value) => {
        const v = value as { planId: string; title: string; hasDetails?: boolean; detailsCleared?: boolean };
        const note = v.detailsCleared === true ? "（已清除执行内容）" : v.hasDetails === true ? "（已存执行内容）" : "";
        return [{ type: "text", text: `已更新计划「${v.title}」(${v.planId})${note}` }];
      },
      renderForUi: (_args, value) => {
        const v = value as { title: string; hasDetails?: boolean; detailsCleared?: boolean };
        const note = v.detailsCleared === true ? "（已清除执行内容）" : v.hasDetails === true ? "（已存执行内容）" : "";
        return `已更新计划「${v.title}」${note}`;
      },
    },
    async execute(args) {
      const input = (args ?? {}) as { planId?: string; title?: string; scope?: string; due?: string; ndays?: number; timesPerPeriod?: number; details?: string; weekdays?: number[]; goalId?: string };
      if (input.goalId !== undefined) throw new Error("目标层级（方向/阶段/项目）已下线，计划都是独立待办，不要传 goalId");
      if (typeof input.planId !== "string" || input.planId === "") throw new Error("planId 必填（query_ledger 的 plans 里有）");
      const cur = resolvePlanId(ledger, input.planId);

      const merged = mergePlanUpdate(cur, input);

      await ledger.appendBatch(
        [
          { ...merged, kind: "plan", source: "agent", actor: actor() },
          { kind: "void", source: "agent", actor: actor(), targetSeq: cur.seq, reason: "更新计划" },
        ],
        now(),
      );
      // 回执确认执行内容终态（评审 m3）：模型看不到原始载荷，回执不渲染就等于不存在
      const clearedIntent = typeof input.details === "string" && input.details.trim() === ""; // 传空白串 = 清除意图
      return {
        planId: merged.planId,
        title: merged.title,
        ...(merged.details !== undefined ? { hasDetails: true } : {}),
        ...(clearedIntent ? { detailsCleared: true } : {}),
      };
    },
    isConcurrencySafe: () => false,
  };

  const checkinPlan: AppTool = {
    name: "checkin_plan",
    domain: "ledger",
    timeoutMs: 5_000,
    description: "打卡：认证某个计划做了/没做。只基于用户明确说出的完成事实打卡（用户说「练完了/做了/打一下卡」才算）；定时提醒、状态播报里不得凭历史推断替用户打卡，没听到用户确认就先问。planId 从 query_ledger 的结果里拿。昨天做了忘了打，带 date 补卡；打错了用 void_flow 撤——刚打的 seq 在回执里，历史打卡的 seq 从 query_ledger what=today 该计划的 checkins 里拿。",
    parameters: {
      type: "object",
      required: ["planId"],
      properties: {
        planId: { type: "string" },
        done: { type: "boolean" },
        date: { type: "string", description: "补卡日期 YYYY-MM-DD，缺省为今天；不能是未来" },
        time: { type: "string", description: "打卡时刻 HH:mm，缺省为现在" },
      },
    },
    output: {
      schema: {
        type: "object",
        required: ["planId", "done", "at", "seq"],
        properties: { planId: { type: "string" }, done: { type: "boolean" }, at: { type: "integer" }, seq: { type: "integer" } },
      },
      render: (_args, value) => {
        const v = value as { planId: string; done: boolean; seq: number };
        return [{ type: "text", text: `${v.done ? "打卡完成" : "已记为未完成"}：${v.planId}（#${v.seq}）` }];
      },
      renderForUi: (_args, value) => {
        const v = value as { done: boolean };
        return v.done ? "打卡完成" : "已记为未完成";
      },
    },
    async execute(args) {
      const input = (args ?? {}) as { planId?: string; done?: boolean; date?: string; time?: string };
      if (typeof input.planId !== "string") throw new Error("planId 必填");
      const plan = resolvePlanId(ledger, input.planId);
      const done = input.done ?? true;
      const at = parseAt(input.date, input.time, now(), tz());
      const record = await append({
        kind: "checkin",
        source: "agent",
        actor: actor(),
        planId: plan.planId,
        at,
        done,
      });
      const checkin = record as { seq: number; ts: number };
      return { planId: plan.planId, done, at, seq: checkin.seq };
    },
    isConcurrencySafe: () => false,
  };

  /** query_ledger 人话回执：按返回体形状判别视角（today 带 date、plans/flows 各带同名数组）。
   *  凭据保留（评审 agent-native O8，2026-09-29）：摘要必须带 planId——取消/打卡/改计划全靠它调工具，
   *  纯计数会让晚间汇报承诺的"帮用户取消"在用户答应那一刻失败；top3 是内置简报指令点名要的数据。
   *  完成面数据（评审 2026-09-30 W1/O3）：今日完成行给晚间汇报、近 30 天完成存档行给每周复盘（doneAt 归类自然周）、
   *  未完成行的打卡 seq 给撤历史卡——模型看不到原始载荷，回执不渲染就等于不存在 */
  const renderQuery = (_args: unknown, value: unknown): ContentBlock[] => {
    const v = value as {
      date?: string;
      streakDays?: number;
      flows?: { category: string }[];
      plans?: { planId?: string; title: string; state?: string; due?: string; doneToday?: boolean; doneAt?: number; checkins?: { seq: number }[]; scope?: string; timesPerPeriod?: number; periodCount?: number; hasDetails?: boolean }[];
      top3?: { kind: string; title: string; planId?: string; due?: string; progress?: string; hasDetails?: boolean }[];
      plan?: { planId: string; title: string; scope: string; details?: string; due?: string; ndays?: number; timesPerPeriod?: number };
      total?: number;
      truncated?: boolean;
    };
    if (v.plan !== undefined) {
      // 单查（2026-10-17）：details 全文原样输出——模型照此指导用户执行
      const p = v.plan;
      const head = `计划「${p.title}」(${p.planId}, ${p.scope}${p.due !== undefined ? `, 截止 ${p.due}` : ""}${p.ndays !== undefined ? `, ${p.ndays} 天窗口` : ""}${p.timesPerPeriod !== undefined ? `, 每期 ${p.timesPerPeriod}` : ""})`;
      return [{ type: "text", text: p.details !== undefined ? `${head} 执行内容：\n${p.details}` : `${head}\n（未存执行内容）` }];
    }
    if (v.date !== undefined) {
      const undone = (v.plans ?? []).filter((p) => p.state !== "done");
      const scopeWord: Record<string, string> = { day: "今天", week: "本周", month: "本月", year: "今年" };
      const lines = [
        `${v.date}：${(v.flows ?? []).length} 笔流水、${(v.plans ?? []).length} 个计划（${undone.length} 个未完成）、连续记录 ${v.streakDays} 天`,
      ];
      if ((v.top3 ?? []).length > 0) {
        lines.push(`今日必做：${v.top3!.map((t) => `${t.title}${t.progress !== undefined ? ` ${t.progress}` : ""}${t.hasDetails ? " 有详情" : ""}${t.planId !== undefined ? `(${t.planId})` : ""}`).join("；")}`);
      }
      if (undone.length > 0) {
        lines.push(
          `未完成计划：${undone
            .slice(0, 10)
            .map((p) => {
              const seqs = (p.checkins ?? []).slice(0, 2).map((c) => c.seq).join("/"); // 撤历史卡凭据（作废走 void_flow）
              // 习惯计划显示本期进度（本周 2/3）替代 state 词——模型/用户据此判断还差几次
              const stateText =
                p.timesPerPeriod !== undefined
                  ? `${scopeWord[p.scope ?? "day"] ?? "本期"} ${p.periodCount ?? 0}/${p.timesPerPeriod}`
                  : `${p.state ?? "?"}`;
              return `${p.title}(${p.planId ?? "?"}, ${stateText}${p.due !== undefined ? `, 截止 ${p.due}` : ""}${p.hasDetails ? ", 有详情可查" : ""}${seqs !== "" ? `, 打卡${seqs}` : ""})`;
            })
            .join("、")}${undone.length > 10 ? ` 等 ${undone.length} 个` : ""}`,
        );
      }
      const doneTodayList = (v.plans ?? []).filter((p) => p.doneToday === true);
      if (doneTodayList.length > 0) {
        lines.push(`今日完成：${doneTodayList.slice(0, 10).map((p) => p.title).join("、")}${doneTodayList.length > 10 ? ` 等 ${doneTodayList.length} 个` : ""}`);
      }
      // 完成存档行（评审 2026-09-30 W1）：模型只看得见回执，每周复盘按 doneAt 归类自然周全靠这行（载荷窗口 30 天）
      const archive = (v.plans ?? [])
        .filter((p) => p.state === "done" && p.doneAt !== undefined)
        .sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0));
      if (archive.length > 0) {
        const shown = archive.slice(0, 20).map((p) => `${p.title}(${new Date(p.doneAt!).toISOString().slice(5, 10)})`).join("、");
        lines.push(`近 30 天完成 ${archive.length} 条：${shown}${archive.length > 20 ? ` 等 ${archive.length} 条` : ""}`);
      }
      return [{ type: "text", text: lines.join("\n") }];
    }
    if (v.plans !== undefined) {
      const names = v.plans
        .slice(0, 10)
        .map((p) => `${p.title}(${p.planId ?? "?"}${p.timesPerPeriod !== undefined ? `, 习惯${p.timesPerPeriod}` : ""}${p.due !== undefined ? `, 截止 ${p.due}` : ""}${p.hasDetails ? ", 有详情可查(what=plan)" : ""})`)
        .join("；");
      const more = (v.total ?? v.plans.length) - Math.min(10, v.plans.length);
      return [{ type: "text", text: `共 ${v.total} 个计划${v.truncated ? `（列表截断为前 ${v.plans.length} 个）` : ""}：${names}${more > 0 ? ` 等 ${more} 个未列出` : ""}` }];
    }
    if (v.flows !== undefined) {
      const flowsList = v.flows as { seq?: number; time?: number; category: string; value?: number; unit?: string; note?: string }[];
      const byCategory = new Map<string, number>();
      for (const f of flowsList) byCategory.set(f.category, (byCategory.get(f.category) ?? 0) + 1);
      const parts = [...byCategory.entries()].map(([category, count]) => `${category}×${count}`).join("、");
      const head = `共 ${v.total} 笔流水（${parts}）${v.truncated ? `，列表截断为前 ${flowsList.length} 条` : ""}`;
      if (flowsList.length === 0) return [{ type: "text", text: head }];
      const tzMin = tz();
      const details = flowsList
        .slice(0, 30)
        .map((f) => {
          const ts = f.time !== undefined ? formatFlowLocalTime(f.time, tzMin) : "";
          const amount = f.value !== undefined ? ` ${f.value}${f.unit ?? ""}` : "";
          const note = f.note ? ` ${f.note}` : "";
          return `- #${f.seq ?? "?"} ${ts} [${f.category}]${amount}${note}`;
        })
        .join("\n");
      const more = flowsList.length > 30 ? `\n（其余 ${flowsList.length - 30} 条已省略，可缩小时间范围或传 category 查询）` : "";
      return [{ type: "text", text: `${head}\n${details}${more}` }];
    }
    return [{ type: "text", text: JSON.stringify(value) }];
  };

  const queryLedger: AppTool = {
    name: "query_ledger",
    domain: "ledger",
    timeoutMs: 5_000,
    description:
      "查用户的账本：今天视图（流水+计划+打卡态+Top3）、活跃计划列表、单个计划全文（执行内容 details）、按分类/日期过滤流水。只读。计划带「有详情」标记时，用户问怎么执行/要具体步骤就用 what=plan 查全文。",
    parameters: {
      type: "object",
      required: ["what"],
      properties: {
        what: { type: "string", enum: ["today", "plans", "plan", "flows"], description: "today | plans | plan | flows" },
        planId: { type: "string", description: "what=plan 必填：单个计划的 planId" },
        category: { type: "string" },
        from: { type: "string", description: "YYYY-MM-DD" },
        to: { type: "string", description: "YYYY-MM-DD" },
        limit: { type: "integer", description: "plans/flows 返回条数上限（默认 200），截断时带 total 与 truncated" },
      },
    },
    output: {
      schema: { type: "object" },
      render: renderQuery,
      renderForUi: (_args, value) => {
        const v = value as { flows?: { category: string }[]; total?: number; truncated?: boolean };
        if (v.flows !== undefined && !("date" in v)) {
          const byCategory = new Map<string, number>();
          for (const f of v.flows) byCategory.set(f.category, (byCategory.get(f.category) ?? 0) + 1);
          const parts = [...byCategory.entries()].map(([category, count]) => `${category}×${count}`).join("、");
          return `共 ${v.total} 笔流水（${parts}）${v.truncated ? `，列表截断为前 ${v.flows.length} 条` : ""}`;
        }
        return (renderQuery(_args, value)[0] as { text?: string } | undefined)?.text ?? "";
      },
    },
    async execute(args) {
      const input = (args ?? {}) as { what?: string; planId?: string; category?: string; from?: string; to?: string; limit?: number };
      const limit = input.limit ?? 200;
      if (!Number.isInteger(limit) || limit < 1) throw new Error("limit 需为 ≥1 的整数");
      const active = ledger.activeRecords();
      const tzMin = tz(); // today/flows 按用户档案钟面（2026-09-29），与 UI 请求的 tz 参数同语义
      if (input.what === "today") {
        return todayView(ledger.readAll(), now(), tzMin) as unknown;
      }
      if (input.what === "plans") {
        const all = active
          .filter((r): r is PlanRecord => r.kind === "plan")
          .map(({ planId, title, scope, due, timesPerPeriod, details }) => ({
            planId, title, scope,
            ...(due !== undefined ? { due } : {}),
            ...(timesPerPeriod !== undefined ? { timesPerPeriod } : {}),
            ...(details !== undefined ? { hasDetails: true } : {}), // 全文走 what=plan 单查，列表不膨胀
          }));
        return { plans: all.slice(0, limit), total: all.length, truncated: all.length > limit };
      }
      if (input.what === "plan") {
        // 单查（2026-10-17 计划执行内容存储与AI读取）：details 全文 + 骨架字段——"怎么执行"的权威数据源
        if (typeof input.planId !== "string" || input.planId === "") throw new Error("what=plan 需要 planId（query_ledger 的 plans 里有）");
        const hit = resolvePlanId(ledger, input.planId);
        return {
          plan: {
            planId: hit.planId,
            title: hit.title,
            scope: hit.scope,
            ...(hit.due !== undefined ? { due: hit.due } : {}),
            ...(hit.ndays !== undefined ? { ndays: hit.ndays } : {}),
            ...(hit.timesPerPeriod !== undefined ? { timesPerPeriod: hit.timesPerPeriod } : {}),
            ...(hit.details !== undefined ? { details: hit.details } : {}),
          },
        };
      }
      if (input.what === "flows") {
        // from/to 过滤按用户档案当地日近似（与 today 同钟面；粗粒度够用）
        const dayKey = (ts: number) => Math.floor((ts + tzMin * 60000) / 86400000);
        const fromKey = input.from !== undefined ? Math.floor((Date.parse(input.from + "T00:00:00Z") + tzMin * 60000) / 86400000) : -Infinity;
        const toKey = input.to !== undefined ? Math.floor((Date.parse(input.to + "T00:00:00Z") + tzMin * 60000) / 86400000) + 1 : Infinity;
        const filtered = active
          .filter((r) => r.kind === "event")
          .map((r) => r as { seq: number; time: number; category: string; note?: string; value?: number; unit?: string })
          .filter((r) => dayKey(r.time) >= fromKey && dayKey(r.time) < toKey)
          .filter((r) => input.category === undefined || r.category === input.category)
          .sort((a, b) => b.time - a.time || b.seq - a.seq); // 时间倒序，同刻按后记优先（limit 截断稳定）
        return { flows: filtered.slice(0, limit), total: filtered.length, truncated: filtered.length > limit }; // seq 是作废（void_flow）的引用凭据
      }
      throw new Error("what 必须是 today | plans | plan | flows");
    },
    isConcurrencySafe: () => true,
  };

  const voidFlow: AppTool = {
    name: "void_flow",
    domain: "ledger",
    timeoutMs: 5_000,
    description:
      "作废一笔记错/重复的流水，或撤销一条打错的打卡（seq 从 query_ledger 的 flows / today 计划的 checkins / 打卡回执拿）。修正流水 = 作废后用 record_flow 重记，不要原地补偿。",
    parameters: {
      type: "object",
      required: ["seq"],
      properties: {
        seq: { type: "integer", description: "要作废的流水或打卡的 seq" },
        reason: { type: "string", description: "作废原因（如：记错金额）" },
      },
    },
    output: {
      schema: { type: "object", required: ["seq"], properties: { seq: { type: "integer" } } },
      render: (_args, value) => [{ type: "text", text: `已作废流水 #${(value as { seq: number }).seq}` }],
    },
    async execute(args) {
      const input = (args ?? {}) as { seq?: number; reason?: string };
      const seq = Number(input.seq);
      if (!Number.isInteger(seq)) throw new Error("seq 必填（query_ledger 的 flows 里有）");
      const hit = ledger.activeRecords().find((r) => r.seq === seq);
      if (!hit) throw new Error(`seq ${seq} 不是有效记录，先用 query_ledger 查`);
      if (hit.kind === "plan") throw new Error(`seq ${seq} 是计划，取消计划用 cancel_plan`);
      if (hit.kind === "goal") throw new Error(`seq ${seq} 是历史目标条目（目标层级已下线），不可作废`);
      await append({
        kind: "void",
        source: "agent",
        actor: actor(),
        targetSeq: seq,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      });
      return { seq };
    },
    isConcurrencySafe: () => false,
  };

  const cancelPlan: AppTool = {
    name: "cancel_plan",
    domain: "ledger",
    timeoutMs: 5_000,
    description: "取消一个计划/待办：作废后不再出现在今天视图。planId 从 query_ledger 的 plans 拿；已打的卡不受影响。",
    parameters: {
      type: "object",
      required: ["planId"],
      properties: {
        planId: { type: "string" },
        reason: { type: "string", description: "取消原因" },
      },
    },
    output: {
      schema: { type: "object", required: ["planId", "title"], properties: { planId: { type: "string" }, title: { type: "string" } } },
      render: (_args, value) => [{ type: "text", text: `已取消计划「${(value as { title: string }).title}」` }],
    },
    async execute(args) {
      const input = (args ?? {}) as { planId?: string; reason?: string };
      if (typeof input.planId !== "string" || input.planId === "") throw new Error("planId 必填（query_ledger 的 plans 里有）");
      const hit = resolvePlanId(ledger, input.planId);
      await append({
        kind: "void",
        source: "agent",
        actor: actor(),
        targetSeq: hit.seq,
        reason: input.reason ?? "用户取消计划",
      });
      return { planId: hit.planId, title: hit.title };
    },
    isConcurrencySafe: () => false,
  };

  return [recordFlow, createPlan, updatePlan, checkinPlan, queryLedger, voidFlow, cancelPlan];
}
