import { QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  JsonValue,
  PluginContext,
  PluginExcerptEntry,
  PluginExcerptItem,
  PluginExcerptSource,
} from "@tau/plugins";
import { loadLocalApiKey } from "../src/credentials";
import { WeReadRuntime, notebookFromEntries } from "../src/runtime";
import type { ChapterHighlightReview, Metadata } from "../src/service/types";
import { WeReadSessionExpiredError } from "../src/service/errors";
import { getBookWebUrl } from "../src/service/parser";

/** 与宿主同语义的内存摘录：按 externalId 合并，缺席软删除，id 稳定 */
const lifetimes: AbortController[] = [];
function fakeContext() {
  const lifetime = new AbortController();
  lifetimes.push(lifetime);
  const store = new Map<string, JsonValue>();
  const secrets = new Map<string, string>();
  const rows = new Map<string, PluginExcerptEntry & { source: string; title: string }>();
  let nextId = 1;
  const replaced: string[] = [];
  const excerpts = {
    register: vi.fn(() => ({ dispose: () => undefined })),
    replace: vi.fn(async (source: PluginExcerptSource, items: PluginExcerptItem[]) => {
      replaced.push(source.key);
      const seen = new Set(items.map(item => item.externalId));
      for (const item of items) {
        const prev = rows.get(item.externalId);
        const ref = prev?.ref ?? {
          kind: "excerpt",
          id: nextId++,
          identity: `fixture:${item.externalId}`,
        };
        rows.set(item.externalId, {
          ref,
          externalId: item.externalId,
          quote: item.quote,
          note: item.note ?? "",
          location: item.location ?? "",
          url: item.url ?? source.url ?? null,
          anchor: item.anchor ?? null,
          color: item.color ?? null,
          time: item.time ?? null,
          deleted: false,
          source: source.key,
          title: source.title,
        });
      }
      for (const row of rows.values())
        if (row.source === source.key && !seen.has(row.externalId)) row.deleted = true;
      return { inserted: 0, updated: 0, deleted: 0 };
    }),
    patch: vi.fn(),
    sources: vi.fn(async () => {
      const map = new Map<string, { key: string; title: string; count: number }>();
      for (const row of rows.values()) {
        const item = map.get(row.source) ?? { key: row.source, title: row.title, count: 0 };
        if (!row.deleted) item.count += 1;
        map.set(row.source, item);
      }
      return [...map.values()];
    }),
    items: vi.fn(async (key: string) => [...rows.values()].filter(row => row.source === key)),
  };
  const context = {
    pluginId: "weread",
    workspaceId: "w",
    signal: lifetime.signal,
    register: () => ({ dispose: () => undefined }),
    fetch: vi.fn(),
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: JsonValue) => void store.set(key, value),
      delete: async (key: string) => void store.delete(key),
      compareAndDelete: async (key: string, expected: JsonValue) => {
        if (JSON.stringify(store.get(key)) !== JSON.stringify(expected)) return false;
        return store.delete(key);
      },
    },
    secrets: {
      get: async (key: string) => secrets.get(key),
      set: async (key: string, value: string) => void secrets.set(key, value),
      delete: async (key: string) => void secrets.delete(key),
    },
    excerpts,
  } as unknown as PluginContext;
  return { context, store, secrets, rows, replaced, excerpts, lifetime };
}

afterEach(() => {
  for (const lifetime of lifetimes.splice(0)) lifetime.abort();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const meta = (bookId: string, extra: Partial<Metadata> = {}): Metadata => ({
  bookId,
  title: `书${bookId}`,
  author: "",
  cover: "",
  bookType: 0,
  publishTime: "",
  noteCount: 1,
  reviewCount: 0,
  lastReadDate: "",
  ...extra,
});

const chapter = (bookmarkId: string, text: string): ChapterHighlightReview => ({
  chapterUid: 3,
  chapterIdx: 1,
  chapterTitle: "第一章",
  level: 1,
  isMPChapter: 0,
  highlights: [
    {
      bookmarkId,
      created: 1_700_000_000,
      createTime: "",
      chapterUid: 3,
      chapterIdx: 1,
      chapterTitle: "第一章",
      markText: text,
      style: 0,
      colorStyle: 2,
      range: "1-5",
    },
  ],
});

const notes = (chapters: ChapterHighlightReview[]) => ({
  chapterHighlights: chapters,
  bookReview: { chapterReviews: [], bookReviews: [] },
});

let fake: ReturnType<typeof fakeContext>;
let runtime: WeReadRuntime;

beforeEach(async () => {
  fake = fakeContext();
  fake.store.set("apiKey", "key");
  runtime = new WeReadRuntime(fake.context);
  vi.spyOn(runtime.client, "validateSession").mockResolvedValue();
  vi.spyOn(runtime, "sync").mockResolvedValueOnce(null);
  await runtime.load();
});

describe("WeReadRuntime", () => {
  const emptyMetadata = {
    metadataList: [],
    presentBookIds: [],
    failedBookIds: [],
    bookArchiveInfo: {},
    removedBookIds: [],
    requested: 0,
    noteFingerprints: {},
  };
  const foregroundRuntime = async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
    const context = fakeContext();
    context.store.set("apiKey", "key");
    const value = new WeReadRuntime(context.context);
    vi.spyOn(value.client, "validateSession").mockResolvedValue();
    const sync = vi.spyOn(value, "sync").mockResolvedValueOnce(null);
    await value.load();
    sync.mockClear();
    const metadata = vi.spyOn(value.client, "syncMetadata").mockResolvedValue(emptyMetadata);
    return { value, context, metadata, sync };
  };
  const resume = () => window.dispatchEvent(new Event("tau:app-foreground"));

  it("通用前台信号防抖后静默增量同步，持续前台不定时拉取", async () => {
    const { value, metadata, sync } = await foregroundRuntime();
    value.queryClient.setQueryData(["book", "A", "valid"], { cached: true });
    resume();
    resume();
    resume();
    await vi.advanceTimersByTimeAsync(799);
    expect(metadata).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(metadata).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledWith({ silent: true });
    expect(metadata.mock.calls[0][1]?.full).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(metadata).toHaveBeenCalledTimes(1);
    expect(value.getState().lastOutcome).toEqual({ total: 0, updated: 0, failed: 0 });
    expect(value.queryClient.getQueryState(["book", "A", "valid"])?.isInvalidated).toBe(true);
  });

  it("旧书架连续前台刷新只更新本机时间，重开和远端刷新都不回写整份书架", async () => {
    // 旧版每次回到前台都会为同一份书架产生两条接近 1 MB 的增量。
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
    const local = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => local.get(key) ?? null,
      setItem: (key: string, value: string) => local.set(key, value),
    });
    const f = fakeContext();
    const book = meta("A", { synckeys: { progress: 5, reviews: 0 } });
    const original = { version: 1, books: [toJsonMeta(book)], lastSyncedAt: 42 };
    f.store.set("shelf", original);
    const current = new WeReadRuntime(f.context);
    await current.load();
    expect(current.getState().lastSyncedAt).toBe(42);
    vi.spyOn(current.client, "validateSession").mockResolvedValue();
    await current.saveApiKey("key");
    const request = vi.spyOn(current.client, "syncMetadata").mockResolvedValue({
      ...emptyMetadata,
      metadataList: [meta("A", { archiveName: undefined, synckeys: { reviews: 0, progress: 5 } })],
      presentBookIds: ["A"],
    });
    const writes = vi.spyOn(f.context.storage, "set");
    for (let i = 0; i < 2; i++) {
      resume();
      await vi.advanceTimersByTimeAsync(800);
      expect(current.getState().lastSyncedAt).toBe(Date.now());
    }
    const last = Date.now();
    expect(request).toHaveBeenCalledTimes(2);
    expect(writes).not.toHaveBeenCalled();
    expect(f.store.get("shelf")).toEqual(original);
    f.store.set("shelf", { ...original, books: [toJsonMeta(meta("R"))], lastSyncedAt: 99 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(current.getState().books[0].bookId).toBe("R");
    expect(current.getState().lastSyncedAt).toBe(last);
    await current.saveApiKey("");
    f.lifetime.abort();
    const reopened = new WeReadRuntime({ ...f.context, signal: fakeContext().context.signal });
    await reopened.load();
    expect(reopened.getState().lastSyncedAt).toBe(last);
    const other = new WeReadRuntime({ ...fakeContext().context, workspaceId: "other" });
    await other.load();
    expect(other.getState().lastSyncedAt).toBeNull();
    expect(writes).not.toHaveBeenCalled();
  });

  it("书架变化才保存，笔记阶段中断仍保留已拉取的详情并可重试", async () => {
    const book = meta("A");
    vi.spyOn(runtime.client, "syncMetadata").mockResolvedValue({
      ...emptyMetadata,
      metadataList: [book],
      presentBookIds: ["A"],
    });
    const writes = vi.spyOn(fake.context.storage, "set");
    fake.excerpts.sources.mockRejectedValueOnce(new Error("中断"));
    await expect(runtime.sync()).rejects.toThrow("中断");
    expect(fake.store.get("shelf")).toEqual({ version: 1, books: [book] });
    expect(runtime.getState().lastSyncedAt).toBeNull();
    await runtime.sync();
    expect(writes).toHaveBeenCalledTimes(1);
    expect(runtime.getState().lastSyncedAt).toBeGreaterThan(0);
  });

  it("自动同步失败会释放在途状态，下次恢复可以重试且不产生未处理拒绝", async () => {
    const { value, metadata } = await foregroundRuntime();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    metadata.mockRejectedValueOnce(new Error("离线"));
    resume();
    await vi.advanceTimersByTimeAsync(800);
    expect(value.getState().syncing).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    resume();
    await vi.advanceTimersByTimeAsync(800);
    expect(metadata).toHaveBeenCalledTimes(2);
    expect(value.getState().lastOutcome).toEqual({ total: 0, updated: 0, failed: 0 });
  });

  it("手动与自动共享在途 Promise，恢复期间多次请求只追加一轮", async () => {
    const { value, metadata } = await foregroundRuntime();
    let finish!: (value: typeof emptyMetadata) => void;
    metadata.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve;
        })
    );
    const first = value.sync();
    const second = value.sync();
    expect(second).toBe(first);
    await vi.advanceTimersByTimeAsync(0);
    resume();
    resume();
    await vi.advanceTimersByTimeAsync(800);
    expect(metadata).toHaveBeenCalledTimes(1);
    finish(emptyMetadata);
    await first;
    await vi.advanceTimersByTimeAsync(0);
    expect(metadata).toHaveBeenCalledTimes(2);
    expect(value.getState().syncing).toBe(false);
  });

  it("后台加载等回到前台再同步，已开始的同步切走后仍保存结果", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
    const context = fakeContext();
    context.store.set("apiKey", "key");
    const value = new WeReadRuntime(context.context);
    vi.spyOn(value.client, "validateSession").mockResolvedValue();
    let finish!: (value: typeof emptyMetadata) => void;
    const metadata = vi.spyOn(value.client, "syncMetadata").mockImplementation(
      () => new Promise(resolve => { finish = resolve; })
    );
    window.dispatchEvent(new Event("tau:app-background"));
    await value.load();
    expect(metadata).not.toHaveBeenCalled();
    resume();
    await vi.advanceTimersByTimeAsync(1000);
    expect(value.getState().syncing).toBe(true);
    window.dispatchEvent(new Event("tau:app-background"));
    finish(emptyMetadata);
    await vi.advanceTimersByTimeAsync(0);
    expect(value.getState().lastOutcome).toEqual({ total: 0, updated: 0, failed: 0 });
    expect(metadata).toHaveBeenCalledOnce();
  });

  it("离开前台或停用会清掉防抖与监听，不启动迟到同步", async () => {
    const { context, metadata } = await foregroundRuntime();
    resume();
    window.dispatchEvent(new Event("tau:app-background"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(metadata).not.toHaveBeenCalled();
    resume();
    context.lifetime.abort();
    await vi.advanceTimersByTimeAsync(1000);
    resume();
    await vi.advanceTimersByTimeAsync(1000);
    expect(metadata).not.toHaveBeenCalled();
  });

  it("停用时正在等待已有同步的恢复请求不会补跑", async () => {
    const { value, context, metadata } = await foregroundRuntime();
    let finish!: (value: typeof emptyMetadata) => void;
    metadata.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve;
        })
    );
    const first = value.sync();
    const rejected = expect(first).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    resume();
    await vi.advanceTimersByTimeAsync(800);
    context.lifetime.abort();
    finish(emptyMetadata);
    await rejected;
    await vi.advanceTimersByTimeAsync(1000);
    expect(metadata).toHaveBeenCalledTimes(1);
    expect(context.store.has("shelf")).toBe(false);
  });
  it("首次迁移补拉会话失效时，不把远端仍存在的书下架", async () => {
    await fake.excerpts.replace({ key: "A", title: "旧书" }, [
      { externalId: "A:bm1", quote: "已有划线" },
    ]);
    fake.excerpts.replace.mockClear();
    vi.spyOn(runtime.client, "getShelfData").mockResolvedValue({
      books: [],
      archives: [],
      bookArchiveMap: new Map(),
    });
    vi.spyOn(runtime.client, "getNotebookSummaries").mockResolvedValue([
      {
        bookId: "A",
        book: { title: "旧书", author: "作者", cover: "" },
        sort: 1,
        noteCount: 1,
        reviewCount: 0,
        bookmarkCount: 0,
      },
    ]);
    vi.spyOn(runtime.client, "getBookDetail").mockRejectedValue(new WeReadSessionExpiredError());
    vi.spyOn(runtime.client, "getBookProgress").mockResolvedValue(null);
    await runtime.sync();
    expect(fake.excerpts.replace).not.toHaveBeenCalled();
    expect(fake.rows.get("A:bm1")?.deleted).toBe(false);
  });

  it("私有书架为空时仍可从正式摘录离线恢复书籍与定位", async () => {
    await runtime.saveApiKey("");
    await fake.excerpts.replace({ key: "A", title: "保留的书" }, [
      {
        externalId: "A:bm1",
        quote: "原文",
        location: "第一章",
        anchor: { chapterUid: 3, chapterIdx: 1, range: "1-5" },
      },
    ]);
    const fetch = vi.spyOn(runtime.client, "fetchNotebookDetail");
    const detail = await runtime.loadBook("A");
    expect(detail?.notebook.metaData.title).toBe("保留的书");
    expect(detail?.notebook.chapterHighlights[0].highlights?.[0].bookmarkId).toBe("bm1");
    expect(detail?.entries[0].ref.id).toBe(fake.rows.get("A:bm1")?.ref.id);
    expect(fetch).not.toHaveBeenCalled();
    expect(await runtime.loadBook("missing")).toBeNull();
  });

  it("部分详情失败只保留失败书籍，真正不在远端的来源仍下架", async () => {
    for (const id of ["A", "B", "C"])
      await fake.excerpts.replace({ key: id, title: id }, [{ externalId: `${id}:bm1`, quote: id }]);
    vi.spyOn(runtime.client, "syncMetadata").mockResolvedValue({
      metadataList: [meta("A")],
      presentBookIds: ["A", "B"],
      failedBookIds: ["B"],
      bookArchiveInfo: {},
      removedBookIds: [],
      requested: 2,
      noteFingerprints: { A: { sort: 1, count: 1 }, B: { sort: 1, count: 1 } },
    });
    vi.spyOn(runtime.client, "fetchNotes").mockResolvedValue(notes([chapter("bm1", "A")]));
    await runtime.sync();
    expect(fake.rows.get("A:bm1")?.deleted).toBe(false);
    expect(fake.rows.get("B:bm1")?.deleted).toBe(false);
    expect(fake.rows.get("C:bm1")?.deleted).toBe(true);
  });
  it("同步：写入元数据缓存；指纹变化的书按书写摘录，来源带书名与网页链接", async () => {
    vi.spyOn(runtime.client, "syncMetadata").mockResolvedValue({
      metadataList: [meta("A"), meta("B")],
      presentBookIds: ["A", "B"],
      failedBookIds: [],
      bookArchiveInfo: {},
      removedBookIds: [],
      requested: 2,
      noteFingerprints: { A: { sort: 10, count: 1 } },
    });
    vi.spyOn(runtime.client, "fetchNotes").mockResolvedValue(notes([chapter("bm1", "甲")]));
    expect(await runtime.sync()).toEqual({ total: 2, updated: 2, failed: 0 });
    expect(fake.excerpts.replace).toHaveBeenCalledWith(
      { key: "A", title: "书A", url: getBookWebUrl("A") },
      [expect.objectContaining({ externalId: "A:bm1", quote: "甲", location: "第一章" })]
    );
    expect(runtime.getState().books.map(book => book.bookId)).toEqual(["A", "B"]);
    expect(runtime.getState().books[0].synckeys).toMatchObject({ highlights: 10, reviews: 1 });
    expect((fake.store.get("shelf") as { books: unknown[] }).books).toHaveLength(2);
  });

  it("拉取笔记期间打开单书，保存新指纹时保留最新详情", async () => {
    const book = meta("A");
    vi.spyOn(runtime.client, "syncMetadata").mockResolvedValue({
      ...emptyMetadata,
      metadataList: [book],
      presentBookIds: ["A"],
      noteFingerprints: { A: { sort: 11, count: 1 } },
    });
    vi.spyOn(runtime.client, "fetchNotebookDetail").mockResolvedValue({
      metaData: meta("A", { title: "更新的书名" }),
      ...notes([]),
    });
    vi.spyOn(runtime.client, "fetchNotes").mockImplementation(async () => {
      await runtime.loadBook("A");
      return notes([chapter("bm1", "甲")]);
    });
    await runtime.sync();
    expect(fake.store.get("shelf")).toMatchObject({
      books: [{ title: "更新的书名", synckeys: { highlights: 11, reviews: 1 } }],
    });
  });

  it("拉回为空而 Tau 已有摘录时视为限流：不清空、不记指纹", async () => {
    await fake.excerpts.replace({ key: "A", title: "书A" }, [{ externalId: "A:bm1", quote: "甲" }]);
    fake.excerpts.replace.mockClear();
    vi.spyOn(runtime.client, "syncMetadata").mockResolvedValue({
      metadataList: [meta("A")],
      presentBookIds: ["A"],
      failedBookIds: [],
      bookArchiveInfo: {},
      removedBookIds: [],
      requested: 1,
      noteFingerprints: { A: { sort: 20, count: 1 } },
    });
    vi.spyOn(runtime.client, "fetchNotes").mockResolvedValue(notes([]));
    await runtime.sync();
    expect(fake.excerpts.replace).not.toHaveBeenCalled();
    expect(runtime.getState().books[0].synckeys?.highlights).toBeUndefined();
  });

  it("书从账号消失、或已无笔记：摘录整本下架（软删除），id 保留供引用", async () => {
    await fake.excerpts.replace({ key: "A", title: "书A" }, [{ externalId: "A:bm1", quote: "甲" }]);
    await fake.excerpts.replace({ key: "B", title: "书B" }, [{ externalId: "B:bm1", quote: "乙" }]);
    const ids = [...fake.rows.values()].map(row => row.ref.id);
    vi.spyOn(runtime.client, "syncMetadata").mockResolvedValue({
      metadataList: [meta("A")],
      presentBookIds: ["A"],
      failedBookIds: [],
      bookArchiveInfo: {},
      removedBookIds: ["B"],
      requested: 1,
      noteFingerprints: {},
    });
    await runtime.sync();
    expect([...fake.rows.values()].map(row => [row.ref.id, row.deleted])).toEqual([
      [ids[0], true],
      [ids[1], true],
    ]);
  });

  it("未连接时单书页从摘录还原笔记，划线与只有想法的条目都归位", async () => {
    await runtime.saveApiKey("");
    await fake.excerpts.replace({ key: "A", title: "书A" }, [
      {
        externalId: "A:bm1",
        quote: "甲",
        note: "想法",
        location: "第一章",
        anchor: { chapterUid: 3, chapterIdx: 1, chapterTitle: "第一章", range: "1-5" },
      },
      {
        externalId: "A:review:r1",
        quote: "摘",
        note: "只有想法",
        location: "第一章",
        anchor: { chapterUid: 3, chapterIdx: 1, chapterTitle: "第一章", range: "6-9" },
      },
    ]);
    const restored = notebookFromEntries(meta("A"), await fake.excerpts.items("A"));
    expect(restored.chapterHighlights).toHaveLength(1);
    expect(restored.chapterHighlights[0].highlights?.[0]).toMatchObject({
      bookmarkId: "bm1",
      markText: "甲",
      reviewContent: "想法",
    });
    expect(restored.chapterHighlights[0].chapterReviews?.[0]).toMatchObject({
      reviewId: "r1",
      abstract: "摘",
      content: "只有想法",
    });
  });

  it("单书已连接：拉最新详情写回摘录与元数据，返回带 Tau 地址的条目", async () => {
    runtime["state"] = { ...runtime.getState(), books: [meta("A")] };
    vi.spyOn(runtime.client, "fetchNotebookDetail").mockResolvedValue({
      metaData: meta("A", { title: "新书名" }),
      ...notes([chapter("bm1", "甲")]),
    });
    const detail = await runtime.loadBook("A");
    expect(detail?.fresh).toBe(true);
    expect(detail?.entries.map(entry => entry.externalId)).toEqual(["A:bm1"]);
    expect(runtime.getState().books[0].title).toBe("新书名");
    expect(fake.replaced).toContain("A");
  });

  it("书架补齐后使已缓存的空单书查询失效", async () => {
    runtime.queryClient.setQueryData(["book", "A", "valid"], null);
    vi.spyOn(runtime.client, "syncMetadata").mockResolvedValue({
      metadataList: [meta("A")],
      presentBookIds: ["A"],
      failedBookIds: [],
      bookArchiveInfo: {},
      removedBookIds: [],
      requested: 1,
      noteFingerprints: {},
    });
    await runtime.sync();
    expect(runtime.queryClient.getQueryState(["book", "A", "valid"])?.isInvalidated).toBe(true);
  });

  it("偏好与 Key 落在插件存储；非法偏好回落默认值", async () => {
    runtime.setPrefs({ layout: "list" });
    await Promise.resolve();
    expect(fake.store.get("prefs")).toEqual({ layout: "list", sort: "last", tocOpen: true });
    fake.store.set("prefs", { layout: "x", sort: 3 });
    const next = new WeReadRuntime(fake.context);
    vi.spyOn(next.client, "validateSession").mockResolvedValue();
    vi.spyOn(next, "sync").mockResolvedValue(null);
    await next.load();
    expect(next.getState().prefs).toEqual({ layout: "cover", sort: "last", tocOpen: true });
    expect(next.getState().apiKey).toBe("key");
    expect(next.getState().connection).toBe("valid");
  });
});

describe("旧凭据迁移", () => {
  it("安全存储失败及并发替换均保留旧值，重试不覆盖已有本机凭据", async () => {
    const value = fakeContext();
    value.store.set("apiKey", "legacy");
    const write = vi.spyOn(value.context.secrets, "set").mockRejectedValueOnce(new Error("locked"));
    await expect(loadLocalApiKey(value.context)).rejects.toThrow("locked");
    expect(value.store.get("apiKey")).toBe("legacy");
    write.mockRestore();
    const remove = value.context.storage.compareAndDelete!;
    vi.spyOn(
      value.context.storage as Required<PluginContext["storage"]>,
      "compareAndDelete"
    ).mockImplementationOnce(async (key, expected) => {
      value.store.set(key, "newer");
      return remove(key, expected);
    });
    await expect(loadLocalApiKey(value.context)).rejects.toThrow("变化");
    expect(value.store.get("apiKey")).toBe("newer");
    expect(value.secrets.get("apiKey")).toBe("legacy");
    expect(await loadLocalApiKey(value.context)).toBe("legacy");
    expect(value.store.has("apiKey")).toBe(false);
    expect([...value.secrets.values()].sort()).toEqual(["legacy", "newer"]);
  });

  it("旧宿主缺条件删除能力时保留原值和本机副本，显式断开也不被旧值重新登录", async () => {
    const value = fakeContext();
    value.store.set("apiKey", "legacy");
    value.secrets.set("apiKey", "");
    delete value.context.storage.compareAndDelete;
    await expect(loadLocalApiKey(value.context)).rejects.toThrow("升级 Tau");
    expect(value.store.get("apiKey")).toBe("legacy");
    expect(value.secrets.get("apiKey")).toBe("");
    expect([...value.secrets.values()].sort()).toEqual(["", "legacy"]);
  });
});

it("远端书架、偏好和已打开摘录刷新只读本库，不触发外部同步", async () => {
  vi.useFakeTimers();
  const value = fakeContext();
  const current = new WeReadRuntime(value.context);
  await current.load();
  const observer = new QueryObserver(current.queryClient, {
    queryKey: ["book", "R", "none"],
    queryFn: () => current.loadBook("R"),
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => undefined);
  try {
    await vi.advanceTimersByTimeAsync(0);
    value.store.set("shelf", { version: 1, books: [toJsonMeta(meta("R"))], lastSyncedAt: 42 });
    value.store.set("prefs", { layout: "list", sort: "notes", tocOpen: false });
    await value.excerpts.replace({ key: "R", title: "远端书" }, [
      { externalId: "R:mark", quote: "远端新增" },
    ]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(current.getState()).toMatchObject({
      lastSyncedAt: 42,
      prefs: { layout: "list", sort: "notes" },
    });
    expect(observer.getCurrentResult().data?.entries.map(entry => entry.quote)).toEqual([
      "远端新增",
    ]);
    expect(value.context.fetch).not.toHaveBeenCalled();
    expect(value.store.get("shelf")).toMatchObject({ lastSyncedAt: 42 });
  } finally {
    stop();
    value.lifetime.abort();
  }
});

function toJsonMeta(value: Metadata): JsonValue {
  return JSON.parse(JSON.stringify(value));
}

it("原生先切后台再启用插件，页面可见也等回到前台再观察摘录", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  const {context, excerpts} = fakeContext();
  let foreground = false;
  Object.assign(context, {environmentChanges: {isForeground: () => foreground}});
  const value = new WeReadRuntime(context);
  await value.load();
  await vi.advanceTimersByTimeAsync(6000);
  expect(excerpts.sources).not.toHaveBeenCalled();
  foreground = true;
  window.dispatchEvent(new Event("tau:app-foreground"));
  await vi.advanceTimersByTimeAsync(0);
  expect(excerpts.sources).toHaveBeenCalled();
});
