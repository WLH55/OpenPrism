// 企业微信自建应用（微信插件）双向桥确定性测试（2026-12-25 Phase 1，零网络）。
// 覆盖：WXBizMsgCrypt 加解密/验签/32B PKCS#7/corpId 校验、UTF-8 码点安全分段、
// verifyUrl、handleCallback 白名单与 MsgId 去重、立即返回异步回合、steer 插话、
// 语音 Recognition、图片下载与媒体类型嗅探、access_token single-flight 与过期重签、pushToWechat/testSend。

import { describe, expect, it } from "vitest";
import { nodeEnv } from "../src/app/env";
import {
  WECHAT_FEED_CID,
  WecomBridge,
  computeWecomSignature,
  decryptWecomMessage,
  encryptWecomMessage,
  formatWecomPlainText,
  parseWecomXml,
  splitWecomSegments,
  verifyWecomSignature,
} from "../src/app/wecom";
import { testDb } from "./helpers-db";

const AES_KEY = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
const CORP_ID = "wwtestcorp001";
const TOKEN = "verify-token-1";
const MASTER_KEY = Buffer.alloc(32, 7);

function wrapEncryptedXml(innerXml: string, corpId = CORP_ID, token = TOKEN, ts = "1700000000", nonce = "n1") {
  const encrypt = encryptWecomMessage(AES_KEY, corpId, innerXml, Buffer.alloc(16, 1));
  const sig = computeWecomSignature(token, ts, nonce, encrypt);
  const rawXml = `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`;
  const query = new URLSearchParams({ msg_signature: sig, timestamp: ts, nonce });
  return { rawXml, query, encrypt, sig };
}

function makeFakeConversations() {
  const eventsByCid = new Map<string, { seq: number; type: string; message?: { content: { type: string; text?: string }[] } }[]>();
  const sent: { uid: string; cid: string; text: string; attachments: unknown[] }[] = [];
  const steered: { uid: string; cid: string; text: string }[] = [];
  let running = false;
  let onSend: ((cid: string, text: string) => void | Promise<void>) | undefined;
  let onSteer: ((cid: string, text: string) => void | Promise<void>) | undefined;
  const ensure = (cid: string) => {
    let arr = eventsByCid.get(cid);
    if (!arr) {
      arr = [];
      eventsByCid.set(cid, arr);
    }
    return arr;
  };
  let idleDeferred: { promise: Promise<void>; resolve: () => void } | null = null;
  const conversations = {
    async agent(_uid: string, cid: string) {
      return {
        get status() {
          return running ? "running" : "idle";
        },
        sessionLog: { readAll: () => ensure(cid) },
        async whenIdle() {
          if (idleDeferred) await idleDeferred.promise;
        },
      };
    },
    async send(uid: string, cid: string, text: string, attachments: unknown[] = []) {
      sent.push({ uid, cid, text, attachments });
      await onSend?.(cid, text);
    },
    async steer(uid: string, cid: string, text: string) {
      steered.push({ uid, cid, text });
      await onSteer?.(cid, text);
    },
    async switchAgent() {},
  };
  return {
    conversations: conversations as unknown as import("../src/app/conversations").ConversationStore,
    sent,
    steered,
    setRunning(v: boolean) {
      running = v;
    },
    holdIdle() {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      idleDeferred = { promise, resolve };
      return () => {
        idleDeferred = null;
        resolve();
      };
    },
    appendAssistant(cid: string, text: string) {
      const arr = ensure(cid);
      arr.push({ seq: arr.length, type: "assistant/message", message: { content: [{ type: "text", text }] } });
    },
    setOnSend(fn: (cid: string, text: string) => void | Promise<void>) {
      onSend = fn;
    },
    setOnSteer(fn: (cid: string, text: string) => void | Promise<void>) {
      onSteer = fn;
    },
  };
}

function makeBridge(
  fetchImpl: (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; text(): Promise<string>; json(): Promise<unknown>; arrayBuffer?(): Promise<ArrayBuffer> }>,
  fakeConv = makeFakeConversations(),
  nowRef = { ts: 1_700_000_000_000 },
) {
  const db = testDb();
  const bridge = new WecomBridge({
    env: { ...nodeEnv, fetch: fetchImpl as unknown as typeof nodeEnv.fetch },
    db,
    masterKey: MASTER_KEY,
    conversations: fakeConv.conversations,
    now: () => nowRef.ts,
  });
  return { db, bridge, fakeConv, nowRef };
}

describe("WXBizMsgCrypt 与工具函数", () => {
  it("encrypt/decrypt 往返 + 签名校验 + 篡改签名/错 corpId 拒绝", () => {
    const plain = "<xml><Content><![CDATA[你好，企微插件 🚀]]></Content></xml>";
    const enc = encryptWecomMessage(AES_KEY, CORP_ID, plain, Buffer.alloc(16, 42));
    const sig = computeWecomSignature(TOKEN, "123", "abc", enc);
    expect(verifyWecomSignature(TOKEN, "123", "abc", enc, sig)).toBe(true);
    expect(verifyWecomSignature(TOKEN, "123", "abc", enc, "0".repeat(40))).toBe(false);
    expect(decryptWecomMessage(AES_KEY, CORP_ID, enc)).toBe(plain);
    expect(() => decryptWecomMessage(AES_KEY, "wrong-corp", enc)).toThrow(/receiveId/);
    expect(parseWecomXml(plain).Content).toBe("你好，企微插件 🚀");
  });

  it("splitWecomSegments 按 UTF-8 字节切分且不撕裂 emoji 代理对", () => {
    const chunk = "🚀测试\n".repeat(300); // > 2000 UTF-8 字节
    const segments = splitWecomSegments(chunk, 2000);
    expect(segments.length).toBeGreaterThan(1);
    for (const seg of segments) {
      expect(Buffer.byteLength(seg, "utf8")).toBeLessThanOrEqual(2000);
      expect(seg).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/); // 无孤立高代理
    }
    expect(segments.join("")).toBe(chunk);
  });

  it("formatWecomPlainText 清洗 Markdown 语法且不误伤代码块、URL、通配符与表达式", () => {
    const md = [
      "### 今日摘要",
      "### 讨论 C++ 与 C#",
      "",
      "**今日必做三件事**",
      "1. **周六·有氧 30-35 分钟**——今天的正课",
      "2. **周末刷算法题（0/3） **——留个头",
      "**这是一句以句号结尾的加粗整句，不应加方括号。**",
      "**A** 和 **B**",
      "",
      "> > - **嵌套引用条目**与 ~~删除线~~ 和 ***粗斜***",
      "",
      "**风险提示**",
      "- 指标 `notify_channel` 与 foo__bar__baz、src/__init__.py 保持原样",
      "- 匹配 *.ts、*.js，计算 3 * 5 = 15、2*3*4、(a + b)*(c + d) + (e + f)*(g + h)",
      "- 查看 [init](https://github.com/a/b/__init__.py)、[Py](https://en.wikipedia.org/wiki/Python_(programming_language)) 和 *重点* 词",
      "- 裸链接 https://example.com/*foo*/a~~b~~ 与 [![图](https://a.com/x.png)](https://b.com) 和 ![](https://a.com/y.png)",
      "- 单行代码 ```inline_code``` 后面的 **加粗** 照常清洗",
      "",
      "---",
      "",
      "| 项目 | 表达式 |",
      "| --- | --- |",
      "| 有氧 | `a | b` |",
      "",
      "| 单列 |",
      "| --- |",
      "| 值 |",
      "",
      "```ts",
      "const a = **not_bold**;",
      "```",
    ].join("\n");
    const out = formatWecomPlainText(md);
    const bodyWithoutCode = out.replace("const a = **not_bold**;", "");
    expect(bodyWithoutCode).not.toContain("**");
    expect(out).not.toContain("###");
    expect(out).not.toContain("```");
    expect(out).toContain("【今日摘要】");
    expect(out).toContain("【讨论 C++ 与 C#】");
    expect(out).toContain("【今日必做三件事】");
    expect(out).toContain("1. 周六·有氧 30-35 分钟——今天的正课");
    expect(out).toContain("2. 周末刷算法题（0/3）——留个头");
    expect(out).toContain("这是一句以句号结尾的加粗整句，不应加方括号。");
    expect(out).not.toContain("【这是一句");
    expect(out).toContain("A 和 B");
    expect(out).toContain("• 嵌套引用条目与 删除线 和 粗斜");
    expect(out).toContain("【风险提示】");
    expect(out).toContain("• 指标 notify_channel 与 foo__bar__baz、src/__init__.py 保持原样");
    expect(out).toContain("• 匹配 *.ts、*.js，计算 3 * 5 = 15、2*3*4、(a + b)*(c + d) + (e + f)*(g + h)");
    expect(out).toContain("• 查看 init（https://github.com/a/b/__init__.py）、Py（https://en.wikipedia.org/wiki/Python_(programming_language)） 和 重点 词");
    expect(out).toContain("• 裸链接 https://example.com/*foo*/a~~b~~ 与 图（https://b.com） 和 图片");
    expect(out).toContain("• 单行代码 inline_code 后面的 加粗 照常清洗");
    expect(out).toContain("项目 · 表达式\n有氧 · a | b");
    expect(out).toContain("单列\n值");
    expect(out).toContain("const a = **not_bold**;");
    // 标题超长空格无 ReDoS 且去闭合 #
    expect(formatWecomPlainText(`# a${" ".repeat(2000)}x ###`)).toBe(`【a${" ".repeat(2000)}x】`);
    expect(formatWecomPlainText("---")).toBe("");
  });
});

describe("WecomBridge 回调、媒体与令牌治理", () => {
  it("verifyUrl 验签解密通过；错签名拒绝；saveConfig 编辑留空保留原密钥", () => {
    const { bridge } = makeBridge(async () => {
      throw new Error("no fetch expected");
    });
    const saved = bridge.saveConfig("u1", {
      corpId: CORP_ID,
      agentId: 1000001,
      secret: "sec-init",
      token: TOKEN,
      encodingAesKey: AES_KEY,
      allowUser: "alice, bob",
    });
    expect(saved.configured).toBe(true);
    expect(saved.hasSecret).toBe(true);

    // 留空密钥更新白名单 → 保留原 secret/token/aesKey
    const updated = bridge.saveConfig("u1", { corpId: CORP_ID, agentId: 1000001, allowUser: "alice" });
    expect(updated.allowUser).toBe("alice");
    expect(updated.hasSecret).toBe(true);

    const enc = encryptWecomMessage(AES_KEY, CORP_ID, "challenge-ok");
    const sig = computeWecomSignature(TOKEN, "100", "200", enc);
    const out = bridge.verifyUrl("u1", new URLSearchParams({ msg_signature: sig, timestamp: "100", nonce: "200", echostr: enc }));
    expect(out).toBe("challenge-ok");
    expect(() =>
      bridge.verifyUrl("u1", new URLSearchParams({ msg_signature: "bad", timestamp: "100", nonce: "200", echostr: enc })),
    ).toThrow(/签名/);
  });

  it("handleCallback：白名单过滤 + MsgId 去重 + 异步回推 + 语音 Recognition + 图片下载", async () => {
    const sentBodies: { touser: string; content: string }[] = [];
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const { bridge, fakeConv } = makeBridge(async (url, init) => {
      if (url.includes("/cgi-bin/gettoken")) {
        return { ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify({ errcode: 0, access_token: "at-1", expires_in: 7200 }), json: async () => ({}) };
      }
      if (url.includes("/cgi-bin/media/get")) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === "content-type" ? "image/png" : null) },
          text: async () => "",
          json: async () => ({}),
          arrayBuffer: async () => pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength),
        };
      }
      if (url.includes("/cgi-bin/message/send")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { touser: string; text: { content: string } };
        sentBodies.push({ touser: parsed.touser, content: parsed.text.content });
        return { ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify({ errcode: 0 }), json: async () => ({}) };
      }
      throw new Error(`unexpected url ${url}`);
    });

    bridge.saveConfig("u1", { corpId: CORP_ID, agentId: 1000002, secret: "sec", token: TOKEN, encodingAesKey: AES_KEY, allowUser: "lathan" });
    fakeConv.setOnSend((cid, text) => {
      fakeConv.appendAssistant(cid, text ? `收到:${text}` : "收到图片");
    });

    // 非白名单忽略
    const intruder = wrapEncryptedXml(`<xml><FromUserName><![CDATA[mallory]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[hi]]></Content><MsgId>m-0</MsgId></xml>`);
    await bridge.handleCallback("u1", intruder.query, intruder.rawXml);
    await bridge.idle("u1");
    expect(fakeConv.sent).toHaveLength(0);

    // 正常文本 + 重复 MsgId 只跑一次
    const textMsg = wrapEncryptedXml(`<xml><FromUserName><![CDATA[lathan]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[早上好]]></Content><MsgId>m-1</MsgId></xml>`);
    await bridge.handleCallback("u1", textMsg.query, textMsg.rawXml);
    await bridge.handleCallback("u1", textMsg.query, textMsg.rawXml);
    await bridge.idle("u1");
    expect(fakeConv.sent).toHaveLength(1);
    expect(fakeConv.sent[0]!.cid).toBe(WECHAT_FEED_CID("u1"));
    expect(sentBodies[0]).toEqual({ touser: "lathan", content: "收到:早上好" });

    // 语音 Recognition
    const voiceMsg = wrapEncryptedXml(`<xml><FromUserName><![CDATA[lathan]]></FromUserName><MsgType><![CDATA[voice]]></MsgType><Recognition><![CDATA[记一笔咖啡]]></Recognition><MsgId>m-2</MsgId></xml>`);
    await bridge.handleCallback("u1", voiceMsg.query, voiceMsg.rawXml);
    await bridge.idle("u1");
    expect(fakeConv.sent[1]!.text).toBe("记一笔咖啡");

    // 图片下载与 sniffImageType
    const imgMsg = wrapEncryptedXml(`<xml><FromUserName><![CDATA[lathan]]></FromUserName><MsgType><![CDATA[image]]></MsgType><MediaId><![CDATA[mid-1]]></MediaId><MsgId>m-3</MsgId></xml>`);
    await bridge.handleCallback("u1", imgMsg.query, imgMsg.rawXml);
    await bridge.idle("u1");
    expect(fakeConv.sent[2]!.attachments).toHaveLength(1);
    expect((fakeConv.sent[2]!.attachments[0] as { type: string; mediaType: string }).mediaType).toBe("image/png");
  });

  it("运行中文本走 steer；access_token single-flight 并发复用；42001 自动刷新重试", async () => {
    let tokenFetches = 0;
    let sendCalls = 0;
    const sentTexts: string[] = [];
    const { bridge, fakeConv } = makeBridge(async (url, init) => {
      if (url.includes("/cgi-bin/gettoken")) {
        tokenFetches += 1;
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          text: async () => JSON.stringify({ errcode: 0, access_token: `tok-${tokenFetches}`, expires_in: 7200 }),
          json: async () => ({}),
        };
      }
      if (url.includes("/cgi-bin/message/send")) {
        sendCalls += 1;
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { text: { content: string } };
        if (url.includes("tok-1") && sendCalls === 3) {
          // 模拟服务端提前失效 token → 触发一次 42001 刷新重试
          return { ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify({ errcode: 42001, errmsg: "expired" }), json: async () => ({}) };
        }
        sentTexts.push(parsed.text.content);
        return { ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify({ errcode: 0 }), json: async () => ({}) };
      }
      throw new Error(`unexpected ${url}`);
    });

    bridge.saveConfig("u1", { corpId: CORP_ID, agentId: 1000003, secret: "sec", token: TOKEN, encodingAesKey: AES_KEY, allowUser: "lathan" });

    // 并发两条 pushToWechat → single-flight 仅拉 1 次 token（顺便验证 Markdown 出站转为纯文本）
    const [r1, r2] = await Promise.all([bridge.pushToWechat("u1", "**消息1**\n- 条目"), bridge.pushToWechat("u1", "消息2")]);
    expect(r1.delivered).toBe(true);
    expect(r2.delivered).toBe(true);
    expect(tokenFetches).toBe(1);
    expect(sentTexts).toContain("【消息1】\n• 条目");

    // 第 3 次发送遭遇 42001 → 自动重签 tok-2 并成功
    const r3 = await bridge.pushToWechat("u1", "消息3");
    expect(r3.delivered).toBe(true);
    expect(tokenFetches).toBe(2);
    expect(sentTexts).toContain("消息3");

    // 运行中文本 → steer（确定性 promise 等待进入 steer，无真实计时断言）
    fakeConv.setRunning(true);
    const release = fakeConv.holdIdle();
    let markSteered!: () => void;
    const steeredCalled = new Promise<void>((r) => (markSteered = r));
    fakeConv.setOnSteer((cid, text) => {
      fakeConv.appendAssistant(cid, `插话回:${text}`);
      markSteered();
    });
    const steerXml = wrapEncryptedXml(`<xml><FromUserName><![CDATA[lathan]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[等等]]></Content><MsgId>m-s1</MsgId></xml>`);
    await bridge.handleCallback("u1", steerXml.query, steerXml.rawXml);
    await steeredCalled;
    release();
    await bridge.idle("u1");
    expect(fakeConv.steered).toHaveLength(1);
    expect(sentTexts).toContain("插话回:等等");
  });

  it("runTurn 与 steerTurnInner 共享 pushedUpTo 水位线不双推；超大媒体 Content-Length 预检拒收", async () => {
    const pushed: string[] = [];
    const { bridge, fakeConv } = makeBridge(async (url, init) => {
      if (url.includes("/cgi-bin/gettoken")) {
        return { ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify({ errcode: 0, access_token: "at-x", expires_in: 7200 }), json: async () => ({}) };
      }
      if (url.includes("/cgi-bin/message/send")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { text: { content: string } };
        pushed.push(parsed.text.content);
        return { ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify({ errcode: 0 }), json: async () => ({}) };
      }
      if (url.includes("/cgi-bin/media/get")) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === "content-length" ? String(30 * 1024 * 1024) : "image/png") },
          text: async () => "",
          json: async () => ({}),
        };
      }
      throw new Error(`unexpected ${url}`);
    });
    bridge.saveConfig("u1", { corpId: CORP_ID, agentId: 1000004, secret: "sec", token: TOKEN, encodingAesKey: AES_KEY, allowUser: "lathan" });

    // 模拟 runTurn 与 steer 同时挂在 idle 上，唤醒后只推一次
    const release = fakeConv.holdIdle();
    let markSent!: () => void;
    const sentCalled = new Promise<void>((r) => (markSent = r));
    let markSteered!: () => void;
    const steeredCalled = new Promise<void>((r) => (markSteered = r));
    fakeConv.setOnSend(() => {
      fakeConv.setRunning(true);
      markSent();
    });
    fakeConv.setOnSteer((cid) => {
      fakeConv.appendAssistant(cid, "合并回复一次");
      markSteered();
    });
    const m1 = wrapEncryptedXml(`<xml><FromUserName><![CDATA[lathan]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[主消息]]></Content><MsgId>m-r1</MsgId></xml>`);
    await bridge.handleCallback("u1", m1.query, m1.rawXml);
    await sentCalled; // 确保 m1 已进入运行态，m2 确定性走 steer 分支
    const m2 = wrapEncryptedXml(`<xml><FromUserName><![CDATA[lathan]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[插话]]></Content><MsgId>m-r2</MsgId></xml>`);
    await bridge.handleCallback("u1", m2.query, m2.rawXml);
    await steeredCalled;
    release();
    await bridge.idle("u1");
    expect(pushed.filter((t) => t === "合并回复一次")).toHaveLength(1);

    // 超大媒体预检拒收（不拉 body）
    fakeConv.setRunning(false);
    const bigImg = wrapEncryptedXml(`<xml><FromUserName><![CDATA[lathan]]></FromUserName><MsgType><![CDATA[image]]></MsgType><MediaId><![CDATA[big-1]]></MediaId><MsgId>m-big</MsgId></xml>`);
    await bridge.handleCallback("u1", bigImg.query, bigImg.rawXml);
    await bridge.idle("u1");
    expect(pushed.some((t) => t.includes("大小上限"))).toBe(true);
  });

  it("未绑定/已停用 pushToWechat 返回对应原因；testSend 校验配置", async () => {
    const { bridge } = makeBridge(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ errcode: 0, access_token: "t", expires_in: 7200 }),
      json: async () => ({}),
    }));
    expect(await bridge.pushToWechat("u1", "hi")).toEqual({ delivered: false, reason: "unbound" });
    const testRes = await bridge.testSend("u1");
    expect(testRes.delivered).toBe(false);
    if (!testRes.delivered) expect(testRes.reason).toBe("unbound");

    bridge.saveConfig("u1", { corpId: CORP_ID, agentId: 1, secret: "s", token: TOKEN, encodingAesKey: AES_KEY, allowUser: "lathan", enabled: false });
    expect(await bridge.pushToWechat("u1", "hi")).toEqual({ delivered: false, reason: "disabled" });
    expect(bridge.status("u1")).toMatchObject({ bound: true, state: "disabled" });
  });
});
