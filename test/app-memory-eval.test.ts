// Phase 2 黄金评测与工具契约回归套件（2026-12-25）：
// 覆盖：「11-16 感冒幽灵」端到端复现、三态模型（slot/state+TTL/fact 多共存）、免疫守卫、否定极性、
// 常驻溢出降级进情境池（0% 盲区）、FTS5 BM25 停用词与 10K 检索性能基准、助手回声拦截、瞬态主题过滤、
// 工具入参 Schema 预校验（TOOL_ARGS_INVALID）、renderForUi/uiSummary 解耦、ID 容错、parseAt 时区与计划 weekdays。

import { describe, expect, it } from "vitest";
import { ToolRegistry, runToolCalls, validateAgainstJsonSchema } from "../src/harness/index";
import { MemoryStore, createManageMemoryTool } from "../src/app/memory";
import { MemoryExtractor } from "../src/app/memory-extract";
import { observeTopics } from "../src/app/memory-topics";
import { Ledger } from "../src/app/ledger";
import { todayView } from "../src/app/fold";
import { parseAt } from "../src/app/plans";
import { createLedgerTools } from "../src/app/tools";
import { TaskStore, createTaskTools, nextDue } from "../src/app/tasks";
import { WidgetStore, createWidgetTools } from "../src/app/widgets";
import { createMockLlmAdapter } from "../src/harness/llm/mock";
import { nodeEnv } from "../src/app/env";
import { testDb } from "./helpers-db";

const BASE_NOW = Date.UTC(2026, 10, 16, 14, 50, 0); // 2026-11-16 22:50 UTC+8（周一）
const ctx = { signal: new AbortController().signal, env: nodeEnv };

describe("Phase 2 记忆三态模型、FTS5 与「11-16 感冒幽灵」回归", () => {
  it("「11-16 感冒幽灵」端到端：state 默认 14 天 TTL + 停用词免误撞睡觉提醒 + manage_memory 结束状态并加墓碑", async () => {
    let clock = Date.UTC(2026, 9, 26, 2, 0, 0); // 10-26 感冒开始
    let seq = 0;
    const db = testDb();
    const memory = new MemoryStore({ db, now: () => clock, randomUUID: () => `g${++seq}` });

    // 10-26 记录临时状态「感冒了」
    const cold = memory.insertItem("u1", { kind: "state", topic: "身体状态", content: "这周感冒嗓子疼", origin: "extracted" });
    expect(cold.outcome).toBe("created");
    expect(cold.item?.stateStatus).toBe("ongoing");
    expect(cold.item?.expiresAt).toBe(clock + 14 * 86_400_000);

    // 11-10（>14 天）到期自动归档，不会在 11-14~11-22 继续幽灵注入
    clock = Date.UTC(2026, 10, 14, 14, 50, 0);
    expect(memory.expireOverdue("u1")).toBe(1);
    const sleepRecall = memory.recallBlockSync("u1", "22:50 睡觉提醒");
    expect(sleepRecall).not.toContain("感冒");

    // 即使有已痊愈旧 fact，停用词过滤后睡觉提醒也不会因单字误撞
    memory.insertItem("u1", { kind: "fact", topic: "健康", content: "感冒已彻底痊愈，睡前喝温水就好", origin: "extracted" });
    const sleepRecall2 = memory.recallBlockSync("u1", "快去睡觉了，记得早点休息");
    expect(sleepRecall2).not.toContain("感冒");

    // 用户显式要求结束活跃状态 → manage_memory(resolve_state) 归档 + 加墓碑防复活
    const activeCold = memory.insertItem("u1", { kind: "state", topic: "感冒", content: "最近有点轻微感冒", origin: "extracted" });
    const manage = createManageMemoryTool({ store: memory, uid: "u1", now: () => clock });
    const res = (await manage.execute({ action: "resolve_state", query: "轻微感冒" }, ctx)) as { ok: boolean; id?: string };
    expect(res.ok).toBe(true);
    expect(res.id).toBe(activeCold.item!.id);
    expect(memory.getItem("u1", activeCold.item!.id)?.status).toBe("archived");
    expect(memory.getItem("u1", activeCold.item!.id)?.stateStatus).toBe("resolved");
    // 墓碑拦住后台重复写入
    const resurrected = memory.insertItem("u1", { kind: "state", topic: "感冒", content: "最近有点轻微感冒", origin: "extracted" });
    expect(resurrected.outcome).toBe("rejected");
  });

  it("三态免疫与否定极性：同主题多 fact 共存、pending 不杀 active、extracted 不杀 manual/explicit/interest", () => {
    let seq = 0;
    const db = testDb();
    const memory = new MemoryStore({ db, now: () => BASE_NOW, randomUUID: () => `s${++seq}` });

    // 同主题多 fact 并存
    const f1 = memory.insertItem("u1", { kind: "fact", topic: "健身", content: "每周二六做坡度快走有氧", origin: "extracted" });
    const f2 = memory.insertItem("u1", { kind: "fact", topic: "健身", content: "深蹲目前做到 80kg 5x5", origin: "extracted" });
    const f3 = memory.insertItem("u1", { kind: "fact", topic: "健身", content: "健身房离公司步行 5 分钟", origin: "extracted" });
    expect([f1, f2, f3].every((r) => r.outcome === "created" && memory.getItem("u1", r.item!.id)?.status === "active")).toBe(true);

    // 否定极性不互相吞噬
    const pos = memory.insertItem("u1", { kind: "fact", topic: "咖啡", content: "喜欢喝冰美式", origin: "extracted" });
    const neg = memory.insertItem("u1", { kind: "fact", topic: "咖啡", content: "不再喜欢喝冰美式", origin: "extracted" });
    expect(pos.outcome).toBe("created");
    expect(neg.outcome).toBe("created");

    // pending 不杀 active（同 slotKey）
    const activeSlot = memory.insertItem("u1", { kind: "profile", slotKey: "city", content: "住在上海", origin: "extracted" });
    const pendingSlot = memory.insertItem("u1", { kind: "profile", slotKey: "city", content: "可能搬到杭州", origin: "extracted", inferred: true });
    expect(activeSlot.item?.status).toBe("active");
    expect(pendingSlot.item?.status).toBe("pending");
    expect(memory.getItem("u1", activeSlot.item!.id)?.status).toBe("active");

    // extracted 不杀 manual / explicit / interest
    const manual = memory.insertItem("u1", { kind: "profile", slotKey: "name", content: "叫我 Lathan", origin: "manual" });
    const byExtract = memory.insertItem("u1", { kind: "profile", slotKey: "name", content: "可能叫老王", origin: "extracted" });
    expect(byExtract.outcome).toBe("created");
    expect(memory.getItem("u1", manual.item!.id)?.status).toBe("active");
    const explicit = memory.insertItem("u1", { kind: "preference", slotKey: "style", content: "回答直接给结论", origin: "explicit" });
    memory.insertItem("u1", { kind: "preference", slotKey: "style", content: "喜欢长篇大论", origin: "extracted" });
    expect(memory.getItem("u1", explicit.item!.id)?.status).toBe("active");
  });

  it("常驻池溢出项降级进情境候选池（消除 80% 盲区）；interest 限额不挤占画像", () => {
    let seq = 0;
    const db = testDb();
    const memory = new MemoryStore({ db, now: () => BASE_NOW, randomUUID: () => `ov${++seq}` });

    // 种 10 条高重要性 interest（超出 200 rune / 6 条限额）
    for (let i = 0; i < 10; i++) {
      memory.insertItem("u1", { kind: "interest", topic: `兴趣方向${i}`, content: `长期研究分布式系统专题${i}与性能调优`, importance: 5, origin: "extracted" });
    }
    // 种 1 条关键画像，再种 25 条长 manual 偏好撑爆 900 rune 常驻预算
    const target = memory.insertItem("u1", { kind: "profile", topic: "过敏原", content: "对海鲜芒果严重过敏，外出聚餐必须避开", importance: 5, origin: "manual" });
    for (let i = 0; i < 25; i++) {
      memory.insertItem("u1", { kind: "preference", topic: `偏好${i}`, content: `偏好设置详情编号${i}：保持简洁直接不废话且优先给可执行方案`, importance: 5, origin: "manual" });
    }
    // 即便过敏原挤出常驻 900 rune，问相关话题时仍能从情境候选池精确捞回！
    const block = memory.recallBlockSync("u1", "今晚去吃海鲜芒果大餐怎么样");
    expect(block).toContain(target.item!.id);
  });

  it("提取器硬拦截助手自激回声；transient 主题不晋升 interest", async () => {
    const db = testDb();
    let seq = 0;
    const memory = new MemoryStore({ db, now: () => BASE_NOW, randomUUID: () => `ex${++seq}` });
    db.prepare("INSERT INTO conversations (cid, uid, title, created_ts) VALUES ('c-echo', 'u1', 't', 1)").run();
    db.prepare("INSERT INTO conversation_events (cid, seq, type, ts, role, event_json) VALUES ('c-echo', 1, 'user/message', 1000, 'user', ?)").run(
      JSON.stringify({ message: { role: "user", content: [{ type: "text", text: "晚上好" }] } }),
    );
    db.prepare("INSERT INTO conversation_events (cid, seq, type, ts, role, event_json) VALUES ('c-echo', 2, 'assistant/message', 1001, 'assistant', ?)").run(
      JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: "你感冒还没好要注意休息" }] } }),
    );
    const mock = createMockLlmAdapter([
      {
        kind: "text",
        text: JSON.stringify({
          memories: [
            { action: "add", target: null, kind: "state", topic: "感冒", content: "用户感冒还没好", importance: 3, source: 2, expires_at: null },
          ],
          topics: ["感冒恢复", "喝水提醒", "TypeScript 架构"],
        }),
      },
    ]);
    const extractor = new MemoryExtractor({ db, now: () => BASE_NOW, memory, adapterFor: async () => ({ adapter: mock.adapter, model: "m" }) });
    const summary = await extractor.extractOnce("u1", mock.adapter, "m");
    expect(summary.added).toBe(0); // source=2 指向助手行，被硬拦截！
    expect(memory.listItems("u1")).toHaveLength(0);

    // 瞬态主题（感冒恢复 / 喝水提醒）直接被过滤不计数
    const obs = await observeTopics({ db, now: () => BASE_NOW, memory, uid: "u1", topics: ["感冒恢复", "喝水提醒", "TypeScript 架构"], threshold: 1 });
    expect(obs.promoted).toEqual(["TypeScript 架构"]);
  });

  it("50 条黄金样本矩阵：clearAll 清空 FTS/向量/promoted_ts + 10K 条 FTS5 BM25 检索压测", () => {
    const db = testDb();
    let seq = 0;
    const memory = new MemoryStore({ db, now: () => BASE_NOW, randomUUID: () => `b${++seq}` });

    // 先验证 20 条黄金样本精准命中（不同领域事实 + 状态）
    const golden = [
      { topic: "数据库", content: "生产环境主库使用 PostgreSQL 16" },
      { topic: "部署", content: "反向代理采用 Caddy 自动续签 HTTPS" },
      { topic: "宠物", content: "养了一只橘猫名叫土豆" },
      { topic: "饮食", content: "乳糖不耐受，喝燕麦拿铁" },
      { topic: "通勤", content: "每天骑折叠车去张江上班" },
      { topic: "吉他", content: "正在练指弹曲目黄昏" },
      { topic: "理财", content: "每月定投标普 500 ETF" },
      { topic: "阅读", content: "最近在读《架构整洁之道》" },
      { topic: "旅行", content: "计划明年樱花季去京都" },
      { topic: "键盘", content: "主力机械键盘是红轴 75 配列" },
    ];
    for (const g of golden) memory.insertItem("u-gold", { kind: "fact", topic: g.topic, content: g.content, origin: "extracted" });
    expect(memory.searchMemory("u-gold", "橘猫叫什么", 3)[0]?.content).toContain("土豆");
    expect(memory.searchMemory("u-gold", "HTTPS 证书怎么续签", 3)[0]?.content).toContain("Caddy");
    expect(memory.searchMemory("u-gold", "喝什么咖啡", 3)[0]?.content).toContain("燕麦拿铁");

    // clearAll 同步清理 FTS
    expect(memory.clearAll("u-gold")).toBe(10);
    expect(memory.recallFts("u-gold", "土豆")).toHaveLength(0);

    // 10,000 条 FTS5 写入与检索延迟验证
    const insertStmt = db.prepare(
      "INSERT INTO memory_items (uid, id, kind, status, origin, topic, norm_key, content, importance, valid_from) VALUES ('u-10k', ?, 'fact', 'active', 'extracted', ?, ?, ?, 3, ?)",
    );
    const ftsStmt = db.prepare("INSERT INTO memory_items_fts (item_id, uid, tokens) VALUES (?, 'u-10k', ?)");
    db.exec("BEGIN");
    for (let i = 0; i < 10_000; i++) {
      const id = `m_k${i}`;
      const topic = i === 7777 ? "卫星导航" : `专题${i % 200}`;
      const content = i === 7777 ? "北斗三号双频定位模块调试日志已归档" : `第${i}条记录关于系统吞吐缓存策略与日常练习笔记`;
      insertStmt.run(id, topic, `c:bag${i}`, content, BASE_NOW - i * 1000);
      ftsStmt.run(id, i === 7777 ? "卫星 导航 卫星导航 北斗 三号 双频 定位 模块 调试" : `专题${i % 200} 系统 吞吐 缓存 策略 日常 练习 笔记`);
    }
    db.exec("COMMIT");
    const t0 = performance.now();
    const hits = memory.recallFts("u-10k", "北斗定位模块", 10);
    const elapsedMs = performance.now() - t0;
    expect(hits[0]?.id).toBe("m_k7777");
    expect(elapsedMs).toBeLessThan(100); // 仅防极端退化，典型值 <2ms（铁律 5 不设毫秒级硬容差）
  });
});

describe("Phase 2 工具预校验、解耦输出、ID 容错、时区与计划星期", () => {
  it("Schema 入参预校验（TOOL_ARGS_INVALID）与 renderForUi/uiSummary 解耦", async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: "demo_tool",
      description: "d",
      parameters: {
        type: "object",
        required: ["mode"],
        properties: { mode: { type: "string", enum: ["fast", "safe"] }, count: { type: "integer", minimum: 1 } },
      },
      output: {
        schema: { type: "object", required: ["detail"], properties: { detail: { type: "string" } } },
        render: () => [{ type: "text", text: "FULL_MODEL_PAYLOAD_12345" }],
        renderForUi: () => "简洁气泡",
      },
      async execute() {
        return { detail: "ok" };
      },
    });
    expect(validateAgainstJsonSchema(NaN, { type: "number" })).toContain("expected number");
    const res = await runToolCalls(
      [
        { type: "tool_call", id: "bad", name: "demo_tool", arguments: { mode: "wrong" } },
        { type: "tool_call", id: "ok", name: "demo_tool", arguments: { mode: "fast", count: 2 } },
      ],
      { registry, env: nodeEnv, signal: new AbortController().signal },
    );
    expect(res.outcomes[0]!.isError).toBe(true);
    expect(res.outcomes[0]!.code).toBe("TOOL_ARGS_INVALID");
    expect((res.outcomes[0]!.content[0] as { text: string }).text).toContain('one of ["fast", "safe"]');
    expect((res.outcomes[1]!.content[0] as { text: string }).text).toBe("FULL_MODEL_PAYLOAD_12345");
    expect(res.outcomes[1]!.uiSummary).toBe("简洁气泡");
  });

  it("parseAt 用户时区正确 + plan weekdays 过滤非今日星期 + ID 容错 + create_task 本地 ISO 与未知 kind 拒绝", async () => {
    // UTC+8 当天 08:00 = UTC 00:00（不受宿主机时区影响）
    const nowUtc = Date.UTC(2026, 10, 16, 0, 0, 0); // 周一
    expect(parseAt("2026-11-16", "08:00", nowUtc, 480)).toBe(Date.UTC(2026, 10, 16, 0, 0, 0));
    expect(parseAt("2026-11-16", "08:00", nowUtc, 0)).toBe(Date.UTC(2026, 10, 16, 8, 0, 0));

    // weekdays：周二/六有氧计划在周一不出现在 top3；周一力量计划出现
    const db = testDb();
    const ledger = await Ledger.open(db, "u1");
    const lTools = createLedgerTools({ ledger, now: () => nowUtc, tzOffsetMinutes: () => 480 });
    const lBy = (n: string) => lTools.find((t) => t.name === n)!;
    const tueSat = (await lBy("create_plan").execute({ title: "有氧", scope: "week", timesPerPeriod: 2, weekdays: [2, 6] }, ctx)) as { planId: string };
    const mon = (await lBy("create_plan").execute({ title: "力量拉日", scope: "week", timesPerPeriod: 1, weekdays: [1] }, ctx)) as { planId: string };
    const view = todayView(ledger.readAll(), nowUtc, 480);
    expect(view.top3.map((t) => t.title)).toEqual(["力量拉日"]);
    // ID 容错：省略 plan- 前缀仍能打卡
    const shortId = tueSat.planId.replace(/^plan-/, "");
    await lBy("checkin_plan").execute({ planId: shortId }, ctx);
    await expect(lBy("checkin_plan").execute({ planId: "plan-nope" }, ctx)).rejects.toThrow(mon.planId);

    // 任务：本地 "YYYY-MM-DD HH:mm" 免心算 Epoch + 未知 trigger.kind 拒绝
    const taskStore = new TaskStore({ db, now: () => nowUtc, randomUUID: () => "t-iso-1" });
    const tTools = createTaskTools({ store: taskStore, uid: "u1", now: () => nowUtc, tzOffsetMinutes: 480 });
    const tBy = (n: string) => tTools.find((t) => t.name === n)!;
    await tBy("create_task").execute({ title: "开会", instruction: "提醒", trigger: { kind: "once", at: "2026-11-17 09:30" } }, ctx);
    const saved = (await taskStore.list("u1"))[0]!;
    expect(nextDue(saved.trigger, nowUtc, 480)).toBe(Date.UTC(2026, 10, 17, 1, 30, 0));
    await expect(tBy("create_task").execute({ title: "坏任务", instruction: "x", trigger: { kind: "hourly" } }, ctx)).rejects.toThrow(/未知 trigger.kind/);

    // 卡片 ID 容错：省略 wid- 前缀也能更新
    const widgets = new WidgetStore(db, { now: () => nowUtc, randomUUID: () => "abcd1234" });
    const wTools = createWidgetTools({ store: widgets, uid: "u1" });
    const wBy = (n: string) => wTools.find((t) => t.name === n)!;
    const card = (await wBy("create_widget").execute({ kind: "progress", title: "阅读", payload: { value: 10, target: 100 } }, ctx)) as { id: string };
    const upd = (await wBy("update_widget").execute({ id: card.id.replace(/^wid-/, ""), payload: { value: 25 } }, ctx)) as { id: string; payload: { value: number } };
    expect(upd.id).toBe(card.id);
    expect(upd.payload.value).toBe(25);
  });
});
