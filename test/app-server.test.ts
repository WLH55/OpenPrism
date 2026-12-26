// 批次1·server：HTTP 集成（真实 node:http 监听随机端口 + 全 mock adapter，零网络外呼；存储 = :memory: SQLite）。
// 覆盖：注册/登录/401 门、会话消息驱动 Turn、SSE 首事件、/api/today 折叠、快速记录/作废/打卡、模型配置不回 Key。

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { get as httpGet } from "node:http";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nodeEnv } from "../src/app/env";
import { readUserTz, SessionStore, type UserRecord } from "../src/app/auth";
import { Ledger } from "../src/app/ledger";
import { ConversationStore } from "../src/app/conversations";
import { AgentStore } from "../src/app/agents";
import { SkillStore } from "../src/app/skills";
import { McpRegistry } from "../src/app/mcp";
import { MemoryStore } from "../src/app/memory";
import { MemoryExtractor } from "../src/app/memory-extract";
import { TaskStore } from "../src/app/tasks";
import { NotificationStore } from "../src/app/notify";
import { WidgetStore } from "../src/app/widgets";
import { SqliteSessionLog } from "../src/app/session-log";
import type { TaskDef, TaskRunTrigger } from "../src/app/tasks";
import { createAppServer } from "../src/app/server";
import { open } from "../src/app/secretbox";
import { WecomBridge, computeWecomSignature, encryptWecomMessage } from "../src/app/wecom";
import { createMockLlmAdapter, type LlmAdapter } from "../src/harness/index";
import { testDb } from "./helpers-db";
import { sleep } from "./helpers";
import { createHash } from "node:crypto";

let root: string;
let baseUrl: string;
let staticUrl: string;
let cookie: string;
let tasks: import("../src/app/tasks").TaskStore; // 列表失败反馈断言（2026-09-30）直接种运行记录
/** 会话装配读到的模型能力开关：本文件的图片消息用例按需翻转（模拟「模型接入」里的多模态勾选） */
let multimodalModel = false;
// ── 企业微信自建应用桥（2026-12-25 Phase 1）：fake qyapi 注入（零网络） ──
const wecomScript = new Map<string, unknown>();
const wecomFetch = async (url: string): Promise<{ ok: boolean; status: number; headers: { get(): null }; json(): Promise<unknown>; text(): Promise<string> }> => {
  const hit = [...wecomScript.entries()].find(([prefix]) => url.includes(prefix));
  if (!hit) throw new Error(`fake wecom (server test): no script for ${url}`);
  const body = typeof hit[1] === "string" ? hit[1] : JSON.stringify(hit[1]);
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => JSON.parse(body), text: async () => body };
};
const db = testDb();
const users = new Map<string, UserRecord>();
const ledgers = new Map<string, Promise<Ledger>>();
const ledgerFor = (uid: string): Promise<Ledger> => {
  let ledger = ledgers.get(uid);
  if (!ledger) {
    ledger = Ledger.open(db, uid);
    ledgers.set(uid, ledger);
  }
  return ledger;
};

const json = (body: unknown): { method: string; headers: Record<string, string>; body: string } => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** 相对今天的未来日期（YYYY-MM-DD）：due 用例禁止写死日期——真实时钟下写死的「未来」终会变成逾期，污染 top3 排序（2026-10-09 实锤） */
const isoAfter = (days: number): string => {
  const d = new Date(Date.now() + days * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// beforeAll 装配、用例复用（注册上限用例另起 maxUsers 实例共用同一份 deps）
let serverDeps: Parameters<typeof createAppServer>[0];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "op-app-server-"));
  const masterKey = Buffer.alloc(32, 3);
  const { adapter } = createMockLlmAdapter([
    {
      kind: "tool-calls",
      calls: [{ name: "record_flow", arguments: { category: "餐饮", value: 28, unit: "¥", note: "午餐" } }],
    },
    { kind: "text", text: "记好了，午餐 28。" },
    // memory/extract：chat 段决策 add（决策制，2026-09-10 条目化）
    { kind: "text", text: '{"memories":[{"action":"add","target":null,"kind":"fact","topic":"测试链","content":"用户在测试记忆链","importance":3,"source":1,"expires_at":null}]}' },
    // memory/extract：后续段（mc1 会话/账本/任务）无新事实——任务 surface 因内置三件套非空（2026-09-29）多跑一段
    { kind: "text", text: '{"memories":[]}' },
    { kind: "text", text: '{"memories":[]}' },
    { kind: "text", text: '{"memories":[]}' },
  ]);

  const agents = new AgentStore({ db, now: () => 1, randomUUID: () => `aid-${Math.random().toString(36).slice(2, 8)}` });
  const skills = new SkillStore({ db, now: () => 1, randomUUID: () => `sk-${Math.random().toString(36).slice(2, 8)}` });
  const mcps = new McpRegistry({ env: nodeEnv, db, now: () => 1, randomUUID: () => "mc-x" });
  const memory = new MemoryStore({ db, now: () => 5000, randomUUID: () => `mid-${Math.random().toString(36).slice(2, 8)}` });
  const tasksStore = new TaskStore({ db, now: () => 1000, randomUUID: () => `tid-${Math.random().toString(36).slice(2, 8)}` });
  tasks = tasksStore;
  const notifications = new NotificationStore({ db, now: () => 5000 });
  const widgetsStore = new WidgetStore(db, { now: () => 5000, randomUUID: () => `wid-${Math.random().toString(36).slice(2, 8)}` });
  const memoryExtractor = new MemoryExtractor({
    db,
    now: () => 5000,
    memory,
    adapterFor: async () => ({ adapter, model: "mock-1" }),
  });
  const conversations = new ConversationStore(
    {
      env: nodeEnv,
      sessionLog: (key) => Promise.resolve(SqliteSessionLog.open(db, key, () => Date.now())),
      ledgerFor,
      modelConfigFor: async () => ({ baseURL: "https://mock.local", model: "mock-1", ...(multimodalModel ? { multimodal: true } : {}) }),
      adapterFactory: () => adapter as LlmAdapter,
      now: () => Date.now(),
      // 与生产同形态（2026-09-29 时区 spec）：装配按 uid 读用户档案，未上报退服务器本机
      tzOffsetMinutes: (uid) => readUserTz(db, uid) ?? -new Date().getTimezoneOffset(),
      agents,
      skills,
      // 技能包文件访问面（测试注入空实现：技能路由用例走注入 fake）
      skillFiles: { list: () => [], read: () => { throw new Error("测试不读包文件"); } },
      mcps,
      memory,
    },
    db,
  );

  serverDeps = {
    env: nodeEnv,
    db,
    masterKey,
    users,
    sessions: new SessionStore(db, () => Date.now()),
    conversations,
    ledgerFor,
    modelTester: async () => {}, // 零网络：注入 fake 测试器
    adapterFor: async () => ({ adapter, model: "mock-1" }), // consolidate 也走同一 mock 脚本（末位步骤）
    agents,
    skills,
    mcps,
    memory,
    memoryExtractor,
    tasks,
    notifications,
    widgets: widgetsStore,
    taskRunner: async (uidRun: string, task: TaskDef, run: TaskRunTrigger) => {
      await notifications.push(uidRun, { kind: "task_message", taskId: task.id, text: `（${run.kind}）${task.instruction}` });
    },
    wecom: new WecomBridge({ env: { ...nodeEnv, fetch: wecomFetch }, db, masterKey, conversations }),
  };
  const server = createAppServer(serverDeps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;

  // 静态托管专用实例：同一份 deps 挂临时静态目录（gzip 与缓存头断言用）
  const staticRoot = join(root, "static");
  await mkdir(join(staticRoot, "assets"), { recursive: true });
  await writeFile(join(staticRoot, "index.html"), "<!doctype html><title>OpenPrism</title>");
  await writeFile(join(staticRoot, "assets", "app-abc123.js"), 'console.log("op");\n'.repeat(400));
  await writeFile(join(staticRoot, "manifest.webmanifest"), JSON.stringify({ name: "OpenPrism" }));
  await writeFile(join(staticRoot, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const staticServer = createAppServer({ ...serverDeps, staticDir: staticRoot });
  await new Promise<void>((resolve) => staticServer.listen(0, "127.0.0.1", resolve));
  staticUrl = `http://127.0.0.1:${(staticServer.address() as { port: number }).port}`;
  shutdown = () => new Promise<void>((resolve) => server.close(() => staticServer.close(() => resolve())));

  // 唯一注册用户，cookie 供全部用例复用
  const res = await fetch(`${baseUrl}/api/auth/register`, json({ username: "lathan", password: "hunter2" }));
  expect(res.status).toBe(200);
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
});

let shutdown: () => Promise<void>;

afterAll(async () => {
  await shutdown();
  await rm(root, { recursive: true, force: true });
});

describe("HTTP API", () => {
  it("health 无需登录", async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it("未登录访问受保护端点 → 401", async () => {
    expect((await fetch(`${baseUrl}/api/today`)).status).toBe(401);
  });

  it("注册即建沙盒+账本+cookie；重名 409；错误口令 401", async () => {
    const user = users.get("lathan")!;
    expect(user.uid).toBeTruthy();
    expect(ledgers.get(user.uid)).toBeDefined(); // 注册即急切开账本（sync ledgerFor 的前提）
    expect(await (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } })).json()).toMatchObject({ username: "lathan" });
    const dup = await fetch(`${baseUrl}/api/auth/register`, json({ username: "lathan", password: "whatever1" }));
    expect(dup.status).toBe(409);
    const bad = await fetch(`${baseUrl}/api/auth/login`, json({ username: "lathan", password: "wrong!!" }));
    expect(bad.status).toBe(401);
  });

  it("注册上限（maxUsers）：达到即 403 引导自部署/联系作者，老用户登录不受影响；未配置 = 不限制", async () => {
    // 复用同一份 deps 起第二个实例：现有 1 个用户（lathan），maxUsers=1 → 已满
    const capped = createAppServer({ ...serverDeps, maxUsers: 1 });
    await new Promise<void>((resolve) => capped.listen(0, "127.0.0.1", resolve));
    const cappedUrl = `http://127.0.0.1:${(capped.address() as { port: number }).port}`;
    try {
      const full = await fetch(`${cappedUrl}/api/auth/register`, json({ username: "newcomer", password: "hunter2" }));
      expect(full.status).toBe(403);
      const body = (await full.json()) as { error: string };
      expect(body.error).toContain("注册用户已达上限");
      expect(body.error).toContain("https://github.com/WLH55/OpenPrism");
      expect(body.error).toContain("联系作者");
      // 已有用户不受影响：登录照常
      const still = await fetch(`${cappedUrl}/api/auth/login`, json({ username: "lathan", password: "hunter2" }));
      expect(still.status).toBe(200);
      // 未配置 maxUsers 的原实例 = 不限制
      const open = await fetch(`${baseUrl}/api/auth/register`, json({ username: "spare-seat", password: "hunter2" }));
      expect(open.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => capped.close(() => resolve()));
    }
  });

  it("聊天闭环：建会话→发消息→Turn 完成→今天页出现该笔流水（折叠 0 token）", async () => {
    const created = await fetch(`${baseUrl}/api/conversations`, {
      ...json({}),
      headers: { "Content-Type": "application/json", cookie },
    });
    expect(created.status).toBe(200);
    const conv = (await created.json()) as { id: string };

    const sent = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
      ...json({ text: "中午吃面花了 28" }),
      headers: { "Content-Type": "application/json", cookie },
    });
    expect(sent.status).toBe(202);

    // 轮询日志直到 Turn 收口（小真实延迟 + 注入 sleep，符合仓库铁律 5）
    let done = false;
    for (let i = 0; i < 120 && !done; i++) {
      await sleep(25);
      const events = (await (
        await fetch(`${baseUrl}/api/conversations/${conv.id}/events`, { headers: { cookie } })
      ).json()) as { type: string }[];
      done = events.some((e) => e.type === "turn/end");
    }
    expect(done).toBe(true);

    const today = (await (await fetch(`${baseUrl}/api/today?tz=480`, { headers: { cookie } })).json()) as {
      flows: { category: string; value?: number }[];
    };
    expect(today.flows.some((f) => f.category === "餐饮" && f.value === 28)).toBe(true);
  });

  it("SSE 流：连接即收 status 事件", async () => {
    const list = (await (await fetch(`${baseUrl}/api/conversations`, { headers: { cookie } })).json()) as { id: string }[];
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/conversations/${list[0]!.id}/stream`, {
      headers: { cookie },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toContain("data:");
    controller.abort();
  });

  it("会话归属（2026-09-27 越权补齐 + 打断端点）：他人 cid 的 messages/stop/stream 一律 404；本人空闲 stop 无害 200", async () => {
    const reg = await fetch(`${baseUrl}/api/auth/register`, json({ username: "intruder", password: "hunter2" }));
    expect(reg.status).toBe(200);
    const otherCookie = reg.headers.get("set-cookie")!.split(";")[0]!;

    const created = await fetch(`${baseUrl}/api/conversations`, {
      ...json({}),
      headers: { "Content-Type": "application/json", cookie },
    });
    const conv = (await created.json()) as { id: string };

    const tamper = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
      ...json({ text: "偷写" }),
      headers: { "Content-Type": "application/json", cookie: otherCookie },
    });
    expect(tamper.status).toBe(404);
    expect((await fetch(`${baseUrl}/api/conversations/${conv.id}/stop`, { method: "POST", headers: { cookie: otherCookie } })).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/conversations/${conv.id}/stream`, { headers: { cookie: otherCookie } })).status).toBe(404);
    // 越权写入一个字节都不落：日志里没有「偷写」
    const events = (await (
      await fetch(`${baseUrl}/api/conversations/${conv.id}/events`, { headers: { cookie } })
    ).json()) as { type: string; message?: { content?: { text?: string }[] } }[];
    expect(events.some((e) => e.message?.content?.some((b) => (b.text ?? "").includes("偷写")))).toBe(false);
    // 本人：空闲时 stop = 无回合可中止，无害返回 200（不消耗 mock 脚本）
    expect((await fetch(`${baseUrl}/api/conversations/${conv.id}/stop`, { method: "POST", headers: { cookie } })).status).toBe(200);
  });

  it("快速记录（ui 来源）→今天页可见；作废后消失", async () => {
    const posted = await fetch(`${baseUrl}/api/flows`, {
      ...json({ category: "运动", value: 30, unit: "分钟", note: "晨跑" }),
      headers: { "Content-Type": "application/json", cookie },
    });
    expect(posted.status).toBe(200);
    const record = (await posted.json()) as { seq: number };
    const mid = (await (await fetch(`${baseUrl}/api/today?tz=480`, { headers: { cookie } })).json()) as {
      flows: { category: string }[];
    };
    expect(mid.flows.some((f) => f.category === "运动")).toBe(true);
    const voided = await fetch(`${baseUrl}/api/void`, {
      ...json({ seq: record.seq }),
      headers: { "Content-Type": "application/json", cookie },
    });
    expect(voided.status).toBe(200);
    const after = (await (await fetch(`${baseUrl}/api/today?tz=480`, { headers: { cookie } })).json()) as {
      flows: { category: string }[];
    };
    expect(after.flows.some((f) => f.category === "运动")).toBe(false);
  });

  it("UI 打卡：账本注入计划→checkin 端点→今天页 done=true；未知 planId 404", async () => {
    const uid = users.get("lathan")!.uid;
    const ledger = await ledgers.get(uid)!;
    await ledger.append({ kind: "plan", source: "ui", planId: "p-ui-1", title: "读书", scope: "day" });
    const checked = await fetch(`${baseUrl}/api/checkin`, {
      ...json({ planId: "p-ui-1" }),
      headers: { "Content-Type": "application/json", cookie },
    });
    expect(checked.status).toBe(200);
    const today = (await (await fetch(`${baseUrl}/api/today?tz=480`, { headers: { cookie } })).json()) as {
      plans: { planId: string; done: boolean }[];
    };
    expect(today.plans.find((p) => p.planId === "p-ui-1")!.done).toBe(true);
    const missing = await fetch(`${baseUrl}/api/checkin`, {
      ...json({ planId: "p-nope" }),
      headers: { "Content-Type": "application/json", cookie },
    });
    expect(missing.status).toBe(404);
  });

  it("计划 due 格式校验（评审 2026-09-29 簇 C）：非 ISO 日期 400——折叠层字典序键不容脏数据", async () => {
    for (const bad of ["2026/10/01", "2026-9-30", "2026-13-45", ""]) {
      const res = await fetch(`${baseUrl}/api/plans`, {
        ...json({ title: "坏日期", scope: "deadline", due: bad }),
        headers: { "Content-Type": "application/json", cookie },
      });
      expect(res.status, `due="${bad}"`).toBe(400);
    }
    expect((await fetch(`${baseUrl}/api/plans`, {
      ...json({ title: "好日期", scope: "deadline", due: isoAfter(5) }),
      headers: { "Content-Type": "application/json", cookie },
    })).status).toBe(200);
  });

  it("计划执行内容（2026-10-17）：POST 落库 → /api/today HTTP 面带全文与标记；PUT 三态（设置/保持/清除）；两侧 8000 字上限 400；null 不落字面量", async () => {
    const post = async (body: Record<string, unknown>) =>
      (await (await fetch(`${baseUrl}/api/plans`, { ...json(body), headers: { "Content-Type": "application/json", cookie } })).json()) as { planId: string };
    const todayPlans = async () =>
      ((await (await fetch(`${baseUrl}/api/today?tz=480`, { headers: { cookie } })).json()) as { plans: { planId: string; hasDetails?: boolean; details?: string }[] }).plans;

    // POST 带 details：HTTP 面今天视图带全文（评审 M1：includePlanDetails 唯一放行通道）
    const details = "高位下拉 4×8–12（90秒）\n要点：肩胛先下沉再拉";
    const { planId } = await post({ title: "周一拉日", scope: "week", timesPerPeriod: 1, details });
    let plans = await todayPlans();
    expect(plans.find((p) => p.planId === planId)!.hasDetails).toBe(true);
    expect(plans.find((p) => p.planId === planId)!.details).toBe(details);

    // PUT 不传 details = 保持；传新值 = 替换；传空白串 = 清除
    await fetch(`${baseUrl}/api/plans/${planId}`, { ...json({ title: "只改标题" }), method: "PUT", headers: { "Content-Type": "application/json", cookie } });
    plans = await todayPlans();
    expect(plans.find((p) => p.planId === planId)!.details).toBe(details);
    await fetch(`${baseUrl}/api/plans/${planId}`, { ...json({ details: "新内容：深蹲 5×5" }), method: "PUT", headers: { "Content-Type": "application/json", cookie } });
    plans = await todayPlans();
    expect(plans.find((p) => p.planId === planId)!.details).toBe("新内容：深蹲 5×5");
    await fetch(`${baseUrl}/api/plans/${planId}`, { ...json({ details: "  " }), method: "PUT", headers: { "Content-Type": "application/json", cookie } });
    plans = await todayPlans();
    expect(plans.find((p) => p.planId === planId)!.details).toBeUndefined();
    expect(plans.find((p) => p.planId === planId)!.hasDetails).toBeUndefined();

    // 超限 400（POST 与 PUT 同限）；null 视为未提供不落 "null" 字面量（评审 m1）
    expect((await fetch(`${baseUrl}/api/plans`, {
      ...json({ title: "超限", scope: "day", details: "长".repeat(8001) }),
      headers: { "Content-Type": "application/json", cookie },
    })).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/plans/${planId}`, {
      ...json({ details: "长".repeat(8001) }),
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
    })).status).toBe(400);
    const { planId: nullPlan } = await post({ title: "null 详情", scope: "day", details: null });
    plans = await todayPlans();
    expect(plans.find((p) => p.planId === nullPlan)!.hasDetails).toBeUndefined();
  });

  it("PUT /api/plans/:planId（2026-09-29）：改标题/due 生效、planId 不变、旧记录 void；未知 404、非法 scope 400", async () => {
    const uid = users.get("lathan")!.uid;
    const ledger = await ledgers.get(uid)!;
    const created = await fetch(`${baseUrl}/api/plans`, {
      ...json({ title: "交报告", scope: "deadline", due: isoAfter(3) }),
      headers: { "Content-Type": "application/json", cookie },
    });
    const { planId } = (await created.json()) as { planId: string };
    const upd = await fetch(`${baseUrl}/api/plans/${planId}`, {
      ...json({ title: "交年度报告", due: isoAfter(7) }),
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
    });
    expect(upd.status).toBe(200);
    const today = (await (await fetch(`${baseUrl}/api/today?tz=480`, { headers: { cookie } })).json()) as {
      plans: { planId: string; title: string; due?: string }[];
    };
    const plan = today.plans.find((p) => p.planId === planId)!;
    expect(plan.title).toBe("交年度报告");
    expect(plan.due).toBe(isoAfter(7));
    expect(today.plans.filter((p) => p.planId === planId)).toHaveLength(1); // planId 稳定不重复
    // 修订留痕：账本里同 planId 两条 plan（旧版+新版），折叠层只剩新版（旧版被 void）
    const allOfPlan = ledger.readAll().filter((r) => r.kind === "plan" && (r as { planId: string }).planId === planId);
    expect(allOfPlan).toHaveLength(2);
    expect(ledger.activeRecords().filter((r) => r.kind === "plan" && (r as { planId: string }).planId === planId)).toHaveLength(1);
    expect(
      (
        await fetch(`${baseUrl}/api/plans/plan-nope`, {
          ...json({ title: "x" }),
          method: "PUT",
          headers: { "Content-Type": "application/json", cookie },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${baseUrl}/api/plans/${planId}`, {
          ...json({ scope: "daily" }),
          method: "PUT",
          headers: { "Content-Type": "application/json", cookie },
        })
      ).status,
    ).toBe(400);
  });

  it("checkin 补卡（2026-09-29）：带 date 补历史卡 → today 的 checkins 出凭据；未来 400、非法格式 400", async () => {
    const uid = users.get("lathan")!.uid;
    const ledger = await ledgers.get(uid)!;
    await ledger.append({ kind: "plan", source: "ui", planId: "p-backfill", title: "背单词", scope: "week" });
    const yesterday = new Date(Date.now() - 86400000); // 真实时钟下取昨天（与既有 UI 打卡用例同模式，相对断言不依赖具体值）
    const dateStr = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
    const ok = await fetch(`${baseUrl}/api/checkin`, {
      ...json({ planId: "p-backfill", date: dateStr }),
      headers: { "Content-Type": "application/json", cookie },
    });
    expect(ok.status).toBe(200);
    const today = (await (await fetch(`${baseUrl}/api/today?tz=480`, { headers: { cookie } })).json()) as {
      plans: { planId: string; checkins?: { seq: number; at: number }[] }[];
    };
    const plan = today.plans.find((p) => p.planId === "p-backfill")!;
    expect(plan.checkins).toHaveLength(1); // 补卡凭据可见（seq 供撤销）
    expect(
      (
        await fetch(`${baseUrl}/api/checkin`, {
          ...json({ planId: "p-backfill", date: "2999-01-01" }), // 绝对未来
          headers: { "Content-Type": "application/json", cookie },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${baseUrl}/api/checkin`, {
          ...json({ planId: "p-backfill", date: "12-31" }), // 非法格式
          headers: { "Content-Type": "application/json", cookie },
        })
      ).status,
    ).toBe(400);
  });

  it("档案时区（2026-09-29）：profile 读写 tz；越界/非整数/字符串 400", async () => {
    const ok = await fetch(`${baseUrl}/api/auth/profile`, {
      ...json({ tzOffsetMinutes: 480 }),
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { tzOffsetMinutes?: number }).tzOffsetMinutes).toBe(480);
    const me = (await (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } })).json()) as { tzOffsetMinutes?: number };
    expect(me.tzOffsetMinutes).toBe(480);
    for (const bad of [9999, 1.5, "480"]) {
      const res = await fetch(`${baseUrl}/api/auth/profile`, {
        ...json({ tzOffsetMinutes: bad }),
        method: "PUT",
        headers: { "Content-Type": "application/json", cookie },
      });
      expect(res.status, `tz=${String(bad)}`).toBe(400);
    }
  });

  it("目标层级下线（2026-09-30 SDD）：/api/goals 全套 404；POST/PUT /api/plans 带 goalId → 400；历史 goal 行不可作废", async () => {
    const uid = users.get("lathan")!.uid;
    const ledger = await ledgers.get(uid)!;
    const post = (path: string, body: unknown) =>
      fetch(`${baseUrl}${path}`, { ...json(body), headers: { "Content-Type": "application/json", cookie } });

    // 路由整体下线：任何 method/path 组合都不再命中（落到 404）
    expect((await fetch(`${baseUrl}/api/goals`, { headers: { cookie } })).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/goals`, { ...json({ level: "direction", title: "x" }), headers: { "Content-Type": "application/json", cookie } })).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/goals/goal-x`, { ...json({ title: "x" }), method: "PUT", headers: { "Content-Type": "application/json", cookie } })).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/goals/goal-x`, { method: "DELETE", headers: { cookie } })).status).toBe(404);

    // 计划入口不再收 goalId（POST 与 PUT 同规）
    expect((await post("/api/plans", { title: "挂树尝试", scope: "day", goalId: "goal-any" })).status).toBe(400);
    const plan = (await (await post("/api/plans", { title: "普通计划", scope: "day" })).json()) as { planId: string };
    expect((await fetch(`${baseUrl}/api/plans/${plan.planId}`, { ...json({ goalId: "goal-any" }), method: "PUT", headers: { "Content-Type": "application/json", cookie } })).status).toBe(400);

    // 历史 goal 行休眠保留：直写一笔（模拟存量），/api/void 拒绝作废，today/plans 视图不受影响
    const goal = await ledger.append({ kind: "goal", source: "ui", goalId: "goal-hist1", level: "direction", title: "历史方向", status: "active" }, 1000);
    const legacy = await ledger.append({ kind: "plan", source: "ui", planId: "plan-hist0001", title: "挂过树的旧计划", scope: "deadline", due: "2099-01-01", goalId: "goal-hist1" }, 1001);
    expect((await post("/api/void", { seq: goal.seq })).status).toBe(400);
    const today = (await (await fetch(`${baseUrl}/api/today?tz=480`, { headers: { cookie } })).json()) as { plans: { planId: string; goalTitle?: string }[] };
    const legacyRow = today.plans.find((p) => p.planId === "plan-hist0001")!;
    expect(legacyRow).toBeDefined(); // 挂树历史计划照常出现在今天视图（AC4 口径）
    expect(legacyRow.goalTitle).toBeUndefined(); // 「属于：xx」信号下线
    expect(legacy.seq).toBeGreaterThan(0); // 本行只为引用防误删（lint 语义）
  });

describe("HTTP API 批次2（agents/skills/mcps/memory/会话切换）", () => {
  it("agents：创建（带身份）→列表→详情→改人设（名字保留）→改身份→坏 avatar 400→改绑定→删除", async () => {
    const created = (await (await fetch(`${baseUrl}/api/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ name: "教练", persona: "# 教练\n盯训练。", emoji: "🐯", color: "#b0501e", language: "zh" }),
    })).json()) as { id: string; name: string };
    expect(created.name).toBe("教练");
    expect((await (await fetch(`${baseUrl}/api/agents`, { headers: { cookie } })).json()) as unknown[]).toHaveLength(1);
    const detail = (await (await fetch(`${baseUrl}/api/agents/${created.id}`, { headers: { cookie } })).json()) as { persona: string; identity: { emoji: string } };
    expect(detail.persona).toContain("盯训练");
    expect(detail.identity.emoji).toBe("🐯");
    const renamed = (await (await fetch(`${baseUrl}/api/agents/${created.id}/persona`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ markdown: "# 学姐\n温柔。" }),
    })).json()) as { name: string };
    expect(renamed.name).toBe("教练"); // 名字是显式资产，persona 编辑不改名
    const reidentity = (await (await fetch(`${baseUrl}/api/agents/${created.id}/identity`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ name: "学姐" }),
    })).json()) as { name: string };
    expect(reidentity.name).toBe("学姐");
    const badAvatar = await fetch(`${baseUrl}/api/agents/${created.id}/identity`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ avatar: "http://evil" }),
    });
    expect(badAvatar.status).toBe(400);
    const bound = await fetch(`${baseUrl}/api/agents/${created.id}/binding`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ binding: { tools: ["query_ledger"], skills: [], mcps: [] } }),
    });
    expect(bound.status).toBe(200);
    expect(await (await fetch(`${baseUrl}/api/agents/${created.id}`, { method: "DELETE", headers: { cookie } })).json()).toMatchObject({ ok: true });
    expect((await (await fetch(`${baseUrl}/api/agents`, { headers: { cookie } })).json()) as unknown[]).toHaveLength(0);
  });

  it("skills：坏内容 400；好内容安装/列表/正文/删除", async () => {
    const bad = await fetch(`${baseUrl}/api/skills`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ content: "没有 frontmatter" }),
    });
    expect(bad.status).toBe(400);
    const good = (await (await fetch(`${baseUrl}/api/skills`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ content: "---\nname: 测试技能\ndescription: 测试用\n---\n\n# 正文\n内容" }),
    })).json()) as { id: string; name: string };
    expect(good.name).toBe("测试技能");
    const body = (await (await fetch(`${baseUrl}/api/skills/${good.id}/body`, { headers: { cookie } })).json()) as { body: string };
    expect(body.body).toContain("# 正文");
    await fetch(`${baseUrl}/api/skills/${good.id}`, { method: "DELETE", headers: { cookie } });
    expect((await (await fetch(`${baseUrl}/api/skills`, { headers: { cookie } })).json()) as unknown[]).toHaveLength(0);
  });

  it("mcps：非法 URL 400；未知 id 404", async () => {
    const bad = await fetch(`${baseUrl}/api/mcps`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ name: "x", url: "ftp://bad" }),
    });
    expect(bad.status).toBe(400);
    const missing = await fetch(`${baseUrl}/api/mcps/mc-nope/tools`, { method: "POST", headers: { cookie } });
    expect(missing.status).toBe(404);
    const delMissing = await fetch(`${baseUrl}/api/mcps/mc-nope`, { method: "DELETE", headers: { cookie } });
    expect(delMissing.status).toBe(404);
  });

  it("memory：手动加条目 → 提取（chat 决策 add）→ 条目列表/删除+墓碑 → 清空", async () => {
    const before = (await (await fetch(`${baseUrl}/api/memory`, { headers: { cookie } })).json()) as {
      counts: { total: number };
    };
    expect(before.counts.total).toBe(0);
    // 手动新增（origin=manual）
    const created = (await (await fetch(`${baseUrl}/api/memory/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ kind: "profile", content: "工程师", importance: 4 }),
    })).json()) as { item: { id: string; origin: string } };
    expect(created.item.origin).toBe("manual");
    // 种一个会话供提取（cid=mc1，chat 段水位线之上）
    db.prepare("INSERT INTO conversations (cid, uid, title, created_ts) VALUES ('mc1', ?, '测试会话', 1)").run(users.get("lathan")!.uid);
    db.prepare(
      "INSERT INTO conversation_events (cid, seq, type, ts, role, event_json) VALUES ('mc1', 0, 'user/message', 1, 'user', ?)",
    ).run(JSON.stringify({ message: { role: "user", content: [{ type: "text", text: "在测试记忆链" }] } }));

    const extract = (await (await fetch(`${baseUrl}/api/memory/extract`, { method: "POST", headers: { cookie } })).json()) as {
      added: number;
      skipped?: string;
    };
    expect(extract.added).toBe(1);
    expect(extract.skipped).toBeUndefined();
    const after = (await (await fetch(`${baseUrl}/api/memory`, { headers: { cookie } })).json()) as {
      counts: { total: number; active: number };
    };
    expect(after.counts.total).toBe(2);
    expect(after.counts.active).toBe(2);
    const items = (await (await fetch(`${baseUrl}/api/memory/items?status=active`, { headers: { cookie } })).json()) as {
      items: { id: string; content: string }[];
    };
    const extracted = items.items.find((i) => i.content.includes("测试记忆链"));
    expect(extracted).toBeDefined();
    // 删除（+墓碑：后台不再学回）
    expect((await fetch(`${baseUrl}/api/memory/items/${extracted!.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/memory/items/${extracted!.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(404);
    // 清空（需要 confirm）
    expect((await fetch(`${baseUrl}/api/memory/items`, { method: "DELETE", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify({}) })).status).toBe(400);
    const cleared = (await (await fetch(`${baseUrl}/api/memory/items`, { method: "DELETE", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify({ confirm: "clear" }) })).json()) as { removed: number };
    expect(cleared.removed).toBe(1);
  });

  it("会话删除与自动命名端点：无用户消息命名不炸（ok:false）；删除后列表减少、再删 404", async () => {
    const list0 = (await (await fetch(`${baseUrl}/api/conversations`, { headers: { cookie } })).json()) as unknown[];
    const created = (await (await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: "{}",
    })).json()) as { id: string };
    const title = (await (await fetch(`${baseUrl}/api/conversations/${created.id}/title`, { method: "POST", headers: { cookie } })).json()) as { ok: boolean };
    expect(title.ok).toBe(false); // 无用户消息：不命名也不炸
    expect((await fetch(`${baseUrl}/api/conversations/${created.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(200);
    const list1 = (await (await fetch(`${baseUrl}/api/conversations`, { headers: { cookie } })).json()) as unknown[];
    expect(list1).toHaveLength(list0.length);
    expect((await fetch(`${baseUrl}/api/conversations/${created.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(404);
  });

  it("会话 meta/切换：默认空 → 切到教练 → meta 生效；未知 404", async () => {
    const agent = (await (await fetch(`${baseUrl}/api/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ persona: "# 教练\n盯。" }),
    })).json()) as { id: string };
    const conv = (await (await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: "{}",
    })).json()) as { id: string };
    const meta0 = (await (await fetch(`${baseUrl}/api/conversations/${conv.id}/meta`, { headers: { cookie } })).json()) as { switches: unknown[] };
    expect(meta0.switches).toEqual([]);
    expect((await fetch(`${baseUrl}/api/conversations/${conv.id}/agent`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ agentId: agent.id }),
    })).status).toBe(200);
    const meta1 = (await (await fetch(`${baseUrl}/api/conversations/${conv.id}/meta`, { headers: { cookie } })).json()) as { agentId?: string; switches: unknown[] };
    expect(meta1.agentId).toBe(agent.id);
    expect(meta1.switches).toHaveLength(1);
    expect((await fetch(`${baseUrl}/api/conversations/${conv.id}/agent`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ agentId: "aid-nope" }),
    })).status).toBe(404);
  });
});


describe("HTTP API 批次3（定时任务/通知）", () => {
  it("tasks：创建（坏 trigger 400）→列表→启停→手动跑→运行历史", async () => {
    const bad = await fetch(`${baseUrl}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ title: "x", instruction: "y", trigger: { kind: "daily", time: "99:00" } }),
    });
    expect(bad.status).toBe(400);
    const created = (await (await fetch(`${baseUrl}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ title: "睡觉提醒", instruction: "提醒睡觉", trigger: { kind: "daily", time: "23:00" }, tzOffsetMinutes: 480 }),
    })).json()) as { id: string };
    expect(created.id).toMatch(/^tid-/);
    // 注册随号种入内置三件套（2026-09-29）：列表 = 3 内置 + 1 自建；内置标记与默认渠道齐
    const afterCreate = (await (await fetch(`${baseUrl}/api/tasks`, { headers: { cookie } })).json()) as { builtin?: string; notifyChannel?: string }[];
    expect(afterCreate).toHaveLength(4);
    expect(afterCreate.filter((t) => t.builtin !== undefined).map((t) => t.builtin).sort()).toEqual(["daily-brief", "daily-report", "weekly-review"]);
    expect(afterCreate.every((t) => t.builtin === undefined || (t.notifyChannel ?? "inapp") === "inapp")).toBe(true);
    // HTTP 边界剥离客户端 id/builtin（评审 2026-09-29 B3）：伪造内置身份/抢占确定性 id 无效
    const spoof = (await (await fetch(`${baseUrl}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ id: "builtin-daily-brief-hax", builtin: "daily-brief", title: "伪内置", instruction: "x", trigger: { kind: "daily", time: "09:00" } }),
    })).json()) as { id: string; builtin?: string };
    expect(spoof.id).not.toBe("builtin-daily-brief-hax");
    expect(spoof.builtin).toBeUndefined();
    expect((await fetch(`${baseUrl}/api/tasks/${spoof.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(200); // 测试垃圾清理
    // 模板投影端点（评审 #13 单源）：三件套与内置任务同源，label 可读
    const templates = (await (await fetch(`${baseUrl}/api/tasks/templates`, { headers: { cookie } })).json()) as {
      builtin: string;
      title: string;
      label: string;
    }[];
    expect(templates.map((t) => t.builtin)).toEqual(["daily-brief", "daily-report", "weekly-review"]);
    expect(templates.every((t) => t.title !== "" && t.label !== "")).toBe(true);
    expect((await fetch(`${baseUrl}/api/tasks/${created.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ enabled: false }),
    })).status).toBe(200);
    const run = await fetch(`${baseUrl}/api/tasks/${created.id}/run`, { method: "POST", headers: { cookie } });
    expect(run.status).toBe(202);
    let runs: { status: string }[] = [];
    for (let i = 0; i < 40; i++) {
      await sleep(25);
      runs = (await (await fetch(`${baseUrl}/api/tasks/${created.id}/runs`, { headers: { cookie } })).json()) as { status: string }[];
      if (runs.length > 0) break;
    }
    expect(runs.at(-1)).toMatchObject({ status: "ran" });
    // 手动触发要标明来路：注入上下文按 "manual" 写"用户点了立即跑"，不冒充到点触发
    const notices = (await (await fetch(`${baseUrl}/api/notifications`, { headers: { cookie } })).json()) as { text: string }[];
    expect(notices.some((n) => n.text.startsWith("（manual）"))).toBe(true);
    // 列表附最近一次运行（2026-09-30 失败反馈）：failed + detail 直接随 GET /api/tasks 下发，任务行就地可见
    await tasks.recordRun(users.get("lathan")!.uid, created.id, { ts: 2_000, status: "failed", detail: "余额不足" });
    const withLast = (await (await fetch(`${baseUrl}/api/tasks`, { headers: { cookie } })).json()) as {
      id: string;
      lastRun?: { ts: number; status: string; detail?: string } | null;
    }[];
    expect(withLast.find((t) => t.id === created.id)?.lastRun).toMatchObject({ status: "failed", detail: "余额不足" });
    expect(withLast.find((t) => t.id.startsWith("builtin-daily-brief"))?.lastRun).toBe(null); // 未跑过的任务显式 null
    expect((await fetch(`${baseUrl}/api/tasks/${created.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(200);
    const afterDelete = (await (await fetch(`${baseUrl}/api/tasks`, { headers: { cookie } })).json()) as unknown[];
    expect(afterDelete).toHaveLength(3); // 只剩内置三件套（自建已删）
  });

  it("任务编辑入口（2026-09-30，AC5/AC6）：PUT 全字段编辑生效；内置改文案置 customized、resetInstruction 还原；非内置 reset 拒绝", async () => {
    const put = (path: string, body: unknown) =>
      fetch(`${baseUrl}${path}`, { ...json(body), method: "PUT", headers: { "Content-Type": "application/json", cookie } }); // method 必须放在 ...json 之后（json() 设 POST）
    const created = (await (await fetch(`${baseUrl}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ title: "编辑目标", instruction: "原指令", trigger: { kind: "daily", time: "23:00" } }),
    })).json()) as { id: string };

    // 全字段编辑（AC5）：标题/指令/调度/渠道一次 PUT 全生效
    const edited = (await (await put(`/api/tasks/${created.id}`, {
      title: "改名了",
      instruction: "新指令",
      trigger: { kind: "weekly", days: [1, 3], time: "09:30" },
      notifyChannel: "wechat",
    })).json()) as { title: string; instruction: string; trigger: { kind: string; time: string }; notifyChannel?: string };
    expect(edited.title).toBe("改名了");
    expect(edited.instruction).toBe("新指令");
    expect(edited.trigger).toMatchObject({ kind: "weekly", time: "09:30" });
    expect(edited.notifyChannel).toBe("wechat");

    // 内置任务：改指令 → customized 置位（启动同步跳过的标记随行返回）
    const list = (await (await fetch(`${baseUrl}/api/tasks`, { headers: { cookie } })).json()) as {
      id: string;
      builtin?: string;
    }[];
    const brief = list.find((t) => t.builtin === "daily-brief")!;
    const customized = (await (await put(`/api/tasks/${brief.id}`, { instruction: "我的简报口径" })).json()) as {
      customized?: boolean;
      instruction: string;
    };
    expect(customized.customized).toBe(true);
    // resetInstruction：还原默认文案 + 清除标记
    const restored = (await (await put(`/api/tasks/${brief.id}`, { resetInstruction: true })).json()) as {
      customized?: boolean;
      instruction: string;
    };
    expect(restored.customized).toBeUndefined();
    expect(restored.instruction).not.toBe("我的简报口径");
    // 非内置 resetInstruction → 明确报错（server 统一 404 + message）
    const resetNonBuiltin = await put(`/api/tasks/${created.id}`, { resetInstruction: true });
    expect(resetNonBuiltin.status).toBe(404);
    expect(((await resetNonBuiltin.json()) as { error: string }).error).toContain("只适用于内置任务");
    // 清理
    await fetch(`${baseUrl}/api/tasks/${created.id}`, { method: "DELETE", headers: { cookie } });
  });

  it("习惯计划 HTTP（2026-09-30 习惯化，AC1/AC3）：POST /api/plans 带配额落账、today 视图带进度；非法值与一次性 scope 400；PUT 修订配额", async () => {
    // 独立新用户（2026-10-06 修日期敏感）：top3 按用户算且容量只有 3——共用用户的旧 deadline 计划
    // （写死 10-04/10-05）过了日期变逾期后会把习惯挤出 top3，断言随日历漂移；新用户账本干净、永不受前序用例残留影响
    const reg = await fetch(`${baseUrl}/api/auth/register`, json({ username: "habit-fresh", password: "hunter2" }));
    const habitCookie = (reg.headers.get("set-cookie") ?? "").split(";")[0]!;
    const postPlan = (body: unknown) => fetch(`${baseUrl}/api/plans`, { ...json(body), headers: { "Content-Type": "application/json", cookie: habitCookie } });
    expect((await postPlan({ title: "坏配额", scope: "week", timesPerPeriod: 0 })).status).toBe(400);
    expect((await postPlan({ title: "坏配额", scope: "week", timesPerPeriod: 1.5 })).status).toBe(400);
    expect((await postPlan({ title: "坏配额", scope: "deadline", due: isoAfter(7), timesPerPeriod: 3 })).status).toBe(400);
    const habit = (await (await postPlan({ title: "每周运动三天", scope: "week", timesPerPeriod: 3 })).json()) as { planId: string };

    // 打一次卡 → today 视图 1/3 进行中（tz=480 本地口径）
    await fetch(`${baseUrl}/api/checkin`, { ...json({ planId: habit.planId, done: true }), headers: { "Content-Type": "application/json", cookie: habitCookie } });
    const todayOf = async () =>
      (await (await fetch(`${baseUrl}/api/today?tz=480`, { headers: { cookie: habitCookie } })).json()) as {
        plans: { planId: string; state: string; timesPerPeriod?: number; periodCount?: number }[];
        top3: { planId?: string; progress?: string }[];
      };
    const row = (await todayOf()).plans.find((p) => p.planId === habit.planId)!;
    expect(row).toMatchObject({ state: "doing", timesPerPeriod: 3, periodCount: 1 }); // 一卡 ≠ 已完成（用户原始诉求）
    expect((await todayOf()).top3.find((t) => t.planId === habit.planId)?.progress).toBe("1/3");

    // PUT 修订：配额 3→4（mergePlanUpdate 同源）
    const updated = await fetch(`${baseUrl}/api/plans/${habit.planId}`, {
      ...json({ timesPerPeriod: 4 }),
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie: habitCookie },
    });
    expect(updated.status).toBe(200);
    const row2 = (await todayOf()).plans.find((p) => p.planId === habit.planId)!;
    expect(row2.timesPerPeriod).toBe(4);
    expect(row2.periodCount).toBe(1); // 打卡跨修订保留（planId 稳定）
  });

  it("数据导出（2026-09-30 SDD）：JSON 全量附件含账本与会话事件；MD 时间线含日期分组与对话轮次；未登录 401", async () => {
    // AC3：未登录被全局闸拦下
    expect((await fetch(`${baseUrl}/api/export/data.json`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/export/data.md`)).status).toBe(401);

    // AC1：JSON 全量下载——attachment 头 + 账本记录 + 会话事件（此前批次落的数据都在）
    const jsonRes = await fetch(`${baseUrl}/api/export/data.json`, { headers: { cookie } });
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("content-disposition")).toContain("attachment");
    expect(jsonRes.headers.get("content-disposition")).toContain("openprism-export-");
    const parsed = (await jsonRes.json()) as {
      exportedAt: string;
      ledger: { kind: string }[];
      conversations: { cid: string; events: { type: string }[] }[];
    };
    expect(parsed.exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(parsed.ledger.length).toBeGreaterThan(0);
    expect(parsed.ledger.some((r) => r.kind === "plan")).toBe(true);
    expect(parsed.conversations.length).toBeGreaterThan(0);
    expect(parsed.conversations.some((c) => c.events.some((e) => e.type === "user/message"))).toBe(true);

    // AC2：MD 人读时间线
    const mdRes = await fetch(`${baseUrl}/api/export/data.md`, { headers: { cookie } });
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("content-type")).toContain("text/markdown");
    const md = await mdRes.text();
    expect(md).toContain("# OpenPrism 数据导出");
    expect(md).toContain("## 生活记录");
    expect(md).toMatch(/### \d{4}-\d{2}-\d{2} 周./); // 日期分组标题（含星期）
    expect(md).toContain("## 对话记录");
    expect(md).toContain("**用户**");
    expect(md).toContain("**助手**");
  });

  it("notifications：手动跑产出未读→全部已读", async () => {
    let unreadBefore: unknown[] = [];
    for (let i = 0; i < 40; i++) {
      await sleep(25);
      unreadBefore = (await (await fetch(`${baseUrl}/api/notifications?unread=1`, { headers: { cookie } })).json()) as unknown[];
      if (unreadBefore.length > 0) break;
    }
    expect(unreadBefore.length).toBeGreaterThanOrEqual(1);
    expect((await fetch(`${baseUrl}/api/notifications/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ all: true }),
    })).status).toBe(200);
    const unreadAfter = (await (await fetch(`${baseUrl}/api/notifications?unread=1`, { headers: { cookie } })).json()) as unknown[];
    expect(unreadAfter).toHaveLength(0);
  });
});


describe("HTTP API 批次4（盘面/成长/合并归档/硬化）", () => {
  it("安全头常在", async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("盘面：目录/分类页/进步页/合并/归档/取消归档", async () => {
    await fetch(`${baseUrl}/api/flows`, { ...json({ category: "盘面运动", value: 30 }), headers: { "Content-Type": "application/json", cookie } });
    await fetch(`${baseUrl}/api/flows`, { ...json({ category: "盘面餐饮", value: 28 }), headers: { "Content-Type": "application/json", cookie } });
    const panels = (await (await fetch(`${baseUrl}/api/panels`, { headers: { cookie } })).json()) as { categories: { category: string; count: number }[] };
    const names = panels.categories.map((c) => c.category);
    expect(names).toContain("盘面运动");
    expect(names).toContain("盘面餐饮");

    const overview = (await (await fetch(`${baseUrl}/api/panels/overview?period=week&tz=480`, { headers: { cookie } })).json()) as {
      count: number;
      daily: unknown[];
      unitGroups: unknown[];
    };
    expect(overview.count).toBeGreaterThanOrEqual(2);
    expect(overview.daily).toHaveLength(30);
    expect(Array.isArray(overview.unitGroups)).toBe(true);

    const category = (await (await fetch(`${baseUrl}/api/panels/category/盘面运动?period=week&tz=480`, { headers: { cookie } })).json()) as { count: number; daily: unknown[] };
    expect(category.count).toBe(1);
    expect(category.daily).toHaveLength(30);

    const progress = (await (await fetch(`${baseUrl}/api/panels/progress?tz=480`, { headers: { cookie } })).json()) as { streakDays: number; trend14: unknown[] };
    expect(progress.streakDays).toBeGreaterThanOrEqual(1);
    expect(progress.trend14).toHaveLength(14);

    // 合并：盘面运动 → 盘面餐饮
    await fetch(`${baseUrl}/api/panels/merge`, { ...json({ from: "盘面运动", to: "盘面餐饮" }), headers: { "Content-Type": "application/json", cookie } });
    const afterMerge = (await (await fetch(`${baseUrl}/api/panels`, { headers: { cookie } })).json()) as { categories: { category: string; count: number }[] };
    expect(afterMerge.categories.map((c) => c.category)).not.toContain("盘面运动");
    expect(afterMerge.categories.find((c) => c.category === "盘面餐饮")!.count).toBeGreaterThanOrEqual(2);

    // 归档/取消
    await fetch(`${baseUrl}/api/panels/archive`, { ...json({ name: "盘面餐饮" }), headers: { "Content-Type": "application/json", cookie } });
    const archived = (await (await fetch(`${baseUrl}/api/panels`, { headers: { cookie } })).json()) as { categories: { category: string }[]; archived: string[] };
    expect(archived.categories.map((c) => c.category)).not.toContain("盘面餐饮");
    expect(archived.archived).toContain("盘面餐饮");
    await fetch(`${baseUrl}/api/panels/unarchive`, { ...json({ name: "盘面餐饮" }), headers: { "Content-Type": "application/json", cookie } });
    const restored = (await (await fetch(`${baseUrl}/api/panels`, { headers: { cookie } })).json()) as { categories: { category: string }[] };
    expect(restored.categories.map((c) => c.category)).toContain("盘面餐饮");
  });

  it("认证限速：同 IP+用户名 1 分钟超 10 次尝试 → 429", async () => {
    let saw429 = false;
    for (let i = 0; i < 12; i++) {
      const res = await fetch(`${baseUrl}/api/auth/login`, json({ username: "ratelimit-target", password: "wrong-password" }));
      if (res.status === 429) {
        saw429 = true;
        break;
      }
    }
    expect(saw429).toBe(true);
  });
});

  it("多模型接入：新增（Key 只回 hasKey 永不回传）→ 列表 → 切换激活 → 删除回落；测试连接走注入 adapter", async () => {
    const addA = (await (await fetch(`${baseUrl}/api/models`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ baseURL: "https://api.deepseek.com", apiKey: "sk-test-123", model: "deepseek-chat", contextWindow: 128000 }),
    })).json()) as { id: string };
    const listA = (await (await fetch(`${baseUrl}/api/models`, { headers: { cookie } })).json()) as {
      activeId: string | null;
      providers: { id: string; platform: string; contextWindow: number | null; hasKey: boolean }[];
    };
    expect(listA.activeId).toBe(addA.id); // 首个自动激活
    expect(listA.providers[0]).toMatchObject({ platform: "DeepSeek", contextWindow: 128000, hasKey: true });
    expect(JSON.stringify(listA)).not.toContain("sk-test-123");
    expect((await (await fetch(`${baseUrl}/api/model`, { headers: { cookie } })).json()) as Record<string, unknown>).toMatchObject({
      baseURL: "https://api.deepseek.com",
      model: "deepseek-chat",
      hasKey: true,
    });

    const addB = (await (await fetch(`${baseUrl}/api/models`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ baseURL: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4.6" }),
    })).json()) as { id: string };
    const listB = (await (await fetch(`${baseUrl}/api/models`, { headers: { cookie } })).json()) as { activeId: string | null };
    expect(listB.activeId).toBe(addA.id); // 新增不抢激活
    expect((await fetch(`${baseUrl}/api/models/${addB.id}/active`, { method: "PUT", headers: { cookie } })).status).toBe(200);
    const activeNow = (await (await fetch(`${baseUrl}/api/model`, { headers: { cookie } })).json()) as { model: string };
    expect(activeNow.model).toBe("glm-4.6");

    const badAdd = await fetch(`${baseUrl}/api/models`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ baseURL: "ftp://bad", model: "x" }),
    });
    expect(badAdd.status).toBe(400);
    const badWindow = await fetch(`${baseUrl}/api/models`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ baseURL: "https://ok.com", model: "x", contextWindow: 5 }),
    });
    expect(badWindow.status).toBe(400);

    const testConn = (await (await fetch(`${baseUrl}/api/models/${addA.id}/test`, { method: "POST", headers: { cookie } })).json()) as { ok: boolean };
    expect(testConn.ok).toBe(true);

    expect((await fetch(`${baseUrl}/api/models/${addB.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(200);
    const listAfter = (await (await fetch(`${baseUrl}/api/models`, { headers: { cookie } })).json()) as { activeId: string | null; providers: unknown[] };
    expect(listAfter.providers).toHaveLength(1);
    expect(listAfter.activeId).toBe(addA.id); // 删激活行 → 回落到剩余的最近一个
  });
});

describe("HTTP API 批次5（多模态图片与个人资料）", () => {
  /** 合法 PNG 头 + 填充：附件校验只认签名，测试不依赖真实图片解码 */
  const PNG_BASE64 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8, 1)]).toString("base64");
  const post = (path: string, body: unknown): Promise<Response> =>
    fetch(`${baseUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify(body) });
  const put = (path: string, body: unknown): Promise<Response> =>
    fetch(`${baseUrl}${path}`, { method: "PUT", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify(body) });

  it("个人资料：me 默认空形象 → 保存 emoji/色盘/头像 → me 反映；外链头像 400；空串清空", async () => {
    const before = (await (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } })).json()) as {
      face: { avatar: string; emoji: string; color: string };
    };
    expect(before.face).toEqual({ avatar: "", emoji: "", color: "" });

    const saved = (await (await put("/api/auth/profile", { emoji: "🦊", color: "#b0501e", avatar: "data:image/png;base64,AAAA" })).json()) as {
      username: string;
      face: { avatar: string; emoji: string; color: string };
    };
    expect(saved.username).toBe("lathan");
    expect(saved.face).toEqual({ avatar: "data:image/png;base64,AAAA", emoji: "🦊", color: "#b0501e" });

    const after = (await (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } })).json()) as { face: unknown };
    expect(after.face).toEqual(saved.face);

    expect((await put("/api/auth/profile", { avatar: "http://evil/a.png" })).status).toBe(400);
    const cleared = (await (await put("/api/auth/profile", { avatar: "" })).json()) as { face: { avatar: string } };
    expect(cleared.face.avatar).toBe("");
  });

  it("模型多模态开关：新增带标记 → 列表带出 → PUT 可改；embedding 用途强制关掉；非布尔 400", async () => {
    const vision = (await (await post("/api/models", { baseURL: "https://api.openai.com/v1", model: "gpt-5.2", multimodal: true })).json()) as {
      id: string;
    };
    const listed = (await (await fetch(`${baseUrl}/api/models`, { headers: { cookie } })).json()) as {
      providers: { id: string; multimodal: boolean; kind: string }[];
    };
    expect(listed.providers.find((p) => p.id === vision.id)).toMatchObject({ multimodal: true, kind: "chat" });

    expect((await put(`/api/models/${vision.id}`, { multimodal: false })).status).toBe(200);
    const off = (await (await fetch(`${baseUrl}/api/models`, { headers: { cookie } })).json()) as {
      providers: { id: string; multimodal: boolean }[];
    };
    expect(off.providers.find((p) => p.id === vision.id)!.multimodal).toBe(false);
    expect((await put(`/api/models/${vision.id}`, { multimodal: true })).status).toBe(200);

    const embedding = (await (
      await post("/api/models", { baseURL: "https://api.jina.ai/v1", model: "jina-embeddings-v5-text-small", kind: "embedding", multimodal: true })
    ).json()) as { id: string };
    const withEmbedding = (await (await fetch(`${baseUrl}/api/models`, { headers: { cookie } })).json()) as {
      providers: { id: string; multimodal: boolean; kind: string }[];
    };
    expect(withEmbedding.providers.find((p) => p.id === embedding.id)).toMatchObject({ multimodal: false, kind: "embedding" });

    expect((await post("/api/models", { baseURL: "https://x.example.com/v1", model: "x", multimodal: "也许" })).status).toBe(400);

    // 清理：删掉本用例新增的两行，后面的用例按原有供应商列表断言
    await fetch(`${baseUrl}/api/models/${vision.id}`, { method: "DELETE", headers: { cookie } });
    await fetch(`${baseUrl}/api/models/${embedding.id}`, { method: "DELETE", headers: { cookie } });
  });

  it("图片消息：模型没勾多模态 → 409 model_not_multimodal；勾上后图片块随消息落库", async () => {
    const attachment = { kind: "image", name: "shot.png", mediaType: "image/png", dataBase64: PNG_BASE64 };
    const plainConv = (await (await post("/api/conversations", {})).json()) as { id: string };

    const rejected = await post(`/api/conversations/${plainConv.id}/messages`, { text: "看看这张", attachments: [attachment] });
    expect(rejected.status).toBe(409);
    expect(((await rejected.json()) as { code?: string }).code).toBe("model_not_multimodal");
    const eventsAfterReject = (await (await fetch(`${baseUrl}/api/conversations/${plainConv.id}/events`, { headers: { cookie } })).json()) as unknown[];
    expect(eventsAfterReject).toHaveLength(0); // 回合没开始，一条事件都不落

    const malformed = await post(`/api/conversations/${plainConv.id}/messages`, {
      text: "坏附件",
      attachments: [{ kind: "image", name: "a.png", mediaType: "image/png", dataBase64: "!!!not base64!!!" }],
    });
    expect(malformed.status).toBe(400);
    expect(((await post(`/api/conversations/${plainConv.id}/messages`, { text: "空消息", attachments: [{ kind: "file", name: "a.md", mediaType: "text/markdown", text: " " }] })).status)).toBe(400);

    multimodalModel = true;
    try {
      const visionConv = (await (await post("/api/conversations", {})).json()) as { id: string };
      const accepted = await post(`/api/conversations/${visionConv.id}/messages`, {
        text: "看看这张",
        attachments: [attachment, { kind: "file", name: "note.md", mediaType: "text/markdown", text: "# 备注" }],
      });
      expect(accepted.status).toBe(202);

      let events: { type: string; message?: { content: unknown[] } }[] = [];
      for (let i = 0; i < 120; i++) {
        await sleep(25);
        events = (await (await fetch(`${baseUrl}/api/conversations/${visionConv.id}/events`, { headers: { cookie } })).json()) as typeof events;
        if (events.some((e) => e.type === "turn/end")) break;
      }
      const userEvent = events.find((e) => e.type === "user/message")!;
      // 图片分离（2026-10-17 媒体膨胀治理）：事件落引用形态（blobRef，无 data）；文本附件照旧内联
      const blobRef = createHash("sha256").update(Buffer.from(PNG_BASE64, "base64")).digest("hex");
      expect(userEvent.message!.content).toEqual([
        { type: "text", text: "看看这张" },
        { type: "image", mediaType: "image/png", blobRef },
        { type: "file", name: "note.md", mediaType: "text/markdown", text: "# 备注" },
      ]);
      // blob 路由：本人会话取回原字节；不存在的 ref 404
      const blobRes = await fetch(`${baseUrl}/api/conversations/${visionConv.id}/blobs/${blobRef}`, { headers: { cookie } });
      expect(blobRes.status).toBe(200);
      expect(Buffer.from(await blobRes.arrayBuffer()).toString("base64")).toBe(PNG_BASE64);
      expect(blobRes.headers.get("content-type")).toBe("image/png");
      expect((await fetch(`${baseUrl}/api/conversations/${visionConv.id}/blobs/${"0".repeat(64)}`, { headers: { cookie } })).status).toBe(404);
    } finally {
      multimodalModel = false;
    }
  });

  it("历史里有图片时切换模型/伙伴到不支持图片的模型 → 409", async () => {
    multimodalModel = true;
    try {
      const conv = (await (await post("/api/conversations", {})).json()) as { id: string };
      expect(
        (
          await post(`/api/conversations/${conv.id}/messages`, {
            text: "看图",
            attachments: [{ kind: "image", name: "shot.png", mediaType: "image/png", dataBase64: PNG_BASE64 }],
          })
        ).status,
      ).toBe(202);
      for (let i = 0; i < 120; i++) {
        await sleep(25);
        const events = (await (await fetch(`${baseUrl}/api/conversations/${conv.id}/events`, { headers: { cookie } })).json()) as { type: string }[];
        if (events.some((e) => e.type === "turn/end")) break;
      }
      multimodalModel = false;
      const plain = (await (await post("/api/models", { baseURL: "https://api.deepseek.com", model: "deepseek-chat" })).json()) as { id: string };
      const switched = await put(`/api/conversations/${conv.id}/model`, { providerId: plain.id });
      expect(switched.status).toBe(409);
      expect(((await switched.json()) as { code?: string }).code).toBe("model_not_multimodal");
      await fetch(`${baseUrl}/api/models/${plain.id}`, { method: "DELETE", headers: { cookie } });
    } finally {
      multimodalModel = false;
    }
  });
});

describe("静态托管与会话事件分段（2026-09-23 手机浏览器适配）", () => {
  /** 裸 HTTP 请求：不经 fetch 的透明解压，直接看原始响应头与字节 */
  const rawGet = (urlStr: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
      httpGet(urlStr, { headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk as Buffer));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      }).on("error", reject);
    });

  it("gzip：Accept-Encoding 带 gzip 时文本资源压缩返回，Vary 与长缓存头正确", async () => {
    const res = await rawGet(`${staticUrl}/assets/app-abc123.js`, { "Accept-Encoding": "gzip" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.headers["vary"]).toBe("Accept-Encoding");
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(gunzipSync(res.body).toString("utf8")).toBe('console.log("op");\n'.repeat(400));
  });

  it("不带 Accept-Encoding 时原样返回；PNG 二进制不压缩", async () => {
    const js = await rawGet(`${staticUrl}/assets/app-abc123.js`);
    expect(js.status).toBe(200);
    expect(js.headers["content-encoding"]).toBeUndefined();
    expect(js.body.toString("utf8")).toBe('console.log("op");\n'.repeat(400));
    const png = await rawGet(`${staticUrl}/icon.png`, { "Accept-Encoding": "gzip" });
    expect(png.headers["content-encoding"]).toBeUndefined();
    expect(png.headers["content-type"]).toBe("image/png");
    expect(png.headers["cache-control"]).toBe("public, max-age=604800");
  });

  it("入口与清单不缓存；webmanifest 的 Content-Type 正确", async () => {
    const html = await rawGet(`${staticUrl}/`);
    expect(html.status).toBe(200);
    expect(String(html.headers["content-type"])).toContain("text/html");
    expect(html.headers["cache-control"]).toBe("no-cache");
    const manifest = await rawGet(`${staticUrl}/manifest.webmanifest`, { "Accept-Encoding": "gzip" });
    expect(String(manifest.headers["content-type"])).toContain("application/manifest+json");
    expect(manifest.headers["cache-control"]).toBe("no-cache");
  });

  it("events 归属校验：他人会话 404，本人 200", async () => {
    const created = (await (
      await fetch(`${baseUrl}/api/conversations`, { method: "POST", headers: { "Content-Type": "application/json", cookie }, body: "{}" })
    ).json()) as { id: string };
    const mine = await fetch(`${baseUrl}/api/conversations/${created.id}/events`, { headers: { cookie } });
    expect(mine.status).toBe(200);

    const reg = await fetch(`${baseUrl}/api/auth/register`, json({ username: "intruder-1", password: "hunter2" }));
    expect(reg.status).toBe(200);
    const intruderCookie = reg.headers.get("set-cookie")!.split(";")[0]!;
    const other = await fetch(`${baseUrl}/api/conversations/${created.id}/events`, { headers: { cookie: intruderCookie } });
    expect(other.status).toBe(404);
    expect(await other.text()).not.toContain("user/message");
  });

  it("events 分段：limit 取最近、before 向上翻页、非法参数 400", async () => {
    const cid = "paging-conv-1";
    db.prepare("INSERT INTO conversations (cid, uid, title, created_ts) VALUES (?, ?, '分段', 1000)").run(cid, users.get("lathan")!.uid);
    const insert = db.prepare(
      "INSERT INTO conversation_events (cid, seq, type, ts, role, event_json) VALUES (?, ?, 'user/message', ?, 'user', ?)",
    );
    for (let i = 0; i < 7; i++) {
      insert.run(cid, i, i, JSON.stringify({ type: "user/message", seq: i, ts: i, message: { role: "user", content: [{ type: "text", text: "m" + i }] } }));
    }
    const seqsOf = async (query: string) => {
      const res = await fetch(`${baseUrl}/api/conversations/${cid}/events${query}`, { headers: { cookie } });
      const body = (await res.json()) as { seq: number }[] | { error: string };
      // 400 用例的 body 是 {error}，只有 200 才是事件数组
      return { status: res.status, seqs: Array.isArray(body) ? body.map((e) => e.seq) : [] };
    };
    expect(await seqsOf("")).toEqual({ status: 200, seqs: [0, 1, 2, 3, 4, 5, 6] });
    expect(await seqsOf("?limit=3")).toEqual({ status: 200, seqs: [4, 5, 6] });
    expect(await seqsOf("?limit=3&before=4")).toEqual({ status: 200, seqs: [1, 2, 3] });
    expect(await seqsOf("?limit=5&before=1")).toEqual({ status: 200, seqs: [0] });
    expect(await seqsOf("?limit=5&before=0")).toEqual({ status: 200, seqs: [] });
    expect((await seqsOf("?limit=0")).status).toBe(400);
    expect((await seqsOf("?limit=201")).status).toBe(400);
    expect((await seqsOf("?before=-1")).status).toBe(400);
    expect((await seqsOf("?before=abc")).status).toBe(400);
  });
});

describe("企业微信插件桥路由（2026-12-25 唯一微信入口）", () => {
  const TEST_AES_KEY = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

  it("401 门：未登录管理端点全拒", async () => {
    expect((await fetch(`${baseUrl}/api/wecom/config`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/wecom/config`, { method: "PUT" })).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/wecom/config`, { method: "DELETE" })).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/wecom/test`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/wecom/agent`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/wecom/agent`, { method: "PUT" })).status).toBe(401);
  });

  it("配置保存 → 回调 GET 验签解密 → 测试发送 → notifyChannel=wechat → 删除配置", async () => {
    const me = (await (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } })).json()) as { uid: string };
    const init = (await (await fetch(`${baseUrl}/api/wecom/config`, { headers: { cookie } })).json()) as { configured: boolean; callbackPath: string };
    expect(init.configured).toBe(false);
    expect(init.callbackPath).toBe(`/api/wecom/callback/${encodeURIComponent(me.uid)}`);

    // 非法 AESKey → 400
    const badCfg = await fetch(`${baseUrl}/api/wecom/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ corpId: "ww123", agentId: 1000002, secret: "sec-1", token: "tok-1", encodingAesKey: "short", allowUser: "lathan" }),
    });
    expect(badCfg.status).toBe(400);

    // 正常保存
    const saved = await fetch(`${baseUrl}/api/wecom/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ corpId: "ww123", agentId: 1000002, secret: "sec-1", token: "tok-1", encodingAesKey: TEST_AES_KEY, allowUser: "lathan" }),
    });
    expect(saved.status).toBe(200);
    const view = (await saved.json()) as { configured: boolean; enabled: boolean; hasSecret: boolean; secret?: string };
    expect(view.configured).toBe(true);
    expect(view.enabled).toBe(true);
    expect(view.hasSecret).toBe(true);
    expect(view.secret).toBeUndefined(); // 密钥不回显

    // 回调 GET 验证 URL（免登录态，靠签名 + AES 解密校验）
    const echo = encryptWecomMessage(TEST_AES_KEY, "ww123", "echo-hello");
    const sig = computeWecomSignature("tok-1", "1700000000", "nonce-1", echo);
    const verifyRes = await fetch(
      `${baseUrl}/api/wecom/callback/${encodeURIComponent(me.uid)}?msg_signature=${sig}&timestamp=1700000000&nonce=nonce-1&echostr=${encodeURIComponent(echo)}`,
    );
    expect(verifyRes.status).toBe(200);
    expect(await verifyRes.text()).toBe("echo-hello");

    // 篡改签名 与 未配置 UID → 均返回模糊 403 "forbidden"（防 UID 枚举）；畸形编码 → 400
    const badSig = await fetch(
      `${baseUrl}/api/wecom/callback/${encodeURIComponent(me.uid)}?msg_signature=deadbeef&timestamp=1700000000&nonce=nonce-1&echostr=${encodeURIComponent(echo)}`,
    );
    expect(badSig.status).toBe(403);
    expect(await badSig.text()).toBe("forbidden");
    const unknownUid = await fetch(
      `${baseUrl}/api/wecom/callback/nonexistent-user?msg_signature=deadbeef&timestamp=1700000000&nonce=nonce-1&echostr=${encodeURIComponent(echo)}`,
    );
    expect(unknownUid.status).toBe(403);
    expect(await unknownUid.text()).toBe("forbidden");
    expect((await fetch(`${baseUrl}/api/wecom/callback/%E0%A4%A`)).status).toBe(400);

    // 回调 POST 合法签名事件（免登录态，立即回空 200）
    const evXml = encryptWecomMessage(TEST_AES_KEY, "ww123", "<xml><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[enter_agent]]></Event></xml>");
    const evSig = computeWecomSignature("tok-1", "1700000001", "nonce-2", evXml);
    const postRes = await fetch(
      `${baseUrl}/api/wecom/callback/${encodeURIComponent(me.uid)}?msg_signature=${evSig}&timestamp=1700000001&nonce=nonce-2`,
      { method: "POST", headers: { "Content-Type": "text/xml" }, body: `<xml><Encrypt><![CDATA[${evXml}]]></Encrypt></xml>` },
    );
    expect(postRes.status).toBe(200);
    expect(await postRes.text()).toBe("");

    // 测试发送
    wecomScript.set("/cgi-bin/gettoken", { errcode: 0, access_token: "at-1", expires_in: 7200 });
    wecomScript.set("/cgi-bin/message/send", { errcode: 0, errmsg: "ok" });
    const testRes = await fetch(`${baseUrl}/api/wecom/test`, { method: "POST", headers: { cookie } });
    expect(testRes.status).toBe(200);
    expect(await testRes.json()).toEqual({ ok: true });

    // 任务通知渠道：非法值 400，wechat 落库往返
    const bad = await fetch(`${baseUrl}/api/tasks`, {
      ...json({ title: "t", instruction: "i", trigger: { kind: "daily", time: "09:00" }, notifyChannel: "sms" }),
      headers: { "Content-Type": "application/json", cookie },
    });
    expect(bad.status).toBe(400);
    const ok = await fetch(`${baseUrl}/api/tasks`, {
      ...json({ title: "喝水", instruction: "提醒喝水", trigger: { kind: "daily", time: "09:00" }, notifyChannel: "wechat" }),
      headers: { "Content-Type": "application/json", cookie },
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { notifyChannel?: string }).notifyChannel).toBe("wechat");

    // 删除配置
    const del = await fetch(`${baseUrl}/api/wecom/config`, { method: "DELETE", headers: { cookie } });
    expect(del.status).toBe(200);
    const after = (await (await fetch(`${baseUrl}/api/wecom/config`, { headers: { cookie } })).json()) as { configured: boolean };
    expect(after.configured).toBe(false);
  });

  it("微信对话伙伴：默认 null → 切到具体 → 切回 null；非法 id 404", async () => {
    const initial = (await (await fetch(`${baseUrl}/api/wecom/agent`, { headers: { cookie } })).json()) as { agentId: string | null };
    expect(initial.agentId).toBeNull();

    const created = (await (await fetch(`${baseUrl}/api/agents`, {
      ...json({ name: "教练", persona: "# 教练\n盯训练。" }),
      headers: { "Content-Type": "application/json", cookie },
    })).json()) as { id: string };

    const put = (agentId: string | null) =>
      fetch(`${baseUrl}/api/wecom/agent`, { ...json({ agentId }), method: "PUT", headers: { "Content-Type": "application/json", cookie } });

    expect((await put(created.id)).status).toBe(200);
    expect(((await (await fetch(`${baseUrl}/api/wecom/agent`, { headers: { cookie } })).json()) as { agentId: string | null }).agentId).toBe(created.id);

    expect((await put(null)).status).toBe(200);
    expect(((await (await fetch(`${baseUrl}/api/wecom/agent`, { headers: { cookie } })).json()) as { agentId: string | null }).agentId).toBeNull();

    expect((await put("aid-nope")).status).toBe(404);
  });
});

describe("模型连接测试（表单草稿 /api/models/test + 挂起端点超时，2026-10-01）", () => {
  /** 起一台按需改写 deps 的临时实例（同 db/会话，cookie 通用） */
  const spin = async (patch: Record<string, unknown>): Promise<{ url: string; close: () => Promise<void> }> => {
    const server = createAppServer({ ...serverDeps, ...patch } as Parameters<typeof createAppServer>[0]);
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    return {
      url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
    };
  };
  const post = (url: string, body: unknown) =>
    fetch(`${url}/api/models/test`, { method: "POST", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify(body) });

  it("未保存草稿直测：配置与密封 Key 传给 tester（OpenCode Go 场景）；编辑留空沿用已存 Key", async () => {
    const captured: { uid: string; config: import("../src/app/secretbox").ModelConfig | null }[] = [];
    const instance = await spin({
      modelTester: async (uid: string, config: import("../src/app/secretbox").ModelConfig | null) => {
        captured.push({ uid, config });
      },
    });
    try {
      // 新草稿带 Key：baseURL/model 原样到达 tester，Key 以密封态传入、可解出明文
      const draft = await post(instance.url, { baseURL: "https://opencode.ai/zen/go/v1", model: "kimi-k3", apiKey: "sk-draft" });
      expect(((await draft.json()) as { ok: boolean }).ok).toBe(true);
      expect(captured).toHaveLength(1);
      const me = (await (await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } })).json()) as { uid: string };
      expect(captured[0]!.uid).toBe(me.uid);
      expect(captured[0]!.config?.baseURL).toBe("https://opencode.ai/zen/go/v1");
      expect(captured[0]!.config?.model).toBe("kimi-k3");
      expect(open(serverDeps.masterKey, captured[0]!.config?.keyEnc ?? "")).toBe("sk-draft");

      // 编辑已有行、Key 留空 → 沿用该行已存 Key（与保存语义一致）
      const add = (await (await fetch(`${baseUrl}/api/models`, {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie },
        body: JSON.stringify({ baseURL: "https://api.deepseek.com", model: "deepseek-chat", apiKey: "sk-stored" }),
      })).json()) as { id: string };
      const editDraft = await post(instance.url, { baseURL: "https://api.deepseek.com", model: "deepseek-chat", editingId: add.id });
      expect(((await editDraft.json()) as { ok: boolean }).ok).toBe(true);
      expect(captured).toHaveLength(2);
      expect(open(serverDeps.masterKey, captured[1]!.config?.keyEnc ?? "")).toBe("sk-stored");

      // 校验失败也回 200 + ok:false（连接测试端点的错误语义），不落库
      const before = (await (await fetch(`${baseUrl}/api/models`, { headers: { cookie } })).json()) as { providers: unknown[] };
      const badUrl = await post(instance.url, { baseURL: "ftp://bad", model: "x" });
      expect(((await badUrl.json()) as { ok: boolean; error?: string }).error).toContain("baseURL");
      const noModel = await post(instance.url, { baseURL: "https://ok.example.com/v1", model: "" });
      expect(((await noModel.json()) as { ok: boolean; error?: string }).error).toContain("model");
      const after = (await (await fetch(`${baseUrl}/api/models`, { headers: { cookie } })).json()) as { providers: unknown[] };
      expect(after.providers).toHaveLength(before.providers.length);

      await fetch(`${baseUrl}/api/models/${add.id}`, { method: "DELETE", headers: { cookie } });
    } finally {
      await instance.close();
    }
  });

  it("embedding 草稿：走 embeddingConfigTester（按配置直测），不碰 modelTester", async () => {
    const embedCaptured: { baseURL: string; model: string }[] = [];
    let chatCalls = 0;
    const instance = await spin({
      modelTester: async () => {
        chatCalls += 1;
      },
      embeddingConfigTester: async (config: import("../src/app/secretbox").ModelConfig) => {
        embedCaptured.push({ baseURL: config.baseURL, model: config.model });
      },
    });
    try {
      const res = await post(instance.url, { baseURL: "https://e.example.com/v1", model: "emb-1", kind: "embedding", apiKey: "sk-e" });
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
      expect(embedCaptured).toEqual([{ baseURL: "https://e.example.com/v1", model: "emb-1" }]);
      expect(chatCalls).toBe(0);
    } finally {
      await instance.close();
    }
  });

  it("挂起端点：总时长兜底到点中断，报「连接超时」而非让前端无限等", async () => {
    // fetch 永不返回，仅在 abort 时拒绝（模拟连不上/黑洞端点）；超时注入 30ms（小真实延迟）
    const hangingFetch = (_url: string, init?: { signal?: AbortSignal }) =>
      new Promise<never>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })));
      });
    const instance = await spin({ modelTester: undefined, modelTestTimeoutMs: 30, env: { ...nodeEnv, fetch: hangingFetch as unknown as typeof nodeEnv.fetch } });
    try {
      const res = await post(instance.url, { baseURL: "https://hang.example.com/v1", model: "m" });
      const body = (await res.json()) as { ok: boolean; error?: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("连接超时");
    } finally {
      await instance.close();
    }
  });
});

describe("HTTP API 工作台化一期（2026-10-12：场景标签 + 自定义卡片）", () => {
  it("场景标签：PUT scene 打标 → list 带 scene；null 清空；空白 400；他人 cid 404", async () => {
    const created = await fetch(`${baseUrl}/api/conversations`, { ...json({}), headers: { "Content-Type": "application/json", cookie } });
    const conv = (await created.json()) as { id: string };

    const put = await fetch(`${baseUrl}/api/conversations/${conv.id}/scene`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ scene: "装修" }),
    });
    expect(put.status).toBe(200);
    expect(((await put.json()) as { scene?: string }).scene).toBe("装修");

    const list = (await (await fetch(`${baseUrl}/api/conversations`, { headers: { cookie } })).json()) as { id: string; scene?: string | null }[];
    expect(list.find((c) => c.id === conv.id)?.scene).toBe("装修");

    const blank = await fetch(`${baseUrl}/api/conversations/${conv.id}/scene`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ scene: "   " }),
    });
    expect(blank.status).toBe(400);

    const clear = await fetch(`${baseUrl}/api/conversations/${conv.id}/scene`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ scene: null }),
    });
    expect(clear.status).toBe(200);
    const after = (await (await fetch(`${baseUrl}/api/conversations`, { headers: { cookie } })).json()) as { id: string; scene?: string | null }[];
    expect(after.find((c) => c.id === conv.id)?.scene).toBeNull();

    const reg = await fetch(`${baseUrl}/api/auth/register`, json({ username: "sceneother", password: "hunter2" }));
    const otherCookie = reg.headers.get("set-cookie")!.split(";")[0]!;
    const trespass = await fetch(`${baseUrl}/api/conversations/${conv.id}/scene`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie: otherCookie },
      body: JSON.stringify({ scene: "偷标" }),
    });
    expect(trespass.status).toBe(404);
  });

  it("自定义卡片 CRUD：建 note/progress → list → 改进度 → 删；u1/u2 隔离；非法 kind 400", async () => {
    const note = await fetch(`${baseUrl}/api/widgets`, {
      ...json({ kind: "note", title: "本周聚焦", payload: { text: "搞定发票报销" } }),
      headers: { "Content-Type": "application/json", cookie },
    });
    expect(note.status).toBe(200);
    const noteCard = (await note.json()) as { id: string; kind: string };

    const progress = await fetch(`${baseUrl}/api/widgets`, {
      ...json({ kind: "progress", title: "读书", payload: { value: 120, target: 300, unit: "页" } }),
      headers: { "Content-Type": "application/json", cookie },
    });
    const progressCard = (await progress.json()) as { id: string; payload: { value: number; target: number; unit?: string } };
    expect(progressCard.payload).toEqual({ value: 120, target: 300, unit: "页" });

    const updated = await fetch(`${baseUrl}/api/widgets/${progressCard.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ payload: { value: 150 } }),
    });
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { payload: { value: number; target: number } }).payload).toEqual({ value: 150, target: 300, unit: "页" });

    const badKind = await fetch(`${baseUrl}/api/widgets`, {
      ...json({ kind: "chart", title: "x", payload: {} }),
      headers: { "Content-Type": "application/json", cookie },
    });
    expect(badKind.status).toBe(400);

    // uid 隔离：他人看不到、改不了
    const reg = await fetch(`${baseUrl}/api/auth/register`, json({ username: "widgetother", password: "hunter2" }));
    const otherCookie = reg.headers.get("set-cookie")!.split(";")[0]!;
    const otherList = (await (await fetch(`${baseUrl}/api/widgets`, { headers: { cookie: otherCookie } })).json()) as unknown[];
    expect(otherList).toHaveLength(0);
    const otherPut = await fetch(`${baseUrl}/api/widgets/${noteCard.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie: otherCookie },
      body: JSON.stringify({ title: "偷改" }),
    });
    expect(otherPut.status).toBe(404);

    const removed = await fetch(`${baseUrl}/api/widgets/${noteCard.id}`, { method: "DELETE", headers: { cookie } });
    expect(removed.status).toBe(200);
    const mine = (await (await fetch(`${baseUrl}/api/widgets`, { headers: { cookie } })).json()) as { id: string }[];
    expect(mine).toHaveLength(1);
    expect(mine[0]!.id).toBe(progressCard.id);
  });
});

describe("手动压缩路由（2026-10-19 手动压缩入口）", () => {
  it("POST /compact：归属不符 404；空会话无可压缩区间 400 且错误可读", async () => {
    const created = await fetch(`${baseUrl}/api/conversations`, {
      ...json({}),
      headers: { "Content-Type": "application/json", cookie },
    });
    const conv = (await created.json()) as { id: string };

    // 他人会话按不存在拒绝
    const reg = await fetch(`${baseUrl}/api/auth/register`, json({ username: "compactother", password: "hunter2" }));
    const otherCookie = reg.headers.get("set-cookie")!.split(";")[0]!;
    const foreign = await fetch(`${baseUrl}/api/conversations/${conv.id}/compact`, { method: "POST", headers: { cookie: otherCookie } });
    expect(foreign.status).toBe(404);

    // 本人空会话：无可压缩区间 → 400 + 可读说明（压缩成功的 200 路径由 app-conversations 的 compactNow 用例覆盖）
    const tooShort = await fetch(`${baseUrl}/api/conversations/${conv.id}/compact`, { method: "POST", headers: { cookie } });
    expect(tooShort.status).toBe(400);
    expect(((await tooShort.json()) as { error?: string }).error).toContain("会话还太短");
  });
});

// ---------------------------------------------------------------------------
// 技能安装与沙箱路由（2026-10-21 Docker 沙箱化）：独立 server 实例注入 fake 安装器

describe("技能安装与沙箱路由（2026-10-21）", () => {
  let sandboxUrl: string;
  let sandboxServer: ReturnType<typeof createAppServer>;
  let urlCalls: string[] = [];
  let zipCalls: { fileName: string; bytes: Buffer }[] = [];
  let retryCalls: string[] = [];
  const eventsScript = new Map<string, { percent: number; phase: string; message?: string; error?: string }[]>();
  let filesSid = ""; // 有包文件的技能行 id（用例里建行后回填）

  beforeAll(async () => {
    const fakeInstaller = {
      installFromUrl: async (_uid: string, source: string) => {
        urlCalls.push(source);
        if (source === "bad") throw new Error("无法识别的来源");
        return { id: "sk-url" };
      },
      installFromZip: async (_uid: string, fileName: string, bytes: Buffer) => {
        zipCalls.push({ fileName, bytes });
        return { id: "sk-zip" };
      },
      retry: async (_uid: string, sid: string) => {
        retryCalls.push(sid);
        return { id: sid };
      },
      progressStream: async function* (_uid: string, sid: string) {
        for (const event of eventsScript.get(sid) ?? []) yield event;
      },
      hasProgress: (_uid: string, sid: string) => eventsScript.has(sid),
      onBootRecover: () => undefined,
    } as unknown as import("../src/app/skillinstall").SkillInstaller;
    const fakeFiles = {
      list: (_uid: string, sid: string) => (sid === filesSid ? ["scripts/a.py", "refs/x.md"] : []),
      read: (_uid: string, sid: string, path: string) => {
        if (sid === filesSid && path === "scripts/a.py") return "print(1)";
        throw new Error(`文件 "${path}" 不在该技能包里`);
      },
    };
    sandboxServer = createAppServer({ ...serverDeps, skillInstaller: fakeInstaller, skillFiles: fakeFiles });
    await new Promise<void>((resolve) => sandboxServer.listen(0, "127.0.0.1", resolve));
    sandboxUrl = `http://127.0.0.1:${(sandboxServer.address() as { port: number }).port}`;
  });
  afterAll(() => {
    sandboxServer.close();
  });

  it("POST /api/skills/install：合法来源 202 带 id；非法来源 400；来源为空 400", async () => {
    urlCalls = [];
    const ok = await fetch(`${sandboxUrl}/api/skills/install`, { ...json({ source: "https://github.com/o/r" }), headers: { "Content-Type": "application/json", cookie } });
    expect(ok.status).toBe(202);
    expect(await ok.json()).toEqual({ id: "sk-url" });
    expect(urlCalls).toEqual(["https://github.com/o/r"]);
    const bad = await fetch(`${sandboxUrl}/api/skills/install`, { ...json({ source: "bad" }), headers: { "Content-Type": "application/json", cookie } });
    expect(bad.status).toBe(400);
    const empty = await fetch(`${sandboxUrl}/api/skills/install`, { ...json({}), headers: { "Content-Type": "application/json", cookie } });
    expect(empty.status).toBe(400);
  });

  it("POST /api/skills/install-zip：multipart 的 zip 字节原样到达安装器", async () => {
    zipCalls = [];
    const { zipSync, strToU8 } = await import("fflate");
    const zipBytes = Buffer.from(zipSync({ "SKILL.md": strToU8("---\nname: 装包\ndescription: d\n---\n正文") }));
    const boundary = "----openprism-test";
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="pkg.zip"\r\nContent-Type: application/zip\r\n\r\n`),
      zipBytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await fetch(`${sandboxUrl}/api/skills/install-zip`, {
      method: "POST",
      headers: { cookie, "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body,
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ id: "sk-zip" });
    expect(zipCalls).toHaveLength(1);
    expect(zipCalls[0]!.fileName).toBe("pkg.zip");
    expect(zipCalls[0]!.bytes.equals(zipBytes)).toBe(true);
  });

  it("GET /install-events：SSE 流进度到终态收尾；终态行且无历史时合成事件", async () => {
    // 通过粘贴路由建行（ready 终态、无历史事件 → 合成 done）
    const created = await fetch(`${sandboxUrl}/api/skills`, { ...json({ content: "---\nname: 事件技能\ndescription: d\n---\n正文" }), headers: { "Content-Type": "application/json", cookie } });
    const meta = (await created.json()) as { id: string };
    const res = await fetch(`${sandboxUrl}/api/skills/${meta.id}/install-events`, { headers: { cookie } });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain(`"phase":"done"`);
  });

  it("POST /retry：failed 行 202 并调安装器；installing 行 409；未知行 404", async () => {
    retryCalls = [];
    const uidRow = db.prepare("SELECT uid FROM users WHERE username = 'lathan'").get() as { uid: string };
    const failed = await serverDeps.skills.createFromPackage(uidRow.uid, { name: "重试技能", description: "d", pkgSha: "p", bodyMd: "---\nname: 重试技能\ndescription: d\n---\n正文" });
    serverDeps.skills.markFailed(uidRow.uid, failed.id, "上一轮失败");
    const ok = await fetch(`${sandboxUrl}/api/skills/${failed.id}/retry`, { method: "POST", headers: { cookie } });
    expect(ok.status).toBe(202);
    expect(retryCalls).toEqual([failed.id]);

    const installing = await serverDeps.skills.createFromPackage(uidRow.uid, { name: "进行中技能", description: "d", pkgSha: "p", bodyMd: "---\nname: 进行中技能\ndescription: d\n---\n正文" });
    const busy = await fetch(`${sandboxUrl}/api/skills/${installing.id}/retry`, { method: "POST", headers: { cookie } });
    expect(busy.status).toBe(409);

    const unknown = await fetch(`${sandboxUrl}/api/skills/nope/retry`, { method: "POST", headers: { cookie } });
    expect(unknown.status).toBe(404);
  });

  it("POST /enable：切换后列表反映；GET files/file 读取包文件；越权 404", async () => {
    const created = await fetch(`${sandboxUrl}/api/skills`, { ...json({ content: "---\nname: 开关技能\ndescription: d\n---\n正文" }), headers: { "Content-Type": "application/json", cookie } });
    const meta = (await created.json()) as { id: string };
    const off = await fetch(`${sandboxUrl}/api/skills/${meta.id}/enable`, { ...json({ enabled: false }), headers: { "Content-Type": "application/json", cookie } });
    expect(off.status).toBe(200);
    const list = (await (await fetch(`${sandboxUrl}/api/skills`, { headers: { cookie } })).json()) as { id: string; enabled?: boolean }[];
    expect(list.find((s) => s.id === meta.id)!.enabled).toBe(false);

    const uidRow = db.prepare("SELECT uid FROM users WHERE username = 'lathan'").get() as { uid: string };
    const withFiles = await serverDeps.skills.create(uidRow.uid, "---\nname: 文件技能\ndescription: d\n---\n正文");
    filesSid = withFiles.id;
    const files = await fetch(`${sandboxUrl}/api/skills/${withFiles.id}/files`, { headers: { cookie } });
    expect(files.status).toBe(200);
    expect(await files.json()).toEqual({ files: ["scripts/a.py", "refs/x.md"] });
    const one = await fetch(`${sandboxUrl}/api/skills/${withFiles.id}/file?path=scripts/a.py`, { headers: { cookie } });
    expect(await one.json()).toEqual({ content: "print(1)" });
    // 目录穿越拒绝（验收 B1）：路径安全 + 包内成员双重校验
    const escape1 = await fetch(`${sandboxUrl}/api/skills/${withFiles.id}/file?path=${encodeURIComponent("../../../../etc/passwd")}`, { headers: { cookie } });
    expect(escape1.status).toBe(400);
    const escape2 = await fetch(`${sandboxUrl}/api/skills/${withFiles.id}/file?path=${encodeURIComponent("/etc/passwd")}`, { headers: { cookie } });
    expect(escape2.status).toBe(400);
    const notInPackage = await fetch(`${sandboxUrl}/api/skills/${withFiles.id}/file?path=nope.txt`, { headers: { cookie } });
    expect(notInPackage.status).toBe(400);

    const reg = await fetch(`${sandboxUrl}/api/auth/register`, json({ username: "skillother", password: "hunter2" }));
    const otherCookie = reg.headers.get("set-cookie")!.split(";")[0]!;
    const foreign = await fetch(`${sandboxUrl}/api/skills/${withFiles.id}/files`, { headers: { cookie: otherCookie } });
    expect(foreign.status).toBe(404);
  });

  it("GET /artifacts/:ref：入库产物按类型下载；未知 ref 与越权 404", async () => {
    const uidRow = db.prepare("SELECT uid FROM users WHERE username = 'lathan'").get() as { uid: string };
    const owner = await serverDeps.skills.create(uidRow.uid, "---\nname: 产物技能\ndescription: d\n---\n正文");
    const payload = Buffer.from("产物内容");
    const ref = createHash("sha256").update(payload).digest("hex");
    db.prepare("INSERT OR IGNORE INTO conversation_blobs (ref, media_type, data, created_ts) VALUES (?, ?, ?, ?)").run(ref, "text/plain", payload, 1);
    const res = await fetch(`${sandboxUrl}/api/skills/${owner.id}/artifacts/${ref}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain");
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("产物内容");

    const missing = await fetch(`${sandboxUrl}/api/skills/${owner.id}/artifacts/${"0".repeat(64)}`, { headers: { cookie } });
    expect(missing.status).toBe(404);

    // 异账号 sid：他人技能 id + 已知 ref → 404（验收 N5）
    const reg2 = await fetch(`${sandboxUrl}/api/auth/register`, json({ username: "artifactother", password: "hunter2" }));
    const otherCookie2 = reg2.headers.get("set-cookie")!.split(";")[0]!;
    const foreignSid = await fetch(`${sandboxUrl}/api/skills/${owner.id}/artifacts/${ref}`, { headers: { cookie: otherCookie2 } });
    expect(foreignSid.status).toBe(404);
  });
});

describe("技能绑定裁决与热更（2026-10-21）", () => {
  let bindUrl: string;
  let bindServer: ReturnType<typeof createAppServer>;
  const toolSnapshots: string[][] = [];
  let bindCid = "";
  let bindAgentId = "";
  let bindSkillId = "";

  beforeAll(async () => {
    // 独立 mock（fn 步循环取 tools 快照）：共享 server 的脚本是一次性序列，本组要跑多个回合
    const step = (): import("../src/harness/llm/mock").MockScriptStep => ({
      kind: "fn",
      fn: async (request: import("../src/harness/llm/adapter").LlmRequest): Promise<import("../src/harness/llm/adapter").LlmResponse> => {
        toolSnapshots.push((request.tools ?? []).map((t) => t.name));
        return { message: { role: "assistant", content: [{ type: "text", text: "ok" }] } };
      },
    });
    const mock = createMockLlmAdapter([step(), step(), step()]);
    const conversations = new ConversationStore(
      {
        env: nodeEnv,
        sessionLog: (key: string) => Promise.resolve(SqliteSessionLog.open(db, key, () => Date.now())),
        ledgerFor,
        modelConfigFor: async () => ({ baseURL: "https://mock.local", model: "mock-1" }),
        adapterFactory: () => mock.adapter as LlmAdapter,
        now: () => Date.now(),
        agents: serverDeps.agents,
        skills: serverDeps.skills,
        skillFiles: { list: () => [], read: () => { throw new Error("测试不读包文件"); } },
        mcps: serverDeps.mcps,
        memory: serverDeps.memory,
      },
      db,
    );
    bindServer = createAppServer({ ...serverDeps, conversations });
    await new Promise<void>((resolve) => bindServer.listen(0, "127.0.0.1", resolve));
    bindUrl = `http://127.0.0.1:${(bindServer.address() as { port: number }).port}`;

    const uidRow = db.prepare("SELECT uid FROM users WHERE username = 'lathan'").get() as { uid: string };
    const skill = await serverDeps.skills.create(uidRow.uid, "---\nname: 绑定测试技能\ndescription: d\n---\n正文");
    bindSkillId = skill.id;
    const agentRes = await fetch(`${bindUrl}/api/agents`, { ...json({ name: "绑定员", persona: "# p\n干。" }), headers: { "Content-Type": "application/json", cookie } });
    const agent = (await agentRes.json()) as { id: string };
    if (agentRes.status !== 200) throw new Error(`agent 创建失败 ${agentRes.status}: ${JSON.stringify(agent)}`);
    bindAgentId = agent.id;
    const conv = (await (await fetch(`${bindUrl}/api/conversations`, { ...json({}), headers: { "Content-Type": "application/json", cookie } })).json()) as { id: string };
    bindCid = conv.id;
    const switched = await fetch(`${bindUrl}/api/conversations/${bindCid}/agent`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ agentId: bindAgentId }),
    });
    if (switched.status !== 200) throw new Error(`切换伙伴失败 ${switched.status}`);
  });
  afterAll(() => {
    bindServer.close();
  });

  async function sendAndSnapshot(): Promise<string[]> {
    const before = toolSnapshots.length;
    await fetch(`${bindUrl}/api/conversations/${bindCid}/messages`, { ...json({ text: "在吗" }), headers: { "Content-Type": "application/json", cookie } });
    for (let i = 0; i < 120 && toolSnapshots.length === before; i++) await sleep(25);
    return toolSnapshots[toolSnapshots.length - 1]!;
  }

  it("PUT /binding 绑技能后下一回合工具集热更：load_skill / read_skill_file 出现（会话池弃用）", async () => {
    const before = await sendAndSnapshot();
    expect(before).not.toContain("load_skill");
    const bound = await fetch(`${bindUrl}/api/agents/${bindAgentId}/binding`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ binding: { tools: [], skills: [bindSkillId], mcps: [] } }),
    });
    expect(bound.status).toBe(200);
    const after = await sendAndSnapshot();
    expect(after).toContain("load_skill");
    expect(after).toContain("read_skill_file");
  });

  it("SPA History Fallback 与参数校验：非静态路由（含点号动态段）回退 index.html；缺失静态资源/尾斜杠/非法 tz 严控", async () => {
    const tmpStatic = await mkdtemp(join(tmpdir(), "op-spa-"));
    await writeFile(join(tmpStatic, "index.html"), "<!doctype html><div id='root'>SPA</div>", "utf8");
    const spaServer = createAppServer({ ...serverDeps, staticDir: tmpStatic });
    await new Promise<void>((resolve) => spaServer.listen(0, "127.0.0.1", resolve));
    const spaUrl = `http://127.0.0.1:${(spaServer.address() as { port: number }).port}`;
    try {
      const todayRes = await fetch(`${spaUrl}/today?from=wecom`);
      expect(todayRes.status).toBe(200);
      expect(await todayRes.text()).toContain("SPA");

      const dottedRoute = await fetch(`${spaUrl}/chat/conv.1`);
      expect(dottedRoute.status).toBe(200);
      expect(await dottedRoute.text()).toContain("SPA");

      expect((await fetch(`${spaUrl}/assets/nonexistent.js`)).status).toBe(404);
      expect((await fetch(`${spaUrl}/assets/nonexistent.js/`)).status).toBe(404);
      expect((await fetch(`${spaUrl}/assets/`)).status).toBe(404);
      expect((await fetch(`${spaUrl}/api/nonexistent`, { headers: { cookie } })).status).toBe(404);
      expect((await fetch(`${spaUrl}/api/panels/progress?tz=abc`, { headers: { cookie } })).status).toBe(400);
      expect((await fetch(`${spaUrl}/api/panels/overview?tz=9999`, { headers: { cookie } })).status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => spaServer.close(() => resolve()));
      await rm(tmpStatic, { recursive: true, force: true });
    }
  });
});
