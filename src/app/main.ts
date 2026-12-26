// 进程入口（ADR 0008）：OP_DATA（默认 ./data）+ OP_PORT（默认 8787）+ OP_DB（默认 {OP_DATA}/openprism.db）。
// 装配：openDb → 旧数据迁移（幂等）→ 主密钥 → 用户表 → 会话池（adapter 每次调用现读配置，改设置即时生效）→ HTTP。
// 内存模型：启动只载用户表；账本/会话/任务等按 uid 懒加载（活跃工作集），不再全量预载。

import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { nodeEnv } from "./env";
import { appPaths } from "./store";
import { migrateInlineImages, openDb, dropLegacyTables } from "./db";
import { migrateLegacyModelConfig } from "./migrate";
import { loadUsers, readUserTz, SessionStore } from "./auth";
import { loadOrCreateMasterKey, open, readModelConfig, readModelProviderConfig, type ModelConfig } from "./secretbox";
import { Ledger } from "./ledger";
import { ConversationStore, DEFAULT_TURN_DEADLINE_MS } from "./conversations";
import { SqliteSessionLog } from "./session-log";
import { AgentStore } from "./agents";
import { SkillStore } from "./skills";
import { DiskSkillFiles } from "./skillpkg";
import { NodeDockerClient } from "./skilldocker";
import { SkillInstaller } from "./skillinstall";
import { McpRegistry } from "./mcp";
import { MemoryStore } from "./memory";
import { MemoryExtractor, migrateLegacyMemory, nightlyDue } from "./memory-extract";
import { createMemoryVector } from "./memory-vector";
import { Scheduler, taskDeepLink, TaskStore, taskTriggerMessage, type TaskDef, type TaskRunTrigger } from "./tasks";
import { NotificationStore } from "./notify";
import { WecomBridge } from "./wecom";
import { WidgetStore } from "./widgets";
import { createAppServer } from "./server";
import { createOpenAICompatAdapter, type LlmAdapter } from "../harness/index";
import { gatewayExtraHeaders, timeoutSignal, MODEL_TEST_TIMEOUT_MS } from "./provider-gateways";

async function main(): Promise<void> {
  const dataRoot = resolve(process.env.OP_DATA ?? "./data");
  const port = Number(process.env.OP_PORT ?? 8787);
  const dbFile = process.env.OP_DB ? resolve(process.env.OP_DB) : appPaths(dataRoot).dbFile;
  // 注册上限（2026-10-01）：默认 50 防公开滥用；OP_MAX_USERS=0/负数 = 不限制（自部署放开用）
  const maxUsersRaw = Number(process.env.OP_MAX_USERS ?? 50);
  const maxUsers = Number.isFinite(maxUsersRaw) && maxUsersRaw > 0 ? Math.floor(maxUsersRaw) : undefined;
  const publicUrl = process.env.OP_PUBLIC_URL?.trim();
  await mkdir(dataRoot, { recursive: true });

  const db = openDb(dbFile);
  migrateLegacyModelConfig(db); // 旧单模型配置 → model_providers（幂等；表已删的库直接跳过）
  // 内联图片迁移（2026-10-17 媒体膨胀治理）：存量 user/message 里的 base64 抽到 blobs 表。
  // 必须先于任何 SqliteSessionLog.open / wechat.startAll（会话都是惰性打开的，这里就是全前提）
  migrateInlineImages(db);

  const masterKey = await loadOrCreateMasterKey(dataRoot, appPaths(dataRoot).secretKeyFile);
  const users = await loadUsers(db);
  if (maxUsers !== undefined && users.size >= maxUsers) {
    process.stdout.write(`[openprism] 现有用户 ${users.size} 已达注册上限 ${maxUsers}，新注册将被拒绝（OP_MAX_USERS 可调）\n`);
  }
  const usersByUid = new Map([...users.values()].map((u) => [u.uid, u]));
  const sessions = new SessionStore(db, () => Date.now());

  // 账本实例缓存：同 uid 恒同一 Ledger（串行写队列在实例内；按需懒加载）
  const ledgers = new Map<string, Promise<Ledger>>();
  const ledgerFor = (uid: string): Promise<Ledger> => {
    let ledger = ledgers.get(uid);
    if (!ledger) {
      ledger = Ledger.open(db, uid);
      ledgers.set(uid, ledger);
    }
    return ledger;
  };

  // adapter 现读配置：改模型设置后下一回合即生效，无需重启或清会话池。
  // 会话绑定了 providerId 时现读该供应商行，否则读用户全局激活。
  // sessionKey = 会话稳定标识，OpenCode Go 等网关按它带 x-opencode-session（路由与 prompt 缓存）。
  const modelConfigFor = async (uid: string, providerId?: string | null): Promise<ModelConfig | null> =>
    providerId ? readModelProviderConfig(db, uid, providerId) : readModelConfig(db, uid);
  const adapterFactory = (uid: string, providerId: string | null, config: ModelConfig, sessionKey?: string): LlmAdapter => ({
    name: "byok-live",
    async complete(request, options) {
      const live = providerId ? ((await readModelProviderConfig(db, uid, providerId)) ?? config) : ((await readModelConfig(db, uid)) ?? config);
      const adapter = createOpenAICompatAdapter(nodeEnv, {
        baseURL: live.baseURL,
        apiKey: live.keyEnc ? open(masterKey, live.keyEnc) : "",
        extraHeaders: gatewayExtraHeaders(live.baseURL, sessionKey ?? `openprism:${uid}`),
      });
      return adapter.complete(request, options);
    },
  });

  const agents = new AgentStore({ db, now: () => Date.now(), randomUUID: () => nodeEnv.randomUUID() });
  const skills = new SkillStore({ db, now: () => Date.now(), randomUUID: () => nodeEnv.randomUUID() });
  const mcps = new McpRegistry({ env: nodeEnv, db, now: () => Date.now(), randomUUID: () => nodeEnv.randomUUID() });
  const memory = new MemoryStore({ db, now: () => Date.now(), randomUUID: () => nodeEnv.randomUUID() });
  const tasks = new TaskStore({ db, now: () => Date.now(), randomUUID: () => nodeEnv.randomUUID() });
  // 今天页自定义卡片（2026-10-12 工作台化一期）：会话装配（Agent 工具）与 REST CRUD 共用同一实例
  const widgets = new WidgetStore(db, { now: () => Date.now(), randomUUID: () => nodeEnv.randomUUID() });
  // 旧 L2/槽数据一次性迁移（幂等）；水位线初始化 = 现状（历史不重喂，见 Spec §6.4）
  migrateLegacyMemory(db, { now: () => Date.now(), randomUUID: () => nodeEnv.randomUUID() });
  // 遗留七表收尾删除（2026-10-01，schema v2）：必须在上面两个吸收迁移之后——老库先搬数据再删表
  dropLegacyTables(db);
  const notifications = new NotificationStore({ db, now: () => Date.now() });

  // 向量召回服务（2026-09-18）：embedding 提供方 = memory_meta.embedding_provider_id 现读（改绑定即时生效）
  const embeddingFor = async (uid: string) => {
    const providerId = memory.metaRow(uid).embeddingProviderId;
    if (!providerId) return null;
    const config = await readModelProviderConfig(db, uid, providerId);
    if (!config || !config.keyEnc) return null;
    return {
      adapter: createOpenAICompatAdapter(nodeEnv, {
        baseURL: config.baseURL,
        apiKey: open(masterKey, config.keyEnc),
        extraHeaders: gatewayExtraHeaders(config.baseURL, `openprism:embed:${uid}`),
      }),
      model: config.model,
      providerId,
    };
  };
  const memoryVector = createMemoryVector({
    db,
    now: () => Date.now(),
    embeddingFor,
    log: (line) => process.stdout.write(`${line}\n`),
  });

  // 技能沙箱三件套（2026-10-21 Docker 沙箱化）：docker 客户端、安装流水线、包文件/执行面
  const skillsRoot = resolve(dataRoot, "skills");
  const skillRunsRoot = resolve(dataRoot, "skill-runs");
  await mkdir(skillRunsRoot, { recursive: true });
  const skillFiles = new DiskSkillFiles(skillsRoot);
  const docker = new NodeDockerClient();
  const skillInstaller = new SkillInstaller({
    env: nodeEnv,
    store: skills,
    docker,
    filesRoot: skillsRoot,
    randomUUID: () => nodeEnv.randomUUID(),
    adapterFor: async (uid) => {
      const config = await modelConfigFor(uid, null);
      if (!config) throw new Error("该用户未配置模型，无法运行技能安装智能体");
      return { adapter: adapterFactory(uid, null, config), model: config.model };
    },
    log: (line) => process.stdout.write(`${line}\n`),
  });
  skillInstaller.onBootRecover();
  // 基础镜像就绪检查不阻塞启动：未装技能的服务器只需告警，装的时候会再拦
  void docker
    .ensureBaseImage()
    .then(() => process.stdout.write("[openprism] 技能基础镜像就绪\n"))
    .catch((error: Error) => process.stdout.write(`[openprism] ${error.message}\n`));
  const saveSkillBlob = (ref: string, mediaType: string, bytes: Buffer): void => {
    db.prepare("INSERT OR IGNORE INTO conversation_blobs (ref, media_type, data, created_ts) VALUES (?, ?, ?, ?)").run(
      ref,
      mediaType,
      bytes,
      Date.now(),
    );
  };

  // 回合超时看护阈值（2026-11-10 Watchdog 前半）：须大于最长工具超时（skill_exec 上限 600s）。
  // OP_TURN_MAX_MS（毫秒）可覆盖；非正数/小于 60s 一律回落缺省 20 分钟（审查：负值会把一切运行中回合当超时停掉）
  const turnDeadlineRaw = Number(process.env.OP_TURN_MAX_MS ?? "");
  const turnDeadlineMs = Number.isFinite(turnDeadlineRaw) && turnDeadlineRaw >= 60_000 ? turnDeadlineRaw : DEFAULT_TURN_DEADLINE_MS;

  const conversations = new ConversationStore(
    {
      env: nodeEnv,
      sessionLog: (key) => Promise.resolve(SqliteSessionLog.open(db, key, () => Date.now())),
      ledgerFor,
      modelConfigFor,
      adapterFactory,
      now: () => Date.now(),
      // 用户档案时区（2026-09-29）：网页/微信/定时任务统一口径；未上报退服务器本机
      tzOffsetMinutes: (uid) => readUserTz(db, uid) ?? -new Date().getTimezoneOffset(),
      agents,
      skills,
      // 技能包文件与沙箱执行面（2026-10-21 Docker 沙箱化）：data/skills 与 data/skill-runs
      skillFiles,
      skillExec: { docker, runsRoot: skillRunsRoot, saveBlob: saveSkillBlob },
      mcps,
      memory,
      memoryVector,
      tasks,
      widgets,
      // 微信绑定真相（A4 2026-10-06；2026-12-25 切企业微信插件）：create_task/update_task 设 wechat 渠道时结果回报
      wechatStatus: (uid: string): { bound: boolean; state: "active" | "disabled" } => {
        const st = wecom.status(uid);
        return { bound: st.bound, state: st.state };
      },
      onTurnDone: (uidTurn) => memoryExtractor.notify(uidTurn),
      turnDeadlineMs: () => turnDeadlineMs,
    },
    db,
  );

  // 企业微信自建应用（微信插件）唯一微信双向通道（2026-12-25 Phase 1 替换 iLink）
  const wecom = new WecomBridge({ env: nodeEnv, db, masterKey, conversations });

  // 任务执行体（调度/手动共用）：跑进该伙伴的固定提醒会话（不存在即创建、置顶显示），
  // 助手回复直接落在会话里；同时落一条站内通知兜底（提醒页徽标）。
  // 任务级通知渠道：选微信机器人 = 站内记录之上经企业微信插件直推个人微信（无 12h 断联限制）；未配置静默退站内，任务不失败。
  const wechatPushWarnedAt = new Map<string, number>();
  const taskRunner = async (uidRun: string, task: TaskDef, run: TaskRunTrigger): Promise<void> => {
    const feed = await conversations.ensureTaskFeed(uidRun, task.agentId);
    const agent = await conversations.agent(uidRun, feed.id);
    conversations.clearTurnThinking(uidRun, feed.id); // 任务触发不吃 web 端残留的回合思考开关
    const trigger = taskTriggerMessage(task, run, Date.now());
    agent.followup(trigger, await conversations.taskFeedContext(uidRun, feed.id, trigger));
    await agent.whenIdle();
    const events = agent.sessionLog.readAll();
    const last = [...events].reverse().find((e) => e.type === "assistant/message");
    const text =
      last && last.type === "assistant/message"
        ? last.message.content.filter((b) => b.type === "text").map((b) => (b as { text?: string }).text ?? "").join("")
        : "（任务已执行，无文本输出）";
    await notifications.push(uidRun, { kind: "task_message", taskId: task.id, text }); // 站内存全文（2026-11-04 截断修复，原裁 500）
    if (task.notifyChannel === "wechat") {
      const deepLink = taskDeepLink(publicUrl, task);
      const outcome = await wecom.pushToWechat(uidRun, `【${task.title}】${text}${deepLink}`);
      if (!outcome.delivered && outcome.reason !== "unbound" && outcome.reason !== "disabled") {
        const now = Date.now();
        const dedupKey = `${uidRun}:${outcome.reason}`;
        if (now - (wechatPushWarnedAt.get(dedupKey) ?? 0) >= 12 * 3600_000) {
          const hint =
            outcome.reason === "auth"
              ? `⚠️ 微信推送失败（凭据或可信 IP 校验未通过）：「${task.title}」只落了站内。请到「IM 通道」页检查企业微信配置。`
              : `⚠️ 微信推送失败（${outcome.message ?? "未知原因"}）——这条提醒已落站内。`;
          try {
            await notifications.push(uidRun, { kind: "wechat_push_failed", text: hint });
            wechatPushWarnedAt.set(dedupKey, now); // 发送成功才占用 12h 去重名额
          } catch {
            // 站内提醒尽力而为
          }
        }
      }
    }
  };

  // 记忆提取 adapter：现读用户 BYOK 配置
  const adapterFor = async (uid: string) => {
    const config = await modelConfigFor(uid);
    if (!config || !config.keyEnc) return null;
    return {
      adapter: createOpenAICompatAdapter(nodeEnv, {
        baseURL: config.baseURL,
        apiKey: open(masterKey, config.keyEnc),
        extraHeaders: gatewayExtraHeaders(config.baseURL, `openprism:extract:${uid}`),
      }),
      model: config.model,
    };
  };

  // 记忆提取管线（条目化，2026-09-10）：三 surface 水位线/指纹检测 + 决策制蒸馏 + 整理；
  // 2026-09-18 增：语义候选（旧条目超限时按向量检索）+ 新条目向量写入
  const memoryExtractor = new MemoryExtractor({
    db,
    now: () => Date.now(),
    memory,
    adapterFor,
    vectorCandidates: async (uid, query, limit) => {
      const hits = await memoryVector.recallHits(uid, query, { scope: "all", limit });
      if (hits === null) return null;
      return memory.getItemsByIds(uid, hits.map((h) => h.id));
    },
    embedNewItems: (uid, items) => memoryVector.embedNewItems(uid, items),
  });

  // embedding 提供方连接测试：发一次最小 embed 请求（设置页已保存行的"测试"与表单草稿测试共用，
  // server.ts 传 Config 直测避免先落库）；挂起端点到点中断，报「连接超时」
  const embeddingConfigTester = async (config: ModelConfig, timeoutMs: number): Promise<void> => {
    if (!config.keyEnc) throw new Error("embedding 提供方未配置 API Key");
    const adapter = createOpenAICompatAdapter(nodeEnv, {
      baseURL: config.baseURL,
      apiKey: open(masterKey, config.keyEnc),
      extraHeaders: gatewayExtraHeaders(config.baseURL, "openprism:embed-test"),
    });
    if (!adapter.embed) throw new Error("该提供方不支持 embedding 调用");
    const guard = timeoutSignal(timeoutMs);
    try {
      await adapter.embed({ model: config.model, input: "connection test" }, { signal: guard.signal });
    } catch (error) {
      if (guard.timedOut()) throw new Error(`连接超时（${Math.round(timeoutMs / 1000)}s 无响应）`);
      throw error;
    } finally {
      guard.cleanup();
    }
  };
  const embeddingTester = async (uid: string, providerId: string): Promise<void> => {
    const config = await readModelProviderConfig(db, uid, providerId);
    if (!config) throw new Error("embedding 提供方不存在");
    await embeddingConfigTester(config, MODEL_TEST_TIMEOUT_MS);
  };

  const staticDir = resolve("web/dist");
  const server = createAppServer({
    env: nodeEnv,
    db,
    masterKey,
    users,
    ...(maxUsers !== undefined ? { maxUsers } : {}),
    usersByUid,
    sessions,
    conversations,
    ledgerFor,
    adapterFor,
    embeddingTester,
    embeddingConfigTester,
    embedNewItems: (uid, items) => memoryVector.embedNewItems(uid, items),
    agents,
    skills,
    mcps,
    memory,
    memoryExtractor,
    tasks,
    notifications,
    taskRunner,
    widgets,
    wecom, // 企业微信自建应用（微信插件）唯一微信双向通道（2026-12-25）
    skillInstaller,
    skillFiles,
    skillUninstall: { docker, filesRoot: skillsRoot },
    ...(existsSync(staticDir) ? { staticDir } : {}),
  });

  const scheduler = new Scheduler({
    uids: () => [...users.values()].map((u) => u.uid),
    canRunUid: async (uidCheck) => (await modelConfigFor(uidCheck)) !== null,
    tasks,
    runTask: taskRunner,
    now: () => Date.now(),
    logger: (line) => process.stdout.write(`${line}
`),
  });
  scheduler.start();
  // 回合超时看护（2026-11-10 Watchdog 前半）：独立 30s 定时器扫「连续运行超过阈值」的会话 →
  // abort 收尾 + 站内通知（阈值解析见 conversations 装配处，经 deps.turnDeadlineMs 注入）
  const TURN_WATCH_CHECK_MS = 30 * 1000;
  const turnWatchTimer = setInterval(() => {
    void conversations
      .sweepStuckTurns()
      .then(async (stuck) => {
        for (const item of stuck) {
          const entry = (await conversations.list(item.uid)).find((c) => c.id === item.cid);
          const title = entry?.title ?? item.cid;
          process.stdout.write(`[openprism] turn watchdog: stop ${item.uid}/${item.cid}（连续运行 ${(item.runningMs / 60000).toFixed(1)} 分钟）\n`);
          await notifications.push(item.uid, {
            kind: "system",
            text: `会话「${title}」的 AI 回合连续运行超过 ${Math.round(item.runningMs / 60000)} 分钟，已被自动停止（可能是模型卡住或任务异常）。部分已生成的内容保留在会话里，可回看或重新发送。`,
          });
        }
      })
      .catch((error) => process.stdout.write(`[openprism] turn watchdog failed: ${String((error as Error).message)}\n`));
  }, TURN_WATCH_CHECK_MS);
  // 记忆提取调度（2026-09-10，WeKnora 化）：10s 扫描到期用户（去抖 90s 登记的）→ 逐个串行提取；
  // 在飞超时自动判死（进程崩溃后重启即恢复），无需专门恢复逻辑
  const EXTRACT_CHECK_MS = 10 * 1000;
  const extractTimer = setInterval(() => {
    void (async () => {
      for (const uid of memoryExtractor.dueUids([...users.values()].map((u) => u.uid), Date.now())) {
        const summary = await memoryExtractor.runDue(uid);
        if (summary.segments > 0 || summary.skipped === "model_error") {
          process.stdout.write(
            `[openprism] memory extract ${uid}: +${summary.added} ~${summary.updated} -${summary.deleted} (segments ${summary.segments}${summary.skipped ? `, ${summary.skipped}` : ""})\n`,
          );
        }
      }
    })().catch((error) => process.stdout.write(`[openprism] memory extract failed: ${String((error as Error).message)}\n`));
  }, EXTRACT_CHECK_MS);
  // 每晚整理维护（2026-09-08 引入、2026-09-10 改为只整理）：本地 2–5 点窗口 + 距上次 ≥20h → 合并冗余/过期归档/陈旧降级
  const NIGHTLY_CHECK_MS = 10 * 60 * 1000;
  const nightlyTimer = setInterval(() => {
    void runConsolidateForAll("nightly");
  }, NIGHTLY_CHECK_MS);
  // 记忆使用计数异步批量 flush（2026-12-25 Phase 1）：替代热路径逐条同步 fsync
  const memoryFlushTimer = setInterval(() => {
    try {
      memory.flushTouchBuffer();
    } catch (error) {
      process.stdout.write(`[openprism] memory touch flush failed: ${String((error as Error).message)}\n`);
    }
  }, 60 * 1000);
  const shutdown = () => {
    scheduler.stop();
    clearInterval(extractTimer);
    clearInterval(nightlyTimer);
    clearInterval(turnWatchTimer);
    clearInterval(memoryFlushTimer);
    try {
      memory.flushTouchBuffer();
    } catch {
      // 关停尽力落盘
    }
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await new Promise<void>((resolveListen) => server.listen(port, "0.0.0.0", resolveListen));
  process.stdout.write(`[openprism] listening on http://127.0.0.1:${port} (data: ${dataRoot}${existsSync(staticDir) ? ", static: web/dist" : ""})\n`);

  // 启动补跑：距上次整理超 20h 且有条目 → 后台跑一次 consolidate（不限钟点，作白天补跑）
  void runConsolidateForAll("startup");

  // 内置三件套补种（2026-09-29）：存量用户一次性种子（幂等；删除过内置任务的不复活——标记已置）
  for (const user of users.values()) {
    try {
      const seeded = await tasks.ensureBuiltins(user.uid);
      if (seeded > 0) process.stdout.write(`[openprism] builtin tasks seeded: ${user.username} +${seeded}\n`);
    } catch (error) {
      process.stdout.write(`[openprism] builtin tasks seed ${user.username} failed: ${String((error as Error).message)}\n`);
    }
  }

  async function runConsolidateForAll(reason: "startup" | "nightly"): Promise<void> {
    for (const user of users.values()) {
      const meta = memory.metaRow(user.uid);
      const stale = meta.consolidatedTs === undefined || Date.now() - meta.consolidatedTs > 20 * 3600 * 1000;
      if (!stale) continue;
      // 夜间档还要求在 2–5 点窗口内（启动档不限钟点，作白天补跑）
      if (reason === "nightly" && !nightlyDue(meta.consolidatedTs, Date.now())) continue;
      if (memory.countByStatus(user.uid).total === 0) continue;
      const built = await adapterFor(user.uid);
      if (!built) continue;
      try {
        const result = await memoryExtractor.consolidate(user.uid, built.adapter, built.model);
        process.stdout.write(
          `[openprism] memory consolidate (${reason}) ${user.username}: reviewed ${result.reviewed}, expired ${result.expired}, demoted ${result.demoted}, merged ${result.merged}\n`,
        );
      } catch (error) {
        process.stdout.write(`[openprism] memory consolidate (${reason}) ${user.username} failed: ${String((error as Error).message)}\n`);
      }
      // 向量回填（2026-09-18）：整理后顺带补缺失向量（每轮限速 200 条；未配置 embedding 时内部直返 0）
      try {
        const filled = await memoryVector.backfill(user.uid);
        if (filled > 0) process.stdout.write(`[openprism] memory embeddings backfill (${reason}) ${user.username}: +${filled}\n`);
      } catch (error) {
        process.stdout.write(`[openprism] memory embeddings backfill (${reason}) ${user.username} failed: ${String((error as Error).message)}\n`);
      }
    }
  }

}

void main();
