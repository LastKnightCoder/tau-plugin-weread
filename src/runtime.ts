/**
 * 一次启用的运行时：本机 API Key 与同步书架缓存、连接状态、书架同步与单书笔记。
 *
 * 划线与想法的事实源是 Tau 摘录（context.excerpts）：同步按书 replace，书从账号消失即整本下架；
 * 插件只缓存书籍元数据与笔记指纹，未连接时单书页从摘录还原笔记。
 */

import { observePluginValue } from "@tau/plugins/storage-observer";
import { loadLocalApiKey } from "./credentials";
import { hashKey, QueryClient } from "@tanstack/react-query";
import type {
  JsonValue,
  PluginContext,
  PluginExcerptEntry,
  PluginExcerptSource,
} from "@tau/plugins";
import { WeReadClient, type NoteFingerprint } from "./service";
import type { ChapterHighlightReview, Metadata, Notebook, Review } from "./service/types";
import { getBookWebUrl } from "./service/parser";
import { expandWeReadExcerpts } from "./excerpts";
import { hasNotes, planNoteSync, preferNonEmpty, type ShelfLayout, type ShelfSort } from "./model";

export type Connection = "none" | "checking" | "valid" | "invalid";

export interface Prefs {
  layout: ShelfLayout;
  sort: ShelfSort;
  tocOpen: boolean;
}

const DEFAULT_PREFS: Prefs = { layout: "cover", sort: "last", tocOpen: true };
const LAYOUTS: ShelfLayout[] = ["cover", "list"];
const SORTS: ShelfSort[] = ["last", "progress", "minutes", "notes"];

function parsePrefs(value: JsonValue | undefined): Prefs {
  const raw = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<
    string,
    JsonValue
  >;
  return {
    layout: LAYOUTS.includes(raw.layout as ShelfLayout)
      ? (raw.layout as ShelfLayout)
      : DEFAULT_PREFS.layout,
    sort: SORTS.includes(raw.sort as ShelfSort) ? (raw.sort as ShelfSort) : DEFAULT_PREFS.sort,
    tocOpen: typeof raw.tocOpen === "boolean" ? raw.tocOpen : DEFAULT_PREFS.tocOpen,
  };
}

function parseShelf(raw: JsonValue | undefined): {
  books: Metadata[];
  lastSyncedAt: number | null;
} {
  if (raw === undefined) return { books: [], lastSyncedAt: null };
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    (raw.version !== undefined && raw.version !== 1) ||
    !Array.isArray(raw.books) ||
    raw.books.some(
      book =>
        !book || typeof book !== "object" || Array.isArray(book) || typeof book.bookId !== "string"
    )
  )
    throw new Error("书架数据格式或版本无效，原值已保留");
  return {
    books: raw.books as unknown as Metadata[],
    lastSyncedAt: typeof raw.lastSyncedAt === "number" ? raw.lastSyncedAt : null,
  };
}

export interface RuntimeState {
  apiKey: string;
  connection: Connection;
  connectionError: string;
  books: Metadata[];
  lastSyncedAt: number | null;
  loaded: boolean;
  syncing: boolean;
  progress: { completed: number; total: number } | null;
  /** 本次启用以来最近一次成功同步的结果（不落盘） */
  lastOutcome: SyncOutcome | null;
  prefs: Prefs;
}

export interface SyncOutcome {
  total: number;
  updated: number;
  failed: number;
}

export interface BookDetail {
  notebook: Notebook;
  /** 本次是否从微信读书拉到了最新笔记（否则是 Tau 中的摘录） */
  fresh: boolean;
  error: string | null;
  /** Tau 中这本书的摘录，按 externalId 找到条目地址 */
  entries: PluginExcerptEntry[];
}

const SHELF_KEY = "shelf";
const API_KEY = "apiKey";
const PREFS_KEY = "prefs";
const NOTE_SYNC_CONCURRENCY = 2;
const emptyNotes = { chapterHighlights: [], bookReview: { chapterReviews: [], bookReviews: [] } };

/** 存储只收 JSON：去掉 undefined 字段 */
const toJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;

export const sourceOf = (meta: Pick<Metadata, "bookId" | "title">) =>
  ({
    key: meta.bookId,
    title: meta.title ?? "",
    url: getBookWebUrl(meta.bookId),
  }) satisfies PluginExcerptSource;

/** 新元数据并入缓存：去掉已不在书架与笔记本里的书 */
function mergeMetadata(existing: Metadata[], metas: Metadata[], removed: Set<string>): Metadata[] {
  const map = new Map(existing.map(meta => [meta.bookId, meta]));
  for (const bookId of removed) map.delete(bookId);
  for (const meta of metas) map.set(meta.bookId, meta);
  return [...map.values()];
}

/** 未连接时从摘录还原单书笔记：划线 / 只有想法的摘录按章节归位（整书书评与无原文想法不在摘录里） */
export function notebookFromEntries(meta: Metadata, entries: PluginExcerptEntry[]): Notebook {
  const chapters = new Map<number, ChapterHighlightReview>();
  const prefix = `${meta.bookId}:`;
  for (const entry of entries) {
    if (entry.deleted || !entry.externalId.startsWith(prefix)) continue;
    const anchor = entry.anchor ?? {};
    const chapterUid = typeof anchor.chapterUid === "number" ? anchor.chapterUid : 0;
    const chapterIdx = typeof anchor.chapterIdx === "number" ? anchor.chapterIdx : 0;
    const range = typeof anchor.range === "string" ? anchor.range : "";
    let chapter = chapters.get(chapterUid);
    if (!chapter) {
      chapter = {
        chapterUid,
        chapterIdx,
        chapterTitle: entry.location,
        level: 1,
        isMPChapter: 0,
        highlights: [],
        chapterReviews: [],
      };
      chapters.set(chapterUid, chapter);
    }
    const id = entry.externalId.slice(prefix.length);
    const created = entry.time ? Math.round(entry.time / 1000) : 0;
    if (id.startsWith("review:")) {
      chapter.chapterReviews!.push({
        reviewId: id.slice("review:".length),
        chapterUid,
        created,
        createTime: "",
        content: entry.note,
        abstract: entry.quote,
        range,
        type: 1,
      } satisfies Review);
    } else {
      chapter.highlights!.push({
        bookmarkId: id,
        created,
        createTime: "",
        chapterUid,
        chapterIdx,
        chapterTitle: entry.location,
        markText: entry.quote,
        style: 0,
        colorStyle: Number(entry.color ?? 0) || 0,
        reviewContent: entry.note,
        range,
      });
    }
  }
  return {
    metaData: meta,
    chapterHighlights: [...chapters.values()].sort(
      (a, b) => (a.chapterIdx ?? 0) - (b.chapterIdx ?? 0)
    ),
    bookReview: { chapterReviews: [], bookReviews: [] },
  };
}

export class WeReadRuntime {
  readonly queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  readonly client: WeReadClient;
  private state: RuntimeState = {
    apiKey: "",
    connection: "none",
    connectionError: "",
    books: [],
    lastSyncedAt: null,
    loaded: false,
    syncing: false,
    progress: null,
    lastOutcome: null,
    prefs: DEFAULT_PREFS,
  };
  private readonly listeners = new Set<() => void>();
  private validation = 0;
  private observing = false;
  private credentialQueue: Promise<unknown> = Promise.resolve();
  private preferenceWrites = 0;
  private detailReads = 0;
  private localRevision = 0;
  private syncingTask: Promise<SyncOutcome | null> | null = null;
  private autoTimer: ReturnType<typeof setTimeout> | undefined;
  private autoRequested = false;
  private autoDraining = false;
  private foreground: boolean;

  constructor(readonly context: PluginContext) {
    this.client = new WeReadClient({ fetch: context.fetch, getApiKey: () => this.state.apiKey });
    const visible = () => {
      const source = context.environmentChanges;
      return (typeof document === "undefined" || document.visibilityState !== "hidden") &&
        (!source || !("isForeground" in source) || typeof source.isForeground !== "function" || source.isForeground());
    };
    this.foreground = visible();
    const resume = () => {
      if (!visible()) return;
      this.foreground = true;
      if (this.state.loaded) this.observeSharedState();
      if (this.state.loaded && this.state.apiKey && this.state.connection === "none") {
        void this.validate().then(valid => {
          if (valid) this.requestAutoSync();
        });
      } else this.requestAutoSync();
    };
    const background = () => {
      this.foreground = false;
      this.autoRequested = false;
      this.clearAutoTimer();
    };
    const visibility = () => {
      if (!visible()) background();
      else if (!this.foreground) resume();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", visibility);
    const dispose = () => {
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visibility);
      if (typeof window !== "undefined") {
        window.removeEventListener("tau:app-foreground", resume);
        window.removeEventListener("tau:app-background", background);
      }
      background();
      context.signal.removeEventListener("abort", dispose);
      this.queryClient.clear();
    };
    if (typeof window !== "undefined") {
      window.addEventListener("tau:app-foreground", resume);
      window.addEventListener("tau:app-background", background);
    }
    context.signal.addEventListener("abort", dispose, { once: true });
    context.register({ dispose });
  }

  getState = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private set(patch: Partial<RuntimeState>) {
    if (this.context.signal.aborted) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private get syncTimeKey() {
    return JSON.stringify([this.context.pluginId, this.context.workspaceId, "lastSyncedAt"]);
  }

  private readSyncTime(): number | null {
    try {
      const time = Number(globalThis.localStorage?.getItem(this.syncTimeKey));
      return Number.isSafeInteger(time) && time > 0 ? time : null;
    } catch {
      return null;
    }
  }

  /** 读取存储；已有 Key 时校验并后台同步一次 */
  async load(): Promise<void> {
    const [apiKey, shelf, prefs] = await Promise.all([
      this.credentials(() => loadLocalApiKey(this.context)),
      this.context.storage.get(SHELF_KEY),
      this.context.storage.get(PREFS_KEY),
    ]);
    const saved = parseShelf(shelf);
    this.set({
      apiKey: typeof apiKey === "string" ? apiKey : "",
      books: saved.books,
      lastSyncedAt: this.readSyncTime() ?? saved.lastSyncedAt,
      prefs: parsePrefs(prefs),
      loaded: true,
    });
    if (this.foreground) this.observeSharedState();
    if (this.foreground && this.state.apiKey && (await this.validate()) && this.canAutoSync())
      void this.sync({ silent: true }).catch(error => {
        if (!this.context.signal.aborted) console.error("[weread] 后台同步失败", error);
      });
  }

  /** 校验当前 Key；并发时以最后一次为准 */
  async validate(): Promise<boolean> {
    const run = ++this.validation;
    if (!this.state.apiKey) {
      this.set({ connection: "none", connectionError: "" });
      return false;
    }
    this.set({ connection: "checking", connectionError: "" });
    try {
      await this.client.validateSession();
      if (run === this.validation) this.set({ connection: "valid" });
      return run === this.validation;
    } catch (error) {
      if (run === this.validation)
        this.set({
          connection: "invalid",
          connectionError: error instanceof Error ? error.message : "微信读书 API Key 校验失败",
        });
      return false;
    }
  }

  /** 保存 Key 并校验；空串即断开 */
  async saveApiKey(value: string): Promise<boolean> {
    const apiKey = value.trim();
    if (/[\r\n]/.test(apiKey)) throw new Error("API Key 格式无效");
    await this.credentials(() => this.context.secrets.set(API_KEY, apiKey));
    this.set({ apiKey });
    this.queryClient.removeQueries({ queryKey: ["book"] });
    return this.validate();
  }

  /** 偏好先更新界面再保存；保存失败只记日志，下次启用回到上次保存的值 */
  setPrefs(patch: Partial<Prefs>) {
    this.localRevision++;
    const prefs = { ...this.state.prefs, ...patch };
    this.set({ prefs });
    this.preferenceWrites++;
    void this.context.storage
      .set(PREFS_KEY, toJson(prefs))
      .catch(error => console.error("[weread] 保存偏好失败", error))
      .finally(() => {
        this.preferenceWrites--;
      });
  }

  private credentials<T>(run: () => Promise<T>): Promise<T> {
    const task = this.credentialQueue.then(run);
    this.credentialQueue = task.catch(() => undefined);
    return task;
  }

  private observeSharedState() {
    if (this.observing) return;
    this.observing = true;
    this.context.register(
      observePluginValue(
        this.context,
        async () => {
          if (
            this.state.syncing ||
            this.preferenceWrites ||
            this.detailReads ||
            this.queryClient.isFetching()
          )
            throw new Error("等待本机操作完成");
          const revision = this.localRevision;
          await this.credentials(() => loadLocalApiKey(this.context));
          const [shelf, prefs, sources] = await Promise.all([
            this.context.storage.get(SHELF_KEY),
            this.context.storage.get(PREFS_KEY),
            this.context.excerpts.sources(),
          ]);
          const active = this.queryClient
            .getQueryCache()
            .findAll({ queryKey: ["book"], type: "active" });
          const details = await Promise.all(
            active.map(async query => ({
              key: query.queryKey,
              entries: await this.context.excerpts.items(String(query.queryKey[1])),
            }))
          );
          return { shelf, prefs, sources, details, revision };
        },
        async snapshot => {
          if (snapshot.revision !== this.localRevision) throw new Error("本机状态已变化");
          if (
            this.state.syncing ||
            this.preferenceWrites ||
            this.detailReads ||
            this.queryClient.isFetching()
          )
            throw new Error("等待本机操作完成");
          const saved = parseShelf(snapshot.shelf);
          this.set({
            books: saved.books,
            lastSyncedAt: this.state.lastSyncedAt ?? saved.lastSyncedAt,
            prefs: parsePrefs(snapshot.prefs),
          });
          for (const detail of snapshot.details) {
            const id = String(detail.key[1]);
            const meta = this.state.books.find(book => book.bookId === id);
            const source = snapshot.sources.find(item => item.key === id);
            const fallback = source
              ? {
                  bookId: id,
                  title: source.title,
                  author: "",
                  cover: "",
                  bookType: 0,
                  publishTime: "",
                  lastReadDate: "",
                  noteCount: source.count,
                  reviewCount: 0,
                }
              : null;
            const book = meta ?? fallback;
            this.queryClient.setQueryData(
              detail.key,
              book
                ? ({
                    notebook: notebookFromEntries(book, detail.entries),
                    entries: detail.entries,
                    fresh: false,
                    error: null,
                  } satisfies BookDetail)
                : null
            );
          }
        }
      )
    );
  }

  private async saveShelf(books: Metadata[]): Promise<Metadata[]> {
    const current = this.state.books;
    // 跨端 JSON 的字段顺序可能不同，未定义的可选字段也不会落盘。
    if (
      books.length === current.length &&
      books.every((book, i) => book === current[i] || hashKey([book]) === hashKey([current[i]]))
    )
      return current;
    this.localRevision++;
    await this.context.storage.set(SHELF_KEY, toJson({ version: 1, books }));
    this.set({ books });
    // 已打开的缺失书籍页面不能在元数据到达后继续缓存空结果。
    void this.queryClient.invalidateQueries({
      predicate: query =>
        query.queryKey[0] === "book" &&
        query.state.data === null &&
        query.state.fetchStatus === "idle" &&
        books.some(book => book.bookId === query.queryKey[1]),
    });
    return books;
  }

  private clearAutoTimer() {
    if (this.autoTimer !== undefined) clearTimeout(this.autoTimer);
    this.autoTimer = undefined;
  }

  private canAutoSync() {
    return (
      !this.context.signal.aborted &&
      this.foreground &&
      this.state.loaded &&
      this.state.connection === "valid"
    );
  }

  private requestAutoSync() {
    if (!this.canAutoSync()) return;
    this.autoRequested = true;
    this.clearAutoTimer();
    this.autoTimer = setTimeout(() => {
      this.autoTimer = undefined;
      void this.drainAutoSync();
    }, 800);
  }

  private async drainAutoSync() {
    if (this.autoDraining || !this.canAutoSync()) return;
    this.autoDraining = true;
    try {
      while (this.autoRequested && this.canAutoSync() && this.autoTimer === undefined) {
        if (this.syncingTask) {
          await this.syncingTask.catch(() => undefined);
          continue;
        }
        this.autoRequested = false;
        try {
          await this.sync({ silent: true });
        } catch (error) {
          if (!this.context.signal.aborted) console.error("[weread] 自动同步失败", error);
        }
      }
    } finally {
      this.autoDraining = false;
    }
  }

  /**
   * 同步书架（默认增量：只对新书和最近读过 / 新记笔记的书补拉详情）；full = 全部重拉。
   * 再对笔记指纹变化的书拉划线与想法，按书写入摘录。同一时刻只跑一轮。
   */
  sync(options: { silent?: boolean; full?: boolean } = {}): Promise<SyncOutcome | null> {
    if (this.syncingTask) return this.syncingTask;
    if (this.state.connection !== "valid" || this.context.signal.aborted)
      return Promise.resolve(null);
    const task = Promise.resolve()
      .then(() => this.performSync(options))
      .finally(() => {
        if (this.syncingTask === task) this.syncingTask = null;
      });
    this.syncingTask = task;
    return task;
  }

  private async performSync({
    silent = false,
    full = false,
  }: {
    silent?: boolean;
    full?: boolean;
  }): Promise<SyncOutcome> {
    this.context.signal.throwIfAborted();
    this.set({ syncing: true, progress: silent ? null : { completed: 0, total: 0 } });
    const onProgress = silent
      ? undefined
      : (progress: { completed: number; total: number }) => this.set({ progress });
    try {
      const cached = this.state.books;
      const result = await this.client.syncMetadata(cached, { full, onProgress });
      this.context.signal.throwIfAborted();
      if (result.metadataList.length === 0 && cached.length > 0)
        throw new Error("没有获取到任何书籍信息");
      const removed = new Set(result.removedBookIds);
      // 详情补拉最耗请求，先落盘，笔记阶段中断也不必重来
      const books = await this.saveShelf(mergeMetadata(cached, result.metadataList, removed));

      const notes = await this.syncNotes(books, result.noteFingerprints, full, onProgress);
      this.context.signal.throwIfAborted();
      await this.retireMissingSources(result.presentBookIds, cached);
      if (notes.updated.size) {
        // 拉取笔记期间单书页也可能更新详情，只合入本轮确认的笔记指纹。
        await this.saveShelf(
          this.state.books.map(book => {
            const fingerprint = notes.updated.get(book.bookId);
            if (!fingerprint) return book;
            return {
              ...book,
              synckeys: {
                ...book.synckeys,
                highlights: fingerprint.sort,
                reviews: fingerprint.count,
              },
            };
          })
        );
      }
      this.context.signal.throwIfAborted();
      const lastSyncedAt = Date.now();
      try {
        globalThis.localStorage?.setItem(this.syncTimeKey, String(lastSyncedAt));
      } catch {
        // 本机存储不可用时仅保留本次会话的时间，避免为显示时间写入共享书架。
      }
      const failed = result.failedBookIds.length + notes.failed;
      const outcome = { total: books.length, updated: result.requested - failed, failed };
      this.set({ lastOutcome: outcome, lastSyncedAt });
      await this.queryClient.invalidateQueries({ queryKey: ["book"] }, { cancelRefetch: false });
      return outcome;
    } finally {
      this.set({ syncing: false, progress: null });
    }
  }

  /** 指纹变了的书拉笔记并写摘录；拉回为空而 Tau 已有摘录的视为限流，不记指纹下次重试 */
  private async syncNotes(
    books: Metadata[],
    fingerprints: Record<string, NoteFingerprint>,
    full: boolean,
    onProgress?: (progress: { completed: number; total: number }) => void
  ): Promise<{ updated: Map<string, NoteFingerprint>; failed: number }> {
    const { fetch } = planNoteSync(
      books.map(metaData => ({ metaData, ...emptyNotes })),
      fingerprints,
      full
    );
    const byId = new Map(books.map(meta => [meta.bookId, meta]));
    const counts = new Map(
      (await this.context.excerpts.sources()).map(source => [source.key, source.count])
    );
    // 笔记本概览里没有的书已无笔记：Tau 里还有它的摘录就下架
    const clear = books
      .filter(meta => !fingerprints[meta.bookId] && (counts.get(meta.bookId) ?? 0) > 0)
      .map(meta => meta.bookId);
    const updated = new Map<string, NoteFingerprint>();

    for (const bookId of clear) {
      const meta = byId.get(bookId);
      if (!meta) continue;
      await this.context.excerpts.replace(sourceOf(meta), []);
      updated.set(bookId, { sort: 0, count: 0 });
    }

    let completed = 0;
    let failed = 0;
    const queue = [...fetch];
    const worker = async () => {
      for (let bookId = queue.shift(); bookId; bookId = queue.shift()) {
        this.context.signal.throwIfAborted();
        const meta = byId.get(bookId);
        if (!meta) continue;
        try {
          const notes = await this.client.fetchNotes(bookId);
          const items = expandWeReadExcerpts(bookId, notes.chapterHighlights);
          if (items.length || !(counts.get(bookId) ?? 0)) {
            await this.context.excerpts.replace(sourceOf(meta), items);
            updated.set(bookId, fingerprints[bookId]);
          }
        } catch (error) {
          if (this.context.signal.aborted) throw error;
          failed += 1;
          console.error("[weread] 拉取划线失败", bookId, error);
        }
        completed += 1;
        onProgress?.({ completed, total: fetch.length });
      }
    };
    await Promise.all(Array.from({ length: NOTE_SYNC_CONCURRENCY }, worker));
    return { updated, failed };
  }

  /** 书架与笔记本里都不再有的书：它的摘录整本下架（软删除，书回来时原样复位） */
  private async retireMissingSources(presentBookIds: string[], cached: Metadata[]) {
    const present = new Set(presentBookIds);
    const titles = new Map(cached.map(meta => [meta.bookId, meta]));
    for (const source of await this.context.excerpts.sources()) {
      if (present.has(source.key) || source.count === 0) continue;
      const meta = titles.get(source.key);
      await this.context.excerpts.replace(
        meta ? sourceOf(meta) : { key: source.key, title: source.title },
        []
      );
    }
  }

  /** 单书：已连接时拉最新详情并写回摘录，否则从摘录还原 */
  async loadBook(bookId: string): Promise<BookDetail | null> {
    this.detailReads++;
    this.localRevision++;
    try {
      return await this.readBook(bookId);
    } finally {
      this.detailReads--;
      this.localRevision++;
    }
  }

  private async readBook(bookId: string): Promise<BookDetail | null> {
    const entries = await this.context.excerpts.items(bookId);
    let meta = this.state.books.find(book => book.bookId === bookId);
    if (!meta) {
      const source = (await this.context.excerpts.sources()).find(item => item.key === bookId);
      if (!source) return null;
      const active = entries.filter(entry => !entry.deleted);
      const reviews = active.filter(entry => entry.externalId.startsWith(`${bookId}:review:`));
      meta = {
        bookId,
        title: source.title,
        author: "",
        cover: "",
        bookType: 0,
        publishTime: "",
        lastReadDate: "",
        noteCount: active.length - reviews.length,
        reviewCount: reviews.length,
      };
    }
    const cached = notebookFromEntries(meta, entries);
    if (this.state.connection !== "valid")
      return { notebook: cached, fresh: false, error: null, entries };
    try {
      const fetched = await this.client.fetchNotebookDetail({ metaData: meta, ...emptyNotes });
      // 详情带回最新元数据；笔记指纹归书架同步维护
      const latest = this.state.books.find(book => book.bookId === bookId);
      const updated = { ...fetched.metaData, synckeys: latest?.synckeys };
      const books = mergeMetadata(this.state.books, [updated], new Set());
      await this.saveShelf(books);
      const notebook = preferNonEmpty(cached, { ...fetched, metaData: updated });
      if (hasNotes(fetched)) {
        await this.context.excerpts.replace(
          sourceOf(updated),
          expandWeReadExcerpts(bookId, fetched.chapterHighlights)
        );
        return {
          notebook,
          fresh: true,
          error: null,
          entries: await this.context.excerpts.items(bookId),
        };
      }
      return { notebook, fresh: true, error: null, entries };
    } catch (error) {
      if (this.context.signal.aborted) throw error;
      return {
        notebook: cached,
        fresh: false,
        error: error instanceof Error ? error.message : "拉取笔记失败",
        entries,
      };
    }
  }
}
