/** 设置 → 插件 → 微信读书：连接状态、API Key 掩码查看/复制/更换、重新校验与断开。Key 只存当前工作区。 */

import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Pencil,
  RefreshCw,
  Unlink,
  X,
} from "lucide-react";
import { useI18n } from "@tau/plugins";
import { Button, cn, toast } from "@tau/ui";
import { messages } from "../i18n";
import { openExternal, useWeRead, useWeReadState } from "../hooks";
import { formatSyncedAt } from "../model";
import type { Connection } from "../runtime";
import { WEREAD_API_KEY_URL } from "./ConnectPanel";

type BusyAction = "save" | "validate" | "disconnect" | null;

const ICON_BTN_CLASS =
  "wr:text-ink-2 wr:hover:bg-hover wr:hover:text-ink-1 wr:active:bg-press wr:grid wr:size-8 wr:shrink-0 wr:cursor-pointer wr:place-items-center wr:rounded-[8px] wr:outline-none wr:transition-colors wr:focus-visible:shadow-[var(--tau-focus-ring)]";

export function maskApiKey(key: string): string {
  if (!key) return "";
  if (key.length <= 6) return "•".repeat(Math.max(key.length, 6));
  return `••••••••••••${key.slice(-4)}`;
}

export function WeReadSettings() {
  const { runtime } = useWeRead();
  const { t } = useI18n(messages);
  const connection = useWeReadState(state => state.connection);
  const reason = useWeReadState(state => state.connectionError);
  const saved = useWeReadState(state => state.apiKey);
  const bookCount = useWeReadState(state => state.books.length);
  const lastSyncedAt = useWeReadState(state => state.lastSyncedAt);

  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [draftRevealed, setDraftRevealed] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);

  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const draftInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  useEffect(() => {
    setRevealed(false);
    setCopied(false);
    clearTimeout(copyTimer.current);
  }, [saved]);

  const busy = busyAction !== null;
  const checking = connection === "checking" || busyAction === "validate";
  const showInput = !saved || editing || connection === "invalid";

  const run = async (action: BusyAction, task: () => Promise<boolean>, success: string) => {
    setBusyAction(action);
    try {
      if (await task()) toast.success(success);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("settings.actionFailed"));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopy = async () => {
    if (!saved) return;
    try {
      await navigator.clipboard.writeText(saved);
      setCopied(true);
      clearTimeout(copyTimer.current);
      toast.success(t("settings.copiedToast"));
      copyTimer.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error(t("settings.copyFailed"));
    }
  };

  const metaSubtitle = (() => {
    if (connection === "valid") {
      const synced = formatSyncedAt(lastSyncedAt, t);
      return bookCount > 0 ? t("settings.meta.cachedSynced", { count: bookCount, synced }) : synced;
    }
    if (connection === "invalid") {
      return bookCount > 0
        ? t("settings.meta.invalidCached", { count: bookCount })
        : t("settings.meta.invalidEmpty");
    }
    if (connection === "checking") return t("settings.meta.checking");
    return bookCount > 0
      ? t("settings.meta.noneCached", { count: bookCount })
      : t("settings.meta.none");
  })();

  return (
    <div className="wr:flex wr:flex-col wr:gap-4">
      <div className="wr:flex wr:items-start wr:justify-between wr:gap-2">
        <div className="wr:min-w-0 wr:space-y-1.5">
          <div className="wr:flex wr:flex-wrap wr:items-center wr:gap-2">
            <StatusBadge connection={connection} />
          </div>
          <p className="wr:text-ink-3 wr:truncate wr:text-[12.5px] wr:leading-[1.45] wr:tabular-nums">
            {metaSubtitle}
          </p>
        </div>
        {saved && (
          <button
            type="button"
            disabled={busy || connection === "checking"}
            onClick={() =>
              void run("validate", () => runtime.validate(), t("settings.validatedToast"))
            }
            className="wr:text-ink-2 wr:hover:bg-hover wr:hover:text-ink-1 wr:active:bg-press wr:inline-flex wr:h-[30px] wr:shrink-0 wr:cursor-pointer wr:items-center wr:gap-1.5 wr:rounded-[9px] wr:px-2.5 wr:text-[12.5px] wr:font-medium wr:whitespace-nowrap wr:outline-none wr:transition-colors wr:focus-visible:shadow-[var(--tau-focus-ring)] wr:disabled:pointer-events-none wr:disabled:opacity-45"
          >
            <RefreshCw
              className={cn("wr:size-[13.5px] wr:shrink-0", checking && "wr:animate-spin")}
              strokeWidth={1.9}
            />
            <span>{checking ? t("settings.revalidating") : t("settings.revalidate")}</span>
          </button>
        )}
      </div>

      {connection === "invalid" && reason && (
        <div
          role="alert"
          className="wr:bg-danger-soft wr:text-danger wr:flex wr:items-start wr:gap-2 wr:rounded-[12px] wr:px-3 wr:py-2.5 wr:text-[12.5px] wr:leading-[1.55]"
        >
          <AlertCircle className="wr:mt-[2px] wr:size-[15px] wr:shrink-0" strokeWidth={1.9} />
          <span className="wr:min-w-0 wr:flex-1">{reason}</span>
        </div>
      )}

      {!saved && (
        <ol className="wr:text-ink-2 wr:space-y-2 wr:text-[12.5px] wr:leading-[1.55]">
          <li className="wr:flex wr:flex-wrap wr:items-center wr:gap-2">
            <StepIndex n={1} />
            <span>{t("connect.step1")}</span>
            <button
              type="button"
              onClick={() => openExternal(WEREAD_API_KEY_URL)}
              className="wr:text-accent-text wr:inline-flex wr:cursor-pointer wr:items-center wr:gap-1 wr:font-medium wr:hover:underline"
            >
              {t("connect.step1Open")}
              <ExternalLink className="wr:size-3" strokeWidth={1.8} />
            </button>
          </li>
          <li className="wr:flex wr:items-center wr:gap-2">
            <StepIndex n={2} />
            <span>{t("settings.step2")}</span>
          </li>
        </ol>
      )}

      {saved && (
        <div className="wr:space-y-1.5">
          <div className="wr:flex wr:items-center wr:justify-between wr:gap-2">
            <span className="wr:text-ink-2 wr:text-[12.5px] wr:font-medium">
              {connection === "invalid"
                ? t("settings.savedKeyInvalidLabel")
                : t("settings.apiKeyLabel")}
            </span>
            {connection !== "invalid" &&
              (editing ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditing(false);
                    setDraft("");
                    setDraftRevealed(false);
                  }}
                  className="wr:text-ink-2 wr:cursor-pointer wr:text-[12.5px] wr:font-medium wr:hover:underline wr:disabled:pointer-events-none wr:disabled:opacity-45"
                >
                  {t("settings.collapse")}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditing(true);
                    setConfirmDisconnect(false);
                    setDraft("");
                    setDraftRevealed(false);
                  }}
                  className="wr:text-accent-text wr:inline-flex wr:cursor-pointer wr:items-center wr:gap-1 wr:text-[12.5px] wr:font-medium wr:hover:underline wr:disabled:pointer-events-none wr:disabled:opacity-45"
                >
                  <Pencil className="wr:size-[12.5px]" strokeWidth={1.9} />
                  <span>{t("settings.replace")}</span>
                </button>
              ))}
          </div>
          <div
            className={cn(
              "wr:bg-surface wr:flex wr:h-[44px] wr:items-center wr:gap-2 wr:rounded-[11px] wr:border wr:pl-3 wr:pr-1.5 wr:sm:h-[40px]",
              connection === "invalid" ? "wr:border-danger" : "wr:border-line-1"
            )}
          >
            <KeyRound className="wr:text-ink-3 wr:size-[15px] wr:shrink-0" strokeWidth={1.8} />
            <div
              className={cn(
                "wr:font-tau-mono wr:min-w-0 wr:flex-1 wr:overflow-x-auto wr:whitespace-nowrap wr:text-[13.5px] wr:[scrollbar-width:none]",
                revealed ? "wr:tracking-normal wr:select-all" : "wr:tracking-[0.06em]",
                connection === "invalid" ? "wr:text-ink-2" : "wr:text-ink-1"
              )}
            >
              {revealed ? saved : maskApiKey(saved)}
            </div>
            <div className="wr:flex wr:shrink-0 wr:items-center wr:gap-0.5">
              <button
                type="button"
                aria-label={revealed ? t("settings.hideKey") : t("settings.showKey")}
                title={revealed ? t("settings.hideKey") : t("settings.showKey")}
                onClick={() => setRevealed(prev => !prev)}
                className={ICON_BTN_CLASS}
              >
                {revealed ? (
                  <EyeOff className="wr:size-[15px]" strokeWidth={1.8} />
                ) : (
                  <Eye className="wr:size-[15px]" strokeWidth={1.8} />
                )}
              </button>
              <button
                type="button"
                aria-label={t("settings.copyKey")}
                title={t("settings.copyKey")}
                onClick={() => void handleCopy()}
                className={cn(ICON_BTN_CLASS, copied && "wr:text-ok wr:hover:text-ok")}
              >
                {copied ? (
                  <Check className="wr:size-[15px]" strokeWidth={2.1} />
                ) : (
                  <Copy className="wr:size-[15px]" strokeWidth={1.8} />
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {showInput && (
        <form
          className={cn("wr:space-y-2.5", saved && "wr:pt-0.5")}
          onSubmit={event => {
            event.preventDefault();
            const value = draft.trim();
            if (!value || busy) return;
            void run(
              "save",
              async () => {
                const valid = await runtime.saveApiKey(value);
                if (valid) {
                  setDraft("");
                  setEditing(false);
                  setDraftRevealed(false);
                } else {
                  toast.error(runtime.getState().connectionError || t("settings.validateFailed"));
                }
                return valid;
              },
              t("settings.connectedToast")
            );
          }}
        >
          <label
            htmlFor="weread-api-key-input"
            className="wr:text-ink-2 wr:block wr:text-[12.5px] wr:font-medium"
          >
            {saved ? t("settings.replaceLabel") : t("settings.apiKeyLabel")}
          </label>
          <div
            className={cn(
              "wr:flex wr:flex-col wr:gap-2.5",
              !editing && "wr:sm:flex-row wr:sm:items-center wr:sm:gap-2"
            )}
          >
            <div className="wr:border-line-1 wr:bg-surface wr:focus-within:border-accent wr:flex wr:h-[44px] wr:min-w-0 wr:flex-1 wr:items-center wr:gap-2 wr:rounded-[11px] wr:border wr:pl-3 wr:pr-1.5 wr:transition-[border-color,box-shadow] wr:duration-[150ms] wr:focus-within:shadow-[var(--tau-focus-ring)] wr:sm:h-[38px]">
              <KeyRound className="wr:text-ink-3 wr:size-[15px] wr:shrink-0" strokeWidth={1.8} />
              <input
                ref={draftInputRef}
                id="weread-api-key-input"
                type={draftRevealed ? "text" : "password"}
                autoComplete="off"
                spellCheck={false}
                autoFocus={editing}
                value={draft}
                disabled={busy}
                onChange={event => setDraft(event.target.value)}
                placeholder={saved ? t("settings.placeholderSaved") : t("settings.placeholder")}
                aria-label={t("settings.ariaKey")}
                className="wr:font-tau-mono wr:text-ink-1 wr:placeholder:text-ink-3 wr:placeholder:font-tau wr:min-w-0 wr:flex-1 wr:bg-transparent wr:text-[13.5px] wr:outline-none wr:disabled:opacity-55"
              />
              <div className="wr:flex wr:shrink-0 wr:items-center wr:gap-0.5">
                {draft && !busy && (
                  <button
                    type="button"
                    aria-label={t("settings.clearInput")}
                    tabIndex={-1}
                    onClick={() => {
                      setDraft("");
                      draftInputRef.current?.focus();
                    }}
                    className="wr:text-ink-3 wr:hover:bg-hover wr:hover:text-ink-1 wr:grid wr:size-7 wr:cursor-pointer wr:place-items-center wr:rounded-[7px] wr:outline-none"
                  >
                    <X className="wr:size-[13px]" strokeWidth={2} />
                  </button>
                )}
                <button
                  type="button"
                  aria-label={draftRevealed ? t("settings.hideKey") : t("settings.showKey")}
                  tabIndex={-1}
                  onClick={() => setDraftRevealed(prev => !prev)}
                  className="wr:text-ink-2 wr:hover:bg-hover wr:hover:text-ink-1 wr:grid wr:size-7 wr:cursor-pointer wr:place-items-center wr:rounded-[7px] wr:outline-none"
                >
                  {draftRevealed ? (
                    <EyeOff className="wr:size-[14.5px]" strokeWidth={1.8} />
                  ) : (
                    <Eye className="wr:size-[14.5px]" strokeWidth={1.8} />
                  )}
                </button>
              </div>
            </div>
            <div className={cn("wr:flex wr:items-center wr:gap-2", !editing && "wr:sm:shrink-0")}>
              {editing && (
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    setEditing(false);
                    setDraft("");
                    setDraftRevealed(false);
                  }}
                  className="wr:h-[40px] wr:sm:h-[36px]"
                >
                  {t("settings.cancel")}
                </Button>
              )}
              <Button
                type="submit"
                variant="primary"
                disabled={!draft.trim() || busy}
                loading={busyAction === "save"}
                loadingText={t("settings.status.checking")}
                className={cn(
                  "wr:h-[40px] wr:flex-1",
                  editing ? "wr:sm:h-[36px] wr:sm:flex-none" : "wr:sm:h-[38px] wr:sm:flex-none"
                )}
              >
                {t("settings.saveAndValidate")}
              </Button>
            </div>
          </div>
        </form>
      )}

      <div className="wr:border-line-2 wr:space-y-2.5 wr:border-t wr:pt-3">
        {confirmDisconnect && (
          <div className="wr:bg-danger-soft wr:space-y-2.5 wr:rounded-[12px] wr:p-3">
            <p className="wr:text-ink-1 wr:text-[12.5px] wr:leading-[1.55]">
              {t("settings.disconnectConfirmNote")}
            </p>
            <div className="wr:flex wr:items-center wr:justify-end wr:gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => setConfirmDisconnect(false)}
              >
                {t("settings.cancel")}
              </Button>
              <Button
                variant="danger"
                size="sm"
                loading={busyAction === "disconnect"}
                loadingText={t("settings.disconnecting")}
                onClick={() =>
                  void run(
                    "disconnect",
                    async () => {
                      await runtime.saveApiKey("");
                      setConfirmDisconnect(false);
                      setEditing(false);
                      setDraft("");
                      return true;
                    },
                    t("settings.disconnectedToast")
                  )
                }
              >
                {t("settings.confirmDisconnect")}
              </Button>
            </div>
          </div>
        )}

        <div className="wr:flex wr:items-center wr:justify-between wr:gap-2">
          <Button
            variant="ghost"
            size="sm"
            icon={ExternalLink}
            onClick={() => openExternal(WEREAD_API_KEY_URL)}
            className="wr:-ml-2"
          >
            {t("settings.getApiKey")}
          </Button>
          {saved && !confirmDisconnect && (
            <Button
              variant="ghost"
              size="sm"
              icon={Unlink}
              disabled={busy}
              onClick={() => {
                setConfirmDisconnect(true);
                setEditing(false);
              }}
              className="wr:text-danger wr:hover:bg-danger-soft wr:hover:text-danger wr:-mr-1"
            >
              {t("settings.disconnect")}
            </Button>
          )}
        </div>

        <p className="wr:text-tau-sm wr:text-ink-3 wr:leading-[1.6]">{t("settings.note")}</p>
      </div>
    </div>
  );
}

function StatusBadge({ connection }: { connection: Connection }) {
  const { t } = useI18n(messages);
  if (connection === "valid") {
    return (
      <span className="wr:bg-ok-soft wr:text-ok wr:inline-flex wr:h-[24px] wr:items-center wr:gap-1.5 wr:rounded-full wr:px-2.5 wr:text-[12.5px] wr:font-semibold">
        <span aria-hidden className="wr:bg-ok wr:size-[6px] wr:rounded-full" />
        {t("settings.status.valid")}
      </span>
    );
  }
  if (connection === "invalid") {
    return (
      <span className="wr:bg-danger-soft wr:text-danger wr:inline-flex wr:h-[24px] wr:items-center wr:gap-1.5 wr:rounded-full wr:px-2.5 wr:text-[12.5px] wr:font-semibold">
        <span aria-hidden className="wr:bg-danger wr:size-[6px] wr:rounded-full" />
        {t("settings.status.invalid")}
      </span>
    );
  }
  if (connection === "checking") {
    return (
      <span className="wr:bg-accent-soft wr:text-accent-text wr:inline-flex wr:h-[24px] wr:items-center wr:gap-1.5 wr:rounded-full wr:px-2.5 wr:text-[12.5px] wr:font-semibold">
        <Loader2 className="wr:size-[13px] wr:animate-spin" strokeWidth={2.2} />
        {t("settings.status.checking")}
      </span>
    );
  }
  return (
    <span className="wr:border-line-1 wr:bg-surface wr:text-ink-2 wr:inline-flex wr:h-[24px] wr:items-center wr:gap-1.5 wr:rounded-full wr:border wr:px-2.5 wr:text-[12.5px] wr:font-medium">
      <span aria-hidden className="wr:bg-ink-3 wr:size-[6px] wr:rounded-full" />
      {t("settings.status.none")}
    </span>
  );
}

function StepIndex({ n }: { n: number }) {
  return (
    <span className="wr:bg-accent-soft wr:text-accent-text wr:grid wr:size-5 wr:shrink-0 wr:place-items-center wr:rounded-full wr:text-[11px] wr:font-semibold">
      {n}
    </span>
  );
}
