// 批次3·tasks：触发器（枚举 + 自研 cron 匹配）、nextDue 单调性、TaskStore CRUD、Scheduler 到点/补跑/跳过
// （tasks/task_runs 表；调度器换实例 = 真实"重启"，数据持久在同库）。

import { describe, expect, it } from "vitest";
import { nodeEnv } from "../src/app/env";
import { createTaskTools, builtinTaskTemplates, cronMatches, describeTrigger, nextDue, Scheduler, taskTriggerMessage, TaskStore, type TaskDef, type TaskRunTrigger, type TaskTrigger } from "../src/app/tasks";
import { testDb } from "./helpers-db";
import { deferred, sleep } from "./helpers";

const TZ = 480; // UTC+8
const T = (s: string): number => Date.parse(s); // UTC 解析

describe("cronMatches", () => {
  it("* / 数字 / 范围 / 列表 / 步进 / 周日 0|7", () => {
    // 2026-09-03 12:30 UTC = 周四
    const d = new Date(T("2026-09-03T12:30:00Z"));
    expect(cronMatches("30 12 * * *", d)).toBe(true);
    expect(cronMatches("31 12 * * *", d)).toBe(false);
    expect(cronMatches("30 10-14 * * *", d)).toBe(true);
    expect(cronMatches("30 12 3 9 *", d)).toBe(true);
    expect(cronMatches("*/15 * * * *", d)).toBe(true); // 30 % 15 == 0
    expect(cronMatches("* * * * 4", d)).toBe(true); // 周四
    expect(cronMatches("* * * * 0", new Date(T("2026-09-06T00:00:00Z")))).toBe(true); // 周日
    expect(cronMatches("* * * * 7", new Date(T("2026-09-06T00:00:00Z")))).toBe(true); // 7 也是周日
    expect(() => cronMatches("bad", d)).toThrow();
    expect(() => cronMatches("* * * *", d)).toThrow();
  });
});

describe("nextDue", () => {
  it("daily：当地时区次日同时刻；weekly：下一个周四；once：原样或已过→null 语义由调度层处理", () => {
    const now = T("2026-09-03T20:01:00Z"); // 当地 09-04 04:01 周五
    const daily = nextDue({ kind: "daily", time: "23:00" }, now, TZ)!;
    expect(new Date(daily + TZ * 60000).toISOString()).toBe("2026-09-04T23:00:00.000Z"); // 当地 9-4 23:00（未到今天23点）
    const weekly = nextDue({ kind: "weekly", days: [4], time: "08:00" }, now, TZ)!; // 周四 08:00 → 下周四
    expect(new Date(weekly + TZ * 60000).toISOString()).toBe("2026-09-10T08:00:00.000Z");
    expect(nextDue({ kind: "once", at: T("2026-09-03T00:00:00Z") }, now, TZ)).toBe(T("2026-09-03T00:00:00Z"));
  });

  it("monthly/yearly/cron 可解", () => {
    const now = T("2026-09-03T12:00:00Z");
    expect(nextDue({ kind: "monthly", day: 1, time: "09:00" }, now, TZ)).toBeTruthy();
    expect(nextDue({ kind: "yearly", month: 1, day: 1, time: "00:00" }, now, TZ)).toBeTruthy();
    expect(nextDue({ kind: "cron", expr: "0 9 * * *" }, now, TZ)).toBeTruthy();
  });

  it("interval：每 N 天/周从锚点步进；endTs 截止（含当天）", () => {
    const startTs = T("2026-09-01T01:00:00Z"); // 锚点：当地 9-1（周二）09:00
    const from = T("2026-09-03T12:00:00Z"); // 当地 9-3 20:00
    // 每 2 天 → 序列 9-1/9-3/9-5…，9-3 20:00 视角下一次 = 当地 9-5 09:00
    const d2 = nextDue({ kind: "interval", every: 2, unit: "day", time: "09:00", startTs }, from, TZ)!;
    expect(d2).toBe(T("2026-09-05T01:00:00Z"));
    // 每 1 周 → 下个周二 9-8 09:00
    const w1 = nextDue({ kind: "interval", every: 1, unit: "week", time: "09:00", startTs }, from, TZ)!;
    expect(w1).toBe(T("2026-09-08T01:00:00Z"));
    // endTs = 当地 9-5 当天末尾：9-3 视角下一次（9-5）当天仍可；9-5 20:00 视角下一次（9-7）越界 → null
    const endTs = T("2026-09-05T15:59:59.999Z");
    expect(nextDue({ kind: "interval", every: 2, unit: "day", time: "09:00", startTs, endTs }, from, TZ)).toBe(T("2026-09-05T01:00:00Z"));
    expect(nextDue({ kind: "interval", every: 2, unit: "day", time: "09:00", startTs, endTs }, T("2026-09-05T12:00:00Z"), TZ)).toBeNull();
  });

  it("interval month：月末截断（1-31 → 2-28 → 3-31），year 步进 12 个月", () => {
    const startTs = T("2026-01-31T02:00:00Z"); // 当地 1-31 10:00
    const m1 = nextDue({ kind: "interval", every: 1, unit: "month", time: "10:00", startTs }, T("2026-02-20T00:00:00Z"), TZ)!;
    expect(m1).toBe(T("2026-02-28T02:00:00Z")); // 2 月无 31 号 → 28
    const m2 = nextDue({ kind: "interval", every: 1, unit: "month", time: "10:00", startTs }, T("2026-03-01T00:00:00Z"), TZ)!;
    expect(m2).toBe(T("2026-03-31T02:00:00Z")); // 3 月回 31
    const y1 = nextDue({ kind: "interval", every: 1, unit: "year", time: "10:00", startTs }, T("2026-02-20T00:00:00Z"), TZ)!;
    expect(y1).toBe(T("2027-01-31T02:00:00Z"));
  });

  it("interval minute/hour：从 startTs 直步进（与时刻无关）", () => {
    const startTs = T("2026-09-01T01:00:00Z"); // 锚点：当地 9-1 09:00
    const from = T("2026-09-03T12:00:00Z"); // 距锚点 59h
    // 每 90 分钟 → 第 40 步 = 锚点 + 60h = 当地 9-3 21:00
    expect(nextDue({ kind: "interval", every: 90, unit: "minute", startTs }, from, TZ)).toBe(T("2026-09-03T13:00:00Z"));
    // 每 2 小时 → 第 30 步 = 同一刻
    expect(nextDue({ kind: "interval", every: 2, unit: "hour", startTs }, from, TZ)).toBe(T("2026-09-03T13:00:00Z"));
    // endTs 已过 → null
    expect(nextDue({ kind: "interval", every: 90, unit: "minute", startTs, endTs: from - 1 }, from, TZ)).toBeNull();
  });

  it("interval 校验：every ≥1 整数、unit 白名单、endTs 不早于 startTs", async () => {
    const store = new TaskStore({ db: testDb(), now: () => 1, randomUUID: () => "tid-iv" });
    const ok = { kind: "interval", every: 2, unit: "day", time: "09:00", startTs: T("2026-09-01T01:00:00Z") } as const;
    await store.create("u1", { title: "x", instruction: "y", trigger: ok });
    await expect(store.create("u1", { title: "x", instruction: "y", trigger: { ...ok, every: 0 } })).rejects.toThrow();
    await expect(
      store.create("u1", { title: "x", instruction: "y", trigger: { ...ok, unit: "century" } as unknown as TaskTrigger }),
    ).rejects.toThrow();
    await expect(store.create("u1", { title: "x", instruction: "y", trigger: { ...ok, time: "9:00" } })).rejects.toThrow();
    await expect(
      store.create("u1", { title: "x", instruction: "y", trigger: { ...ok, endTs: T("2026-08-31T00:00:00Z") } }),
    ).rejects.toThrow();
  });
});

describe("TaskStore", () => {
  it("create 校验 trigger 字段（time 格式/days 范围/cron 合法）；CRUD + runs 往返；删除连带清 runs", async () => {
    const store = new TaskStore({ db: testDb(), now: () => 1000, randomUUID: () => "tid-1" });
    const task = await store.create("u1", {
      title: "23点睡觉提醒",
      instruction: "提醒用户准备睡觉，语气温和。",
      trigger: { kind: "daily", time: "23:00" },
      agentId: undefined,
    });
    expect(task.id).toBe("tid-1");
    expect(task.enabled).toBe(true);
    await expect(store.create("u1", { title: "x", instruction: "y", trigger: { kind: "daily", time: "25:00" } })).rejects.toThrow();
    await expect(store.create("u1", { title: "x", instruction: "y", trigger: { kind: "weekly", days: [9], time: "08:00" } })).rejects.toThrow();
    await expect(store.create("u1", { title: "x", instruction: "y", trigger: { kind: "cron", expr: "oops" } })).rejects.toThrow();

    const updated = await store.update("u1", task.id, { enabled: false });
    expect(updated.enabled).toBe(false);
    await store.recordRun("u1", task.id, { ts: 1, status: "ran" });
    expect((await store.runs("u1", task.id))[0]!.status).toBe("ran");
    await store.remove("u1", task.id);
    expect(await store.list("u1")).toHaveLength(0);
    expect(await store.runs("u1", task.id)).toHaveLength(0);
  });

  it("lastRuns（2026-09-30 失败反馈）：每任务只取最新一条，未跑过的不进 Map", async () => {
    let seq = 0;
    const store = new TaskStore({ db: testDb(), now: () => 1, randomUUID: () => `tid-lr${++seq}` });
    const a = await store.create("u1", { title: "a", instruction: "x", trigger: { kind: "daily", time: "08:00" } });
    const b = await store.create("u1", { title: "b", instruction: "y", trigger: { kind: "daily", time: "09:00" } });
    expect(await store.lastRuns("u1")).toEqual(new Map()); // 都没跑过
    await store.recordRun("u1", a.id, { ts: 1, status: "ran" });
    await store.recordRun("u1", a.id, { ts: 2, status: "failed", detail: "boom" }); // a 的最新一条
    await store.recordRun("u1", b.id, { ts: 3, status: "ran" });
    const last = await store.lastRuns("u1");
    expect(last.get(a.id)).toEqual({ ts: 2, status: "failed", detail: "boom" });
    expect(last.get(b.id)).toEqual({ ts: 3, status: "ran" });
    expect(last.size).toBe(2);
    expect(await store.lastRuns("u2")).toEqual(new Map()); // 用户隔离
  });

  it("内置三件套（2026-09-29）：种三件时刻/tz/渠道正确、幂等、删除不复活（种子一次性）、未知 uid 不种", async () => {
    const db = testDb();
    db.prepare("INSERT INTO users (uid, username, salt, pwd_hash, created_ts) VALUES ('u1', 'alice', 's', 'h', 1)").run();
    let seq = 0;
    const store = new TaskStore({ db, now: () => 1, randomUUID: () => `tid-b${++seq}` });

    expect(await store.ensureBuiltins("u1")).toBe(3);
    const list = await store.list("u1");
    expect(list.map((t) => t.builtin).sort()).toEqual(["daily-brief", "daily-report", "weekly-review"]);
    expect(list.find((t) => t.builtin === "daily-brief")!.trigger).toEqual({ kind: "daily", time: "08:30" });
    expect(list.find((t) => t.builtin === "daily-report")!.trigger).toEqual({ kind: "daily", time: "20:00" });
    expect(list.find((t) => t.builtin === "weekly-review")!.trigger).toEqual({ kind: "weekly", days: [7], time: "21:00" });
    expect(list.every((t) => t.tzOffsetMinutes === 480 && (t.notifyChannel ?? "inapp") === "inapp")).toBe(true);
    expect(list.every((t) => t.enabled)).toBe(true);

    // 幂等：已种用户重复调用不再建
    expect(await store.ensureBuiltins("u1")).toBe(0);
    expect(await store.list("u1")).toHaveLength(3);

    // 删除后不复活：种子一次性（标记已置），想找回走提醒页模板重建
    await store.remove("u1", list[0]!.id);
    expect(await store.ensureBuiltins("u1")).toBe(0);
    expect(await store.list("u1")).toHaveLength(2);

    // 未知 uid 安全返回（不抛、不种）
    expect(await store.ensureBuiltins("nope")).toBe(0);

    // 部分种子自愈（评审 2026-09-29）：中途失败留下的行不撞主键，重入补齐并置标记
    db.prepare("DELETE FROM users WHERE uid = 'u1'").run();
    db.prepare("INSERT INTO users (uid, username, salt, pwd_hash, created_ts) VALUES ('u1', 'alice', 's', 'h', 1)").run();
    db.prepare(
      "INSERT INTO tasks (id, uid, title, instruction, trigger_json, enabled, tz_offset_minutes, created_ts, last_run_ts, notify_channel, builtin) VALUES ('builtin-daily-brief-u1', 'u1', 'x', 'y', ?, 1, 480, 1, NULL, NULL, 'daily-brief')",
    ).run(JSON.stringify({ kind: "daily", time: "08:30" }));
    expect(await store.ensureBuiltins("u1")).toBe(1); // 三行都在：不补建，仅 daily-brief 的占位指令被同步（返回=实际变更数，2026-09-30 语义）
    const completed = await store.list("u1");
    expect(completed).toHaveLength(3);
    expect(completed.map((t) => t.builtin).sort()).toEqual(["daily-brief", "daily-report", "weekly-review"]);
  });

  it("指令单源同步（评审 2026-09-30 种子楔子）：已种子用户的旧口径指令被 DEFS 就地更新；新指令零 goal 残留", async () => {
    const db = testDb();
    db.prepare("INSERT INTO users (uid, username, salt, pwd_hash, created_ts) VALUES ('u1', 'alice', 's', 'h', 1)").run();
    const store = new TaskStore({ db, now: () => 1, randomUUID: () => "tid-sync" });
    await store.ensureBuiltins("u1");
    // 模拟旧版本种下的口径（目标层级时代的 what=goals/goalCard 话术）
    db.prepare("UPDATE tasks SET instruction = '旧口径：查 what=goals 与 goalCard' WHERE uid = 'u1'").run();
    expect(await store.ensureBuiltins("u1")).toBe(3); // 三行指令都被同步
    const synced = await store.list("u1");
    expect(synced.every((t) => t.instruction !== "旧口径：查 what=goals 与 goalCard")).toBe(true);
    expect(synced.every((t) => !/what=goals|goalCard/.test(t.instruction))).toBe(true); // 新口径回归锚
    expect(await store.ensureBuiltins("u1")).toBe(0); // 幂等
    // 删除不复活不受同步影响：删一件再跑，缺失行跳过、其余不变
    await store.remove("u1", synced[0]!.id);
    expect(await store.ensureBuiltins("u1")).toBe(0);
    expect(await store.list("u1")).toHaveLength(2);
  });

  it("create 的 builtin 值受白名单校验", async () => {
    const store = new TaskStore({ db: testDb(), now: () => 1, randomUUID: () => "tid-bv" });
    await expect(
      store.create("u1", { title: "x", instruction: "y", trigger: { kind: "daily", time: "09:00" }, builtin: "daily-nope" as never }),
    ).rejects.toThrow();
  });

  it("任务编辑与 customized 标记（2026-09-30 任务编辑入口，AC5/AC6）：改文案不被启动同步覆盖，恢复默认一键还原", async () => {
    const db = testDb();
    db.prepare("INSERT INTO users (uid, username, salt, pwd_hash, created_ts) VALUES ('u1', 'alice', 's', 'h', 1)").run();
    const store = new TaskStore({ db, now: () => 1, randomUUID: () => "tid-edit" });
    await store.ensureBuiltins("u1");
    const brief = (await store.list("u1")).find((t) => t.builtin === "daily-brief")!;

    // 改指令（≠ DEFS 副本）→ customized 置位；ensureBuiltins 跳过该行（不再覆盖用户文案）
    const edited = await store.update("u1", brief.id, { instruction: "我的自定义简报口径" });
    expect(edited.customized).toBe(true);
    expect(await store.ensureBuiltins("u1")).toBe(0);
    expect((await store.get("u1", brief.id))!.instruction).toBe("我的自定义简报口径");
    expect((await store.get("u1", brief.id))!.customized).toBe(true);

    // 未自定义的内置行照常同步：把 daily-report 改成旧口径 → 只有它被同步（brief 跳过）
    db.prepare("UPDATE tasks SET instruction = '旧口径' WHERE uid = 'u1' AND builtin = 'daily-report'").run();
    expect(await store.ensureBuiltins("u1")).toBe(1);
    expect((await store.get("u1", brief.id))!.instruction).toBe("我的自定义简报口径"); // 用户的版本优先

    // resetInstruction：还原 DEFS 副本并清除标记（恢复同步）
    const restored = await store.update("u1", brief.id, { resetInstruction: true });
    expect(restored.customized).toBeUndefined();
    expect(restored.instruction).not.toBe("我的自定义简报口径");
    expect(await store.ensureBuiltins("u1")).toBe(0); // 已是副本原文，幂等

    // 把文案改回 DEFS 副本原文 = 自动恢复同步（customized 清除）
    await store.update("u1", brief.id, { instruction: "再自定义一下" });
    expect((await store.get("u1", brief.id))!.customized).toBe(true);
    await store.update("u1", brief.id, { instruction: restored.instruction });
    expect((await store.get("u1", brief.id))!.customized).toBeUndefined();

    // 非内置任务 resetInstruction 明确报错；非内置改指令不置 customized
    const custom = await store.create("u1", { title: "x", instruction: "y", trigger: { kind: "daily", time: "09:00" } });
    await expect(store.update("u1", custom.id, { resetInstruction: true })).rejects.toThrow("只适用于内置任务");
    expect((await store.update("u1", custom.id, { instruction: "z" })).customized).toBeUndefined();

    // patch 白名单：HTTP 透传的多余键（id/builtin/customized）不注入任务
    const hacked = (await store.update("u1", custom.id, {
      title: "新标题",
      ...({ id: "hack", builtin: "daily-brief", customized: true } as Record<string, unknown>),
    } as never)) as typeof custom & { customized?: boolean };
    expect(hacked.title).toBe("新标题");
    expect(hacked.id).toBe(custom.id);
    expect(hacked.builtin).toBeUndefined();
    expect(hacked.customized).toBeUndefined();

    // 空 title/空 instruction 拒绝（编辑入口收口）
    await expect(store.update("u1", custom.id, { title: "  " })).rejects.toThrow("title");
    await expect(store.update("u1", custom.id, { instruction: "" })).rejects.toThrow("instruction");
  });

  it("updateLastRun 推进锚点并持久（同库新实例可见）", async () => {
    const db = testDb();
    const store = new TaskStore({ db, now: () => 1, randomUUID: () => "tid-2" });
    const task = await store.create("u1", { title: "x", instruction: "x", trigger: { kind: "daily", time: "09:00" } });
    await store.updateLastRun("u1", task.id, 777);
    const reopened = new TaskStore({ db, now: () => 1, randomUUID: () => "tid-3" });
    expect((await reopened.get("u1", task.id))?.lastRunTs).toBe(777);
  });
});

describe("Scheduler", () => {
  function makeWorld(db: ReturnType<typeof testDb>, uid: string, nowTs: number) {
    const store = new TaskStore({ db, now: () => nowTs, randomUUID: () => `tid-${Math.random().toString(36).slice(2, 8)}` });
    const ran: { uid: string; id: string; run: TaskRunTrigger }[] = [];
    const scheduler = new Scheduler({
      uids: () => [uid],
      tasks: store,
      runTask: async (uidRun, task, run) => {
        ran.push({ uid: uidRun, id: task.id, run });
      },
      now: () => nowTs,
    });
    return { store, scheduler, ran };
  }

  it("到点即跑；再 tick 不重复", async () => {
    const db = testDb();
    const create = makeWorld(db, "u-due", T("2026-09-03T00:00:00Z")); // 当地 9-3 08:00 建任务
    await create.store.create("u-due", { title: "睡", instruction: "去睡", trigger: { kind: "daily", time: "23:00" }, tzOffsetMinutes: TZ });
    const run = makeWorld(db, "u-due", T("2026-09-03T15:01:00Z")); // 当地 23:01，到期 1 分钟
    expect(await run.scheduler.tick()).toBe(1);
    expect(run.ran).toHaveLength(1);
    // 到点触发带上计划时刻（注入上下文的"计划时刻"就取它）
    expect(run.ran[0]!.run).toEqual({ kind: "scheduled", due: T("2026-09-03T15:00:00Z") });
    expect(await run.scheduler.tick()).toBe(0);
  });

  it("错过 <24h 补跑一次（ran）；≥24h 记 skipped 不跑", async () => {
    const db = testDb();
    const create = makeWorld(db, "u-miss", T("2026-09-03T00:00:00Z")); // due = 当地 9-3 09:00
    const task = await create.store.create("u-miss", { title: "x", instruction: "x", trigger: { kind: "daily", time: "09:00" }, tzOffsetMinutes: TZ });

    const soon = makeWorld(db, "u-miss", T("2026-09-03T02:00:00Z")); // 当地 10:00，错过 1h
    expect(await soon.scheduler.tick()).toBe(1);
    expect((await soon.store.runs("u-miss", task.id)).at(-1)).toMatchObject({ status: "ran" });

    // 另一任务：错过 26h → skipped
    const create2 = makeWorld(db, "u-stale", T("2026-09-03T00:00:00Z"));
    const stale = await create2.store.create("u-stale", { title: "y", instruction: "y", trigger: { kind: "daily", time: "09:00" }, tzOffsetMinutes: TZ });
    const late = makeWorld(db, "u-stale", T("2026-09-04T03:00:00Z")); // 当地 9-4 11:00，due 9-3 09:00 → 26h
    expect(await late.scheduler.tick()).toBe(0);
    expect((await late.store.runs("u-stale", stale.id)).at(-1)).toMatchObject({ status: "skipped" });
    // skipped 后锚点推进，再 tick 不重复记
    expect(await late.scheduler.tick()).toBe(0);
  });

  it("禁用不跑；once 到期跑一次后不再跑", async () => {
    const db = testDb();
    const create = makeWorld(db, "u-off", T("2026-09-03T00:00:00Z"));
    const off = await create.store.create("u-off", { title: "关", instruction: "x", trigger: { kind: "daily", time: "09:00" }, tzOffsetMinutes: TZ });
    await create.store.update("u-off", off.id, { enabled: false });
    const world = makeWorld(db, "u-off", T("2026-09-03T02:00:00Z"));
    await world.scheduler.tick();
    expect(world.ran).toHaveLength(0);

    const createOnce = makeWorld(db, "u-once", T("2026-09-03T00:00:00Z"));
    await createOnce.store.create("u-once", { title: "单次", instruction: "x", trigger: { kind: "once", at: T("2026-09-03T01:30:00Z") } });
    const first = makeWorld(db, "u-once", T("2026-09-03T02:00:00Z"));
    expect(await first.scheduler.tick()).toBe(1);
    const second = makeWorld(db, "u-once", T("2026-09-03T12:00:00Z"));
    expect(await second.scheduler.tick()).toBe(0);
    expect(second.ran).toHaveLength(0);
  });
});

describe("触发描述与到点注入（提醒会话上下文）", () => {
  const base: TaskDef = {
    id: "t1",
    uid: "u1",
    title: "工作提醒",
    instruction: "提醒我工作辛苦了，记得照顾好自己",
    trigger: { kind: "daily", time: "17:00" },
    enabled: true,
    tzOffsetMinutes: TZ,
    createdTs: 0,
  };

  it("describeTrigger：各触发器的中文描述（周几用汉字，interval 单复数一致）", () => {
    expect(describeTrigger({ kind: "daily", time: "17:00" })).toBe("每天 17:00");
    expect(describeTrigger({ kind: "weekly", days: [1, 3], time: "08:00" })).toBe("每周一、周三 08:00");
    expect(describeTrigger({ kind: "monthly", day: 5, time: "09:30" })).toBe("每月 5 日 09:30");
    expect(describeTrigger({ kind: "yearly", month: 9, day: 3, time: "09:00" })).toBe("每年 9 月 3 日 09:00");
    expect(describeTrigger({ kind: "interval", every: 2, unit: "hour", startTs: 0 })).toBe("每 2 小时");
    expect(describeTrigger({ kind: "interval", every: 1, unit: "day", time: "09:00", startTs: 0 })).toBe("每天 09:00");
    expect(describeTrigger({ kind: "cron", expr: "0 9 * * *" })).toBe("cron 表达式 0 9 * * *");
    // once 按任务时区显示（UTC+8：UTC 00:00 = 当地 08:00）；秒非零补 :ss，整分保持 HH:mm
    expect(describeTrigger({ kind: "once", at: T("2026-09-03T00:00:00Z") }, TZ)).toBe("单次 2026-09-03 08:00");
    expect(describeTrigger({ kind: "once", at: T("2026-09-03T00:00:30Z") }, TZ)).toBe("单次 2026-09-03 08:00:30");
  });

  it("taskTriggerMessage：自动触发写全任务内容、重复规则、计划时刻与触发时刻", () => {
    const due = T("2026-09-23T09:00:00Z"); // 当地 17:00
    const text = taskTriggerMessage(base, { kind: "scheduled", due }, due);
    expect(text).toContain("【定时任务触发】工作提醒");
    expect(text).toContain("任务内容：提醒我工作辛苦了，记得照顾好自己");
    expect(text).toContain("重复规则：每天 17:00");
    expect(text).toContain("计划时刻：2026-09-23 17:00");
    expect(text).toContain("触发时刻：2026-09-23 17:00（准点）");
    expect(text).toContain("由系统按计划自动发起");
    expect(text).toContain("不要就这些反问用户");
  });

  it("taskTriggerMessage：补跑标注延迟；手动触发说明来路且不写计划时刻", () => {
    const due = T("2026-09-23T09:00:00Z");
    const late = taskTriggerMessage(base, { kind: "scheduled", due }, due + 80 * 60000);
    expect(late).toContain("触发时刻：2026-09-23 18:20");
    expect(late).toContain("（补跑，比计划晚 1 小时 20 分钟）");
    const manual = taskTriggerMessage(base, { kind: "manual" }, due);
    expect(manual).toContain("触发方式：用户在提醒页手动点了「立即跑」");
    expect(manual).toContain("触发时刻：2026-09-23 17:00");
    expect(manual).not.toContain("计划时刻");
    expect(manual).not.toContain("准点");
  });
});

describe("任务工具四件套（双入口之二；2026-09-04 补 CRUD）", () => {
  const NOW = Date.UTC(2026, 8, 3, 12, 0, 0); // 当地 20:00
  const ctx = { signal: new AbortController().signal, env: nodeEnv };

  function makeTools(uid: string) {
    const store = new TaskStore({ db: testDb(), now: () => 1, randomUUID: () => "tid-tool" });
    const tools = createTaskTools({ store, uid, now: () => NOW });
    return { store, tools, by: (name: string) => tools.find((t) => t.name === name)! };
  }

  it("create 落任务；坏 trigger 抛错（isError 化）；写工具 exclusive、查询 parallel", async () => {
    const { store, by } = makeTools("u-create");
    const value = (await by("create_task").execute({ title: "喝水", instruction: "提醒喝水", trigger: { kind: "daily", time: "10:00" } }, ctx)) as { taskId: string };
    expect(value.taskId).toBe("tid-tool");
    expect(await store.list("u-create")).toHaveLength(1);
    await expect(by("create_task").execute({ title: "x", instruction: "y", trigger: { kind: "daily", time: "99:00" } }, ctx)).rejects.toThrow();
    expect(by("create_task").isConcurrencySafe?.({})).toBeFalsy();
    expect(by("query_tasks").isConcurrencySafe?.({})).toBe(true);
  });

  it("create_task 按用户钟面落 tz（评审 2026-09-29 #17）：tzOffsetMinutes 注入不再落 UTC 缺省", async () => {
    const store = new TaskStore({ db: testDb(), now: () => 1, randomUUID: () => "tid-tz" });
    const tools = createTaskTools({ store, uid: "u-tz", now: () => NOW, tzOffsetMinutes: TZ });
    const by = (name: string) => tools.find((t) => t.name === name)!;
    await by("create_task").execute({ title: "明早八点叫我", instruction: "x", trigger: { kind: "daily", time: "08:00" } }, ctx);
    const task = (await store.list("u-tz"))[0]!;
    expect(task.tzOffsetMinutes).toBe(TZ); // 08:00 按用户当地解释，不再是 UTC 的 16:00
  });

  it("query_tasks：列出 id/触发/启用态，nextDueAt 按任务时区算；enabled 过滤", async () => {
    const { store, by } = makeTools("u-query");
    await store.create("u-query", { title: "睡觉", instruction: "x", trigger: { kind: "daily", time: "23:00" }, tzOffsetMinutes: TZ });
    const result = (await by("query_tasks").execute({}, ctx)) as { tasks: { id: string; title: string; enabled: boolean; nextDueAt: number }[] };
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]!.title).toBe("睡觉");
    expect(result.tasks[0]!.enabled).toBe(true);
    // NOW = 当地 9-3 20:00 → daily 23:00 的下次 = 当地 9-3 23:00
    expect(new Date(result.tasks[0]!.nextDueAt + TZ * 60000).toISOString()).toBe("2026-09-03T23:00:00.000Z");
    const off = (await by("query_tasks").execute({ enabled: false }, ctx)) as { tasks: unknown[] };
    expect(off.tasks).toHaveLength(0);
  });

  it("query_tasks 带内置标记（评审 O4）：builtin 字段与「（内置·渠道）」回执标注——模型可定位'把内置的简报挪到九点'、看得到通知渠道（2026-10-17 渠道可见性修复）", async () => {
    let seq = 0;
    const store = new TaskStore({ db: testDb(), now: () => 1, randomUUID: () => `tid-bq-${++seq}` });
    const tools = createTaskTools({ store, uid: "u-bq", now: () => NOW });
    const by = (name: string) => tools.find((t) => t.name === name)!;
    await store.create("u-bq", { title: "每日简报", instruction: "x", trigger: { kind: "daily", time: "08:30" }, builtin: "daily-brief", tzOffsetMinutes: 480, notifyChannel: "wechat" });
    await store.create("u-bq", { title: "喝水", instruction: "x", trigger: { kind: "daily", time: "10:00" } });
    const result = (await by("query_tasks").execute({}, ctx)) as { tasks: { title: string; builtin?: string; notifyChannel?: string }[] };
    expect(result.tasks.find((t) => t.title === "每日简报")!.builtin).toBe("daily-brief");
    expect(result.tasks.find((t) => t.title === "喝水")!.builtin).toBeUndefined();
    const blocks = by("query_tasks").output.render!({}, result) as { text: string }[];
    expect(blocks[0]!.text).toContain("每日简报（内置·wechat）");
    expect(blocks[0]!.text).toContain("喝水（inapp）");
    const uiSummary = by("query_tasks").output.renderForUi?.({}, result) ?? "";
    expect(uiSummary).toContain("每日简报（内置·微信推送）");
    expect(uiSummary).toContain("喝水（站内通知）");
    expect(uiSummary).not.toContain("喝水（内置");
  });

  it("update_task：停用/改触发；坏 trigger 拒绝；空 patch 拒绝", async () => {
    const { store, by } = makeTools("u-update");
    const task = await store.create("u-update", { title: "晨跑", instruction: "x", trigger: { kind: "daily", time: "07:00" } });
    const updated = (await by("update_task").execute({ taskId: task.id, enabled: false }, ctx)) as { enabled: boolean };
    expect(updated.enabled).toBe(false);
    expect((await store.list("u-update"))[0]!.trigger).toEqual({ kind: "daily", time: "07:00" });
    await expect(by("update_task").execute({ taskId: task.id, trigger: { kind: "cron", expr: "oops" } }, ctx)).rejects.toThrow();
    await expect(by("update_task").execute({ taskId: task.id }, ctx)).rejects.toThrow();
    await expect(by("update_task").execute({ taskId: "nope", enabled: true }, ctx)).rejects.toThrow();
  });

  it("delete_task：删除后列表为空；不存在抛错", async () => {
    const { store, by } = makeTools("u-delete");
    const task = await store.create("u-delete", { title: "23:30 那个", instruction: "x", trigger: { kind: "daily", time: "23:30" } });
    const value = (await by("delete_task").execute({ taskId: task.id }, ctx)) as { deleted: string };
    expect(value.deleted).toBe("23:30 那个");
    expect(await store.list("u-delete")).toHaveLength(0);
    await expect(by("delete_task").execute({ taskId: task.id }, ctx)).rejects.toThrow();
  });
});

describe("TaskStore（任务级通知渠道，2026-09-27）", () => {
  it("notifyChannel：wechat 入库往返；缺省 NULL；非法值 create/update 都拒绝", async () => {
    const db = testDb();
    let seq = 0;
    const store = new TaskStore({ db, now: () => 1, randomUUID: () => `tid-nc-${++seq}` });
    const task = await store.create("u1", {
      title: "喝水提醒",
      instruction: "提醒喝水",
      trigger: { kind: "daily", time: "10:00" },
      notifyChannel: "wechat",
    });
    expect(task.notifyChannel).toBe("wechat");
    expect((await store.list("u1"))[0]!.notifyChannel).toBe("wechat");

    const plain = await store.create("u1", { title: "默认站内", instruction: "x", trigger: { kind: "daily", time: "11:00" } });
    expect(plain.notifyChannel).toBeUndefined();
    const raw = db.prepare("SELECT notify_channel FROM tasks WHERE id = ?").get(plain.id) as unknown as { notify_channel: string | null };
    expect(raw.notify_channel).toBeNull();

    await expect(
      store.create("u1", { title: "x", instruction: "y", trigger: { kind: "daily", time: "12:00" }, notifyChannel: "sms" as never }),
    ).rejects.toThrow("notifyChannel");
    await expect(store.update("u1", task.id, { notifyChannel: "email" as never })).rejects.toThrow("notifyChannel");

    const updated = await store.update("u1", task.id, { notifyChannel: "inapp" });
    expect(updated.notifyChannel).toBe("inapp");
    const cleared = await store.update("u1", task.id, {}); // 空 patch 原样保留
    expect(cleared.notifyChannel).toBe("inapp");
  });
});

describe("微信绑定真相回报（企业微信插件通道，2026-12-25 Phase 1）", () => {
  const NOW = Date.UTC(2026, 9, 6, 0, 0, 0);
  const ctx = { signal: new AbortController().signal, env: nodeEnv };

  it("create_task 设 wechat 渠道：结果回报 wechatBind（active / unbound / disabled）；未注入状态源不带字段；inapp 渠道不查", async () => {
    const mk = (wechatStatus?: () => { bound: boolean; state: "active" | "disabled" }) => {
      let seq = 0;
      const store = new TaskStore({ db: testDb(), now: () => 1, randomUUID: () => `tid-wb-${++seq}` });
      const tools = createTaskTools({ store, uid: "u-wb", now: () => NOW, ...(wechatStatus ? { wechatStatus } : {}) });
      return { store, by: (name: string) => tools.find((t) => t.name === name)! };
    };
    const args = { title: "喝水", instruction: "x", trigger: { kind: "daily", time: "10:00" }, notifyChannel: "wechat" };
    // 已绑定且启用 → active
    const ok = mk(() => ({ bound: true, state: "active" as const }));
    const r1 = (await ok.by("create_task").execute(args, ctx)) as { taskId: string; wechatBind?: { state: string; note: string } };
    expect(r1.wechatBind).toMatchObject({ state: "active" });
    expect(r1.wechatBind!.note).toContain("已配置");
    // 未绑定 → unbound + 引导配置 IM 通道
    const no = mk(() => ({ bound: false, state: "disabled" as const }));
    const r2 = (await no.by("create_task").execute(args, ctx)) as { wechatBind?: { state: string; note: string } };
    expect(r2.wechatBind).toMatchObject({ state: "unbound" });
    expect(r2.wechatBind!.note).toContain("IM 通道");
    // 已配置但停用 → disabled
    const ex = mk(() => ({ bound: true, state: "disabled" as const }));
    const r3 = (await ex.by("create_task").execute(args, ctx)) as { wechatBind?: { state: string } };
    expect(r3.wechatBind).toMatchObject({ state: "disabled" });
    // 未注入状态源（旧装配/纯 store 测试）→ 不带字段（向后兼容）
    const legacy = mk();
    const r4 = (await legacy.by("create_task").execute(args, ctx)) as { wechatBind?: unknown };
    expect(r4.wechatBind).toBeUndefined();
    // inapp 渠道不查状态
    const r5 = (await ok.by("create_task").execute({ ...args, notifyChannel: "inapp" }, ctx)) as { wechatBind?: unknown };
    expect(r5.wechatBind).toBeUndefined();
  });

  it("update_task 改 wechat 渠道：同样回报 wechatBind（改 inapp / 其他字段不查）", async () => {
    const store = new TaskStore({ db: testDb(), now: () => 1, randomUUID: () => "tid-wb2" });
    const tools = createTaskTools({ store, uid: "u-wb2", now: () => NOW, wechatStatus: () => ({ bound: false, state: "disabled" }) });
    const by = (name: string) => tools.find((t) => t.name === name)!;
    const task = await store.create("u-wb2", { title: "T", instruction: "x", trigger: { kind: "daily", time: "09:00" } });
    const r1 = (await by("update_task").execute({ taskId: task.id, notifyChannel: "wechat" }, ctx)) as { wechatBind?: { state: string } };
    expect(r1.wechatBind).toMatchObject({ state: "unbound" });
    const r2 = (await by("update_task").execute({ taskId: task.id, notifyChannel: "inapp" }, ctx)) as { wechatBind?: unknown };
    expect(r2.wechatBind).toBeUndefined();
    const r3 = (await by("update_task").execute({ taskId: task.id, enabled: false }, ctx)) as { wechatBind?: unknown };
    expect(r3.wechatBind).toBeUndefined();
  });

  it("内置文案（2026-12-25 去 12h 保活引导）：简报/汇报不含「12 小时」，提及预注入快照", () => {
    const tpls = builtinTaskTemplates();
    const brief = tpls.find((t) => t.builtin === "daily-brief")!;
    const report = tpls.find((t) => t.builtin === "daily-report")!;
    const weekly = tpls.find((t) => t.builtin === "weekly-review")!;
    expect(brief.instruction).not.toContain("12 小时");
    expect(brief.instruction).toContain("快照");
    expect(report.instruction).not.toContain("12 小时");
    expect(report.instruction).toContain("快照");
    expect(weekly.instruction).not.toContain("12 小时");
  });

  it("Scheduler.canRunUid：未配置模型的用户直接跳过，不产出失败 run", async () => {
    const db = testDb();
    const store = new TaskStore({ db, now: () => T("2026-09-03T00:00:00Z"), randomUUID: () => "tid-skip" });
    await store.create("u-no-model", { title: "T", instruction: "x", trigger: { kind: "daily", time: "23:00" }, tzOffsetMinutes: TZ });
    const executed: string[] = [];
    const scheduler = new Scheduler({
      uids: () => ["u-no-model"],
      tasks: store,
      now: () => T("2026-09-03T15:01:00Z"),
      canRunUid: (uid) => uid !== "u-no-model",
      runTask: async (uid) => {
        executed.push(uid);
      },
    });
    await scheduler.tick();
    expect(executed).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM task_runs WHERE uid = ?").get("u-no-model")).toEqual({ n: 0 });
  });
});

// ── 分组并发（2026-11-10）：组（feed 会话）内串行保推送归属，组间并行不被慢任务阻塞 ──

describe("Scheduler 分组并发（2026-11-10）", () => {
  /** 建两用户各一个到点任务（daily 23:00 当地 → 15:01Z 到点） */
  const makeDue = async () => {
    const db = testDb();
    const createStore = new TaskStore({ db, now: () => T("2026-09-03T00:00:00Z"), randomUUID: () => `tid-${Math.random().toString(36).slice(2, 8)}` });
    const a = await createStore.create("u-a", { title: "A", instruction: "a", trigger: { kind: "daily", time: "23:00" }, tzOffsetMinutes: TZ });
    const b = await createStore.create("u-b", { title: "B", instruction: "b", trigger: { kind: "daily", time: "23:00" }, tzOffsetMinutes: TZ });
    return { db, store: createStore, a, b };
  };

  it("组间并行：一个组挂起不阻塞其他组执行", async () => {
    const { store, a } = await makeDue();
    const gateA = deferred<void>();
    const started = { a: false, b: false };
    const scheduler = new Scheduler({
      uids: () => ["u-a", "u-b"],
      tasks: store,
      runTask: async (uidRun) => {
        if (uidRun === "u-a") {
          started.a = true;
          await gateA.promise; // u-a 的简报挂起（模拟慢回合）
        } else {
          started.b = true; // u-b 照常推进
        }
      },
      now: () => T("2026-09-03T15:01:00Z"),
    });
    const ticking = scheduler.tick();
    while (!started.b) await sleep(1); // u-a 挂起期间 u-b 已在跑（并行证据）
    expect(started.a).toBe(true);
    expect((await store.runs("u-a", a.id)).length).toBe(0); // u-a 未完成 → 尚无 run 记录
    gateA.resolve();
    expect(await ticking).toBe(2);
    expect((await store.runs("u-a", a.id)).at(-1)).toMatchObject({ status: "ran" }); // 释放后补落 ran
  });

  it("组内串行 + 挂起期间重复 tick 不重发", async () => {
    const db = testDb();
    const store = new TaskStore({ db, now: () => T("2026-09-03T00:00:00Z"), randomUUID: () => `tid-${Math.random().toString(36).slice(2, 8)}` });
    const t1 = await store.create("u-1", { title: "T1", instruction: "1", trigger: { kind: "daily", time: "23:00" }, tzOffsetMinutes: TZ });
    const t2 = await store.create("u-1", { title: "T2", instruction: "2", trigger: { kind: "daily", time: "23:00" }, tzOffsetMinutes: TZ });
    const seen: string[] = [];
    const gate = deferred<void>();
    const scheduler = new Scheduler({
      uids: () => ["u-1"],
      tasks: store,
      runTask: async (_uid, task) => {
        if (seen.length === 0) {
          seen.push(task.id);
          await gate.promise; // 组内第一个任务挂起
        } else {
          seen.push(task.id);
        }
      },
      now: () => T("2026-09-03T15:01:00Z"),
    });
    const ticking = scheduler.tick();
    await sleep(5); // 扫描分发完成、同组第一个任务开始执行并挂起
    expect(seen).toHaveLength(1); // 组内串行：第一个未完成，第二个未开始（不依赖 list 返回顺序）
    expect(await scheduler.tick()).toBe(0); // 重入防护：挂起期间重复 tick 不重发
    gate.resolve();
    expect(await ticking).toBe(2);
    expect(seen).toHaveLength(2); // 释放后第二个才跑
    expect((await store.runs("u-1", t2.id)).at(-1)).toMatchObject({ status: "ran" });
    expect(t1.id === seen[0] || t2.id === seen[0]).toBe(true);
  });

  it("分发即推 lastRun：任务挂起期间锚点已推进（重启后新调度器不重发）", async () => {
    const { store, a } = await makeDue();
    const gateA = deferred<void>();
    const scheduler = new Scheduler({
      uids: () => ["u-a"],
      tasks: store,
      runTask: async () => {
        await gateA.promise;
      },
      now: () => T("2026-09-03T15:01:00Z"),
    });
    const ticking = scheduler.tick();
    await sleep(5); // 已分发（lastRun 已推）
    expect((await store.get("u-a", a.id))?.lastRunTs).toBe(T("2026-09-03T15:01:00Z"));
    // 真实"重启"：新调度器实例、锚点已推进 → 不再触发
    const after = new Scheduler({ uids: () => ["u-a"], tasks: store, runTask: async () => undefined, now: () => T("2026-09-03T15:02:00Z") });
    expect(await after.tick()).toBe(0);
    gateA.resolve();
    expect(await ticking).toBe(1);
  });
});
