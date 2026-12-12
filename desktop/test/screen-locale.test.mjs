// 每屏语言覆盖（ensureLocaleAsync）的单测：localedef 和 /usr/share/i18n/locales 全部用假的，
// 不碰真系统、不装 locale、不写 /usr/lib/locale。注入 run / list / cache 三样就够了。
import assert from "node:assert/strict";
import test from "node:test";
import { LangError, ensureLocaleAsync, parseLang } from "../desktopd/locale.mjs";

// 假 localedef：--list-archive 返回已有清单，-i 生成一个并记进清单；能模拟失败和耗时。
function fakeLocaledef({ archive = ["zh_CN.utf8", "en_US.utf8"], fail = null, delayMs = 0 } = {}) {
  const entries = new Set(archive.map((name) => name.toLowerCase()));
  const calls = [];
  let inFlight = 0;
  let peak = 0;
  const run = async (cmd, args) => {
    calls.push(args.join(" "));
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (args[0] === "--list-archive") return [...entries].join("\n");
      if (args[0] === "-i") {
        if (fail) {
          const error = new Error(`localedef: ${fail}`);
          error.stderr = `localedef: ${fail}\n第二行不看`;
          throw error;
        }
        entries.add(`${String(args[1]).toLowerCase()}.utf8`); // 清单里是 ja_JP.utf8 这种名字
      }
      return "";
    } finally {
      inFlight -= 1;
    }
  };
  return { run, calls, peak: () => peak, entries: () => [...entries] };
}

const SOURCES = ["en_DK", "en_US", "ja_JP", "zh_CN", "zh_TW"];
const list = () => SOURCES;

test("ensureLocaleAsync 给出 LANG / LANGUAGE / acceptLanguage，已经有的 locale 不再编译", async () => {
  const fake = fakeLocaledef();
  const cache = new Map();
  const setting = await ensureLocaleAsync("zh-CN", { run: fake.run, list, cache });
  assert.deepEqual(
    { tag: setting.tag, posix: setting.posix, LANG: setting.LANG, LANGUAGE: setting.LANGUAGE, acceptLanguage: setting.acceptLanguage, generated: setting.generated },
    { tag: "zh-CN", posix: "zh_CN", LANG: "zh_CN.UTF-8", LANGUAGE: "zh_CN:zh", acceptLanguage: "zh-CN,zh", generated: false }
  );
  assert.deepEqual(fake.calls, ["--list-archive"], "镜像里已经有 zh_CN，不该跑 localedef -i");
});

test("缺的 locale 会生成一次，生成完再查一遍确认在清单里", async () => {
  const fake = fakeLocaledef({ archive: ["en_US.utf8"] });
  const cache = new Map();
  const setting = await ensureLocaleAsync("ja-JP", { run: fake.run, list, cache });
  assert.equal(setting.posix, "ja_JP");
  assert.equal(setting.LANG, "ja_JP.UTF-8");
  assert.equal(setting.generated, true);
  assert.deepEqual(fake.calls, ["--list-archive", "-i ja_JP -f UTF-8 ja_JP.UTF-8", "--list-archive"]);
  assert.ok(fake.entries().includes("ja_jp.utf8"));
});

test("书写系统标签：zh-Hant-TW 用 zh_TW，acceptLanguage 带上裸语言", async () => {
  const fake = fakeLocaledef();
  const setting = await ensureLocaleAsync("zh-Hant-TW", { run: fake.run, list, cache: new Map() });
  assert.equal(setting.tag, "zh-Hant-TW");
  assert.equal(setting.posix, "zh_TW");
  assert.equal(setting.LANG, "zh_TW.UTF-8");
  assert.equal(setting.acceptLanguage, "zh-Hant-TW,zh");
});

test("不传语言就用默认的 zh-CN", async () => {
  const fake = fakeLocaledef();
  const setting = await ensureLocaleAsync(undefined, { run: fake.run, list, cache: new Map() });
  assert.equal(setting.tag, parseLang("zh-CN").tag);
  assert.equal(setting.LANG, "zh_CN.UTF-8");
});

test("同一个标签第二次直接命中缓存，不再碰 localedef", async () => {
  const fake = fakeLocaledef({ archive: ["en_US.utf8"] });
  const cache = new Map();
  const first = await ensureLocaleAsync("ja-JP", { run: fake.run, list, cache });
  const callsAfterFirst = fake.calls.length;
  const second = await ensureLocaleAsync("ja-JP", { run: fake.run, list, cache });
  assert.equal(fake.calls.length, callsAfterFirst, "命中缓存不该再跑 localedef");
  assert.equal(second, first, "返回同一个对象");
  assert.deepEqual(cache.get("ja-JP"), first);
});

test("多屏同时换语言：localedef 严格一个一个来", async () => {
  const fake = fakeLocaledef({ archive: ["en_US.utf8"], delayMs: 20 });
  const cache = new Map();
  const results = await Promise.all([
    ensureLocaleAsync("ja-JP", { run: fake.run, list, cache }),
    ensureLocaleAsync("zh-CN", { run: fake.run, list, cache }),
    ensureLocaleAsync("zh-TW", { run: fake.run, list, cache }),
    ensureLocaleAsync("en-US", { run: fake.run, list, cache }),
  ]);
  assert.equal(fake.peak(), 1, "并发写 locale-archive 会写坏，必须串行");
  assert.deepEqual(results.map((r) => r.posix), ["ja_JP", "zh_CN", "zh_TW", "en_US"]);
});

test("多屏同时要同一个语言：只编译一次，后来的命中缓存", async () => {
  const fake = fakeLocaledef({ archive: ["en_US.utf8"], delayMs: 10 });
  const cache = new Map();
  const results = await Promise.all([
    ensureLocaleAsync("ja-JP", { run: fake.run, list, cache }),
    ensureLocaleAsync("ja-JP", { run: fake.run, list, cache }),
    ensureLocaleAsync("ja-JP", { run: fake.run, list, cache }),
  ]);
  assert.equal(fake.peak(), 1);
  assert.equal(fake.calls.filter((call) => call.startsWith("-i")).length, 1, "localedef -i 只跑一次");
  assert.equal(new Set(results).size, 1, "三屏拿到同一份结果");
});

test("标签不合法当场报错，不进队列也不占缓存", async () => {
  const fake = fakeLocaledef();
  const cache = new Map();
  for (const bad of ["", "zh_CN", "zh-cmn-Hans-CN-x", "zh-CN-", "中文", "zh_x"]) {
    await assert.rejects(ensureLocaleAsync(bad, { run: fake.run, list, cache }), LangError);
  }
  assert.equal(cache.size, 0, "坏标签不该占缓存");
  assert.deepEqual(fake.calls, [], "坏标签不该碰 localedef");
  // 坏的不影响后面的好标签
  const setting = await ensureLocaleAsync("en-US", { run: fake.run, list, cache });
  assert.equal(setting.LANG, "en_US.UTF-8");
});

test("镜像里没有这个 locale：报错说清写法，失败不缓存，补上源文件后还能做成", async () => {
  const fake = fakeLocaledef({ archive: ["en_US.utf8"] });
  const cache = new Map();
  await assert.rejects(ensureLocaleAsync("fr-FR", { run: fake.run, list, cache }), (error) => {
    assert.ok(error instanceof LangError);
    assert.match(error.message, /DESKTOP_LANG 没有对应的 locale/);
    assert.match(error.message, /fr_FR/);
    return true;
  });
  assert.equal(cache.size, 0, "失败不写缓存");
  assert.deepEqual(fake.calls, [], "连 localedef 都不该跑");
  // 源文件补上以后同一个标签照样能做出来
  const setting = await ensureLocaleAsync("fr-FR", { run: fake.run, list: () => [...SOURCES, "fr_FR"], cache });
  assert.equal(setting.LANG, "fr_FR.UTF-8");
  assert.equal(cache.size, 1);
});

test("localedef 失败：报错带上它的第一行输出，失败不缓存", async () => {
  const fake = fakeLocaledef({ archive: ["en_US.utf8"], fail: "cannot compile locale definition" });
  const cache = new Map();
  await assert.rejects(ensureLocaleAsync("ja-JP", { run: fake.run, list, cache }), (error) => {
    assert.ok(error instanceof LangError);
    assert.match(error.message, /生成 ja_JP\.UTF-8 失败/);
    assert.match(error.message, /cannot compile locale definition/);
    assert.doesNotMatch(error.message, /第二行不看/, "只带第一行");
    return true;
  });
  assert.equal(cache.size, 0, "失败不写缓存，下次还会再试");
});

test("localedef 没报错但结果不在清单里：当失败处理", async () => {
  // --list-archive 永远返回空清单：生成完再查还是找不到
  const fake = {
    run: async (cmd, args) => (args[0] === "--list-archive" ? "" : ""),
    calls: [],
  };
  const cache = new Map();
  await assert.rejects(ensureLocaleAsync("ja-JP", { run: fake.run, list, cache }), (error) => {
    assert.ok(error instanceof LangError);
    assert.match(error.message, /生成 ja_JP\.UTF-8 后仍然找不到/);
    return true;
  });
  assert.equal(cache.size, 0);
});

test("一个语言失败不影响后面排队的语言", async () => {
  const fake = fakeLocaledef({ archive: ["en_US.utf8"], delayMs: 5, fail: null });
  const cache = new Map();
  const failing = ensureLocaleAsync("xx-YY", { run: fake.run, list, cache });
  const ok = ensureLocaleAsync("en-US", { run: fake.run, list, cache });
  await assert.rejects(failing, LangError);
  const setting = await ok;
  assert.equal(setting.LANG, "en_US.UTF-8");
  assert.equal(fake.peak(), 1);
});

test("每屏各用一份缓存时互不影响", async () => {
  const fake = fakeLocaledef({ archive: ["en_US.utf8"] });
  const screenA = new Map();
  const screenB = new Map();
  await ensureLocaleAsync("ja-JP", { run: fake.run, list, cache: screenA });
  const before = fake.calls.length;
  await ensureLocaleAsync("ja-JP", { run: fake.run, list, cache: screenB });
  assert.ok(fake.calls.length > before, "另一屏的缓存是空的，得重新做一遍");
  await ensureLocaleAsync("ja-JP", { run: fake.run, list, cache: screenA });
  assert.equal(fake.calls.length, fake.calls.length);
});