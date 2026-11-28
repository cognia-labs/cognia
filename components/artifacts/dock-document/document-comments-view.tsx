"use client"

import { useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { DocsProviderNotice } from "@/components/docs-providers/docs-provider-notice"
import { KeptCopySourceBadge } from "@/components/chat/message-parts/kept-copy-source-badge"
import { useKeptCopySource } from "@/hooks/chat/use-remote-doc-kept-copy-source"
import { openExternal } from "@/lib/tauri/opener"
import { jumpToDockDocumentAnchor, setDockDocumentView } from "@/lib/artifacts/dock-documents"
import type { RemoteDocCommentThread } from "@/lib/docs-providers/types"
import type { DockDocumentTab } from "@/stores/artifact/dock-documents-store"
import { useDocumentComments, type DocumentCommentsFilter } from "./use-document-comments"

function ThreadCard({
  sessionId,
  tab,
  thread,
  canReplyGlobal,
  canResolveGlobal,
  busyAction,
  onReply,
  onSetResolved,
  onOpenError,
}: {
  sessionId: string
  tab: DockDocumentTab
  thread: RemoteDocCommentThread
  canReplyGlobal: boolean
  canResolveGlobal: boolean
  busyAction: string | null
  onReply: (commentId: string, content: string) => Promise<boolean>
  onSetResolved: (commentId: string, resolved: boolean) => Promise<void>
  onOpenError: () => void
}) {
  const t = useTranslations("cloudDocPreview")
  const format = useFormatter()
  const [replyDraft, setReplyDraft] = useState("")
  const targetUrl = thread.sourceUrl || tab.url
  const isResolving = busyAction === `resolve:${thread.id}`
  const isReplying = busyAction === `reply:${thread.id}`

  return (
    <article
      className="space-y-2 rounded-md border p-3 text-sm"
      data-testid={`comment-thread-${thread.id}`}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={thread.status === "open" ? "default" : "secondary"}>
          {t(`comments.status.${thread.status}`)}
        </Badge>
        <Badge variant="outline">{t(`comments.anchorKind.${thread.anchor.kind}`)}</Badge>
        <Badge variant="outline">{t(`comments.anchorPrecision.${thread.anchor.precision}`)}</Badge>
        {thread.anchor.state !== "active" ? (
          <Badge variant="destructive">{t(`comments.anchorState.${thread.anchor.state}`)}</Badge>
        ) : null}
        {thread.anchor.label ? (
          <span className="text-muted-foreground font-mono text-xs">{thread.anchor.label}</span>
        ) : null}
      </div>

      {thread.anchor.quote ? (
        <blockquote className="border-muted-foreground/40 text-muted-foreground border-l-2 pl-2 text-xs">
          {thread.anchor.quote}
        </blockquote>
      ) : null}

      <div className="space-y-1">
        <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
          {thread.authorName || thread.authorId ? (
            <span className="font-medium text-foreground">
              {thread.authorName ?? thread.authorId}
            </span>
          ) : null}
          {thread.createdAtMs ? (
            <span>
              {format.dateTime(thread.createdAtMs, { dateStyle: "medium", timeStyle: "short" })}
            </span>
          ) : null}
        </div>
        <p className="whitespace-pre-wrap break-words text-sm">{thread.content}</p>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {thread.anchor.kind !== "whole" ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => jumpToDockDocumentAnchor(sessionId, tab.id, thread.id, thread.anchor)}
          >
            {t("comments.locateInSnapshot")}
          </Button>
        ) : null}
        {targetUrl ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => void openExternal(targetUrl).catch(onOpenError)}
          >
            {t("comments.openOriginal")}
          </Button>
        ) : null}
        {canResolveGlobal ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busyAction !== null}
            onClick={() => void onSetResolved(thread.id, thread.status === "open")}
          >
            {isResolving
              ? t("comments.states.refreshing")
              : thread.status === "open"
                ? t("comments.resolve")
                : t("comments.reopen")}
          </Button>
        ) : null}
      </div>

      {thread.replies.length > 0 ? (
        <ul className="space-y-1.5 border-t pt-2">
          {thread.replies.map((reply) => (
            <li key={reply.id} className="space-y-0.5 pl-2 text-xs">
              <div className="text-muted-foreground flex flex-wrap items-center gap-1.5">
                {reply.authorName || reply.authorId ? (
                  <span className="font-medium text-foreground">
                    {reply.authorName ?? reply.authorId}
                  </span>
                ) : null}
                {reply.action ? (
                  <Badge variant="outline">{t(`comments.replyAction.${reply.action}`)}</Badge>
                ) : null}
                {reply.createdAtMs ? (
                  <span>
                    {format.dateTime(reply.createdAtMs, {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                  </span>
                ) : null}
              </div>
              {reply.content ? (
                <p className="whitespace-pre-wrap break-words text-xs">{reply.content}</p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {canReplyGlobal && thread.canReply ? (
        <form
          className="flex gap-1.5 pt-1"
          onSubmit={(event) => {
            event.preventDefault()
            const trimmed = replyDraft.trim()
            if (!trimmed) return
            void onReply(thread.id, trimmed).then((ok) => {
              if (ok) setReplyDraft("")
            })
          }}
        >
          <Input
            value={replyDraft}
            onChange={(event) => setReplyDraft(event.target.value)}
            placeholder={t("comments.replyPlaceholder")}
            aria-label={t("comments.replyPlaceholder")}
            disabled={busyAction !== null}
          />
          <Button size="sm" type="submit" disabled={busyAction !== null || !replyDraft.trim()}>
            {isReplying ? t("comments.states.refreshing") : t("comments.replySubmit")}
          </Button>
        </form>
      ) : canReplyGlobal && !thread.canReply ? (
        <p className="text-muted-foreground text-xs">
          {thread.isWhole ? t("comments.replyDisabledWhole") : t("comments.replyDisabledResolved")}
        </p>
      ) : null}
    </article>
  )
}

export function DocumentCommentsView({
  sessionId,
  tab,
}: {
  sessionId: string
  tab: DockDocumentTab
}) {
  const t = useTranslations("cloudDocPreview")
  const source = useKeptCopySource(tab.remoteDocument)
  const comments = useDocumentComments(sessionId, tab)
  const [openFailed, setOpenFailed] = useState(false)
  const [newContent, setNewContent] = useState("")
  const [newBlockId, setNewBlockId] = useState("")
  const [showSuggestForm, setShowSuggestForm] = useState(false)
  const [suggestStart, setSuggestStart] = useState("1")
  const [suggestEnd, setSuggestEnd] = useState("")
  const [suggestText, setSuggestText] = useState("")
  const [suggestComment, setSuggestComment] = useState("")

  const result = comments.result
  const capabilities = result?.capabilities
  const receipt = comments.lastReceipt

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="space-y-2 border-b p-4">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-muted-foreground text-xs">
            {comments.provider?.label ??
              (["lark", "google"].includes(tab.providerId)
                ? t(`providers.${tab.providerId}`)
                : tab.providerId)}{" "}
            · {t(`kinds.${tab.resourceKind}`)}
          </p>
          {comments.remoteRevision ? (
            <Badge variant="outline" className="font-mono text-[10px]">
              {t("comments.revision", { revision: comments.remoteRevision })}
            </Badge>
          ) : null}
        </div>
        <h2 className="truncate font-medium">{tab.title || t("title")}</h2>
        <KeptCopySourceBadge status={source.status} />

        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={
              !comments.reach.available ||
              !source.canReopen ||
              comments.state === "unsupported" ||
              ["loading", "refreshing"].includes(comments.state)
            }
            onClick={() => void comments.refresh()}
          >
            {t("refresh")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!source.canReopen}
            onClick={() => setDockDocumentView(sessionId, tab.id, "live")}
          >
            {t("openLive")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!tab.url || !source.canReopen}
            onClick={() => void openExternal(tab.url).catch(() => setOpenFailed(true))}
          >
            {t("openSystem")}
          </Button>
          {capabilities?.canSuggest ? (
            <Button
              size="sm"
              variant={showSuggestForm ? "secondary" : "outline"}
              onClick={() => setShowSuggestForm((prev) => !prev)}
            >
              {t("comments.suggestEdit.toggle")}
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap gap-1" role="group" aria-label={t("comments.filters.label")}>
          {(["all", "open", "resolved"] as const satisfies readonly DocumentCommentsFilter[]).map(
            (filterKey) => (
              <Button
                key={filterKey}
                size="sm"
                variant={comments.filter === filterKey ? "secondary" : "ghost"}
                aria-pressed={comments.filter === filterKey}
                onClick={() => comments.setFilter(filterKey)}
              >
                {t(`comments.filters.${filterKey}`)}
              </Button>
            )
          )}
        </div>

        {openFailed ? (
          <p role="alert" className="text-destructive text-xs">
            {t("live.reasons.browser-error")}
          </p>
        ) : null}
        <DocsProviderNotice reach={comments.reach} />

        {comments.accounts && source.canReopen ? (
          <div className="space-y-2" role="group" aria-label={t("chooseAccount")}>
            <p className="text-xs">{t("chooseAccount")}</p>
            {comments.accounts.length ? (
              comments.accounts.map((account) => (
                <Button
                  key={account.id}
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    void comments.refresh({
                      accountId: account.id,
                      authorizationEpoch: account.authorizationEpoch,
                    })
                  }
                >
                  {account.label}
                </Button>
              ))
            ) : (
              <p className="text-xs">{t("noAccounts")}</p>
            )}
          </div>
        ) : null}

        {capabilities?.writeScopeMissing ? (
          <p role="status" className="text-xs text-amber-600">
            {t("comments.writeScopeMissing")}
          </p>
        ) : null}

        {receipt ? (
          <div
            role={receipt.partialSuccess || receipt.commentStatus === "failed" ? "alert" : "status"}
            className="space-y-1 rounded-md border p-2.5 text-xs"
            data-testid="comment-mutation-receipt"
          >
            {receipt.partialSuccess ? (
              <p className="font-medium text-amber-600">{t("comments.receipt.partialSuccess")}</p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Badge variant={receipt.bodyStatus === "failed" ? "destructive" : "outline"}>
                {t("comments.receipt.bodyStatus", {
                  status: t(`comments.receipt.statuses.${receipt.bodyStatus}`),
                })}
              </Badge>
              <Badge variant={receipt.commentStatus === "failed" ? "destructive" : "outline"}>
                {t("comments.receipt.commentStatus", {
                  status: t(`comments.receipt.statuses.${receipt.commentStatus}`),
                })}
              </Badge>
              {receipt.commentUpdateState ? (
                <Badge variant="secondary" className="font-mono text-[10px]">
                  {t("comments.receipt.stateCode", { state: receipt.commentUpdateState })}
                </Badge>
              ) : null}
            </div>
            <Button size="sm" variant="ghost" onClick={comments.dismissReceipt}>
              {t("comments.receipt.dismiss")}
            </Button>
          </div>
        ) : null}

        {comments.actionError ? (
          <p role="alert" className="text-destructive text-xs">
            {t(`errors.${comments.actionError}`)}
          </p>
        ) : null}
        {comments.error ? (
          <p role="alert" className="text-destructive text-xs">
            {t(`errors.${comments.error}`)}
          </p>
        ) : null}
        <p className="text-muted-foreground text-xs" role="status">
          {comments.state === "ready"
            ? t("comments.states.ready", { count: result?.threads.length ?? 0 })
            : t(`comments.states.${comments.state}`)}
        </p>
      </header>

      <div className="min-h-0 flex-1 space-y-3 overflow-auto p-4">
        {capabilities?.canCreate ? (
          <form
            className="space-y-2 rounded-md border p-3"
            onSubmit={(event) => {
              event.preventDefault()
              const content = newContent.trim()
              if (!content) return
              void comments
                .createComment({
                  content,
                  ...(newBlockId.trim() ? { blockId: newBlockId.trim() } : {}),
                })
                .then((res) => {
                  if (res) {
                    setNewContent("")
                    setNewBlockId("")
                  }
                })
            }}
          >
            <Textarea
              value={newContent}
              onChange={(event) => setNewContent(event.target.value)}
              placeholder={t("comments.newComment.placeholder")}
              aria-label={t("comments.newComment.placeholder")}
              disabled={comments.busyAction !== null}
            />
            {tab.providerId === "lark" ? (
              <Input
                value={newBlockId}
                onChange={(event) => setNewBlockId(event.target.value)}
                placeholder={t("comments.newComment.anchorPlaceholder")}
                aria-label={t("comments.newComment.anchorPlaceholder")}
                disabled={comments.busyAction !== null}
              />
            ) : null}
            <Button
              size="sm"
              type="submit"
              disabled={comments.busyAction !== null || !newContent.trim()}
            >
              {t("comments.newComment.submit")}
            </Button>
          </form>
        ) : null}

        {capabilities?.canSuggest && showSuggestForm ? (
          <form
            className="space-y-2 rounded-md border p-3"
            data-testid="google-suggest-form"
            onSubmit={(event) => {
              event.preventDefault()
              const startIndex = Number.parseInt(suggestStart, 10)
              const endIndex = suggestEnd.trim() ? Number.parseInt(suggestEnd, 10) : undefined
              if (!Number.isSafeInteger(startIndex) || startIndex < 1) return
              if (!suggestText && !(endIndex && endIndex > startIndex)) return
              void comments
                .suggestEdit({
                  startIndex,
                  ...(endIndex && endIndex > startIndex ? { endIndex } : {}),
                  ...(suggestText ? { insertText: suggestText } : {}),
                  ...(suggestComment.trim() ? { commentContent: suggestComment.trim() } : {}),
                })
                .then((res) => {
                  if (res) {
                    setSuggestText("")
                    setSuggestComment("")
                    setShowSuggestForm(false)
                  }
                })
            }}
          >
            <div className="grid grid-cols-2 gap-2">
              <Input
                type="number"
                min={1}
                value={suggestStart}
                onChange={(event) => setSuggestStart(event.target.value)}
                placeholder={t("comments.suggestEdit.startIndex")}
                aria-label={t("comments.suggestEdit.startIndex")}
                disabled={comments.busyAction !== null}
              />
              <Input
                type="number"
                min={1}
                value={suggestEnd}
                onChange={(event) => setSuggestEnd(event.target.value)}
                placeholder={t("comments.suggestEdit.endIndex")}
                aria-label={t("comments.suggestEdit.endIndex")}
                disabled={comments.busyAction !== null}
              />
            </div>
            <Textarea
              value={suggestText}
              onChange={(event) => setSuggestText(event.target.value)}
              placeholder={t("comments.suggestEdit.insertText")}
              aria-label={t("comments.suggestEdit.insertText")}
              disabled={comments.busyAction !== null}
            />
            <Input
              value={suggestComment}
              onChange={(event) => setSuggestComment(event.target.value)}
              placeholder={t("comments.suggestEdit.comment")}
              aria-label={t("comments.suggestEdit.comment")}
              disabled={comments.busyAction !== null}
            />
            <Button size="sm" type="submit" disabled={comments.busyAction !== null}>
              {t("comments.suggestEdit.submit")}
            </Button>
          </form>
        ) : null}

        {result && result.threads.length === 0 ? (
          <p className="text-muted-foreground text-xs">{t("comments.empty")}</p>
        ) : null}

        {result?.threads.map((thread) => (
          <ThreadCard
            key={thread.id}
            sessionId={sessionId}
            tab={tab}
            thread={thread}
            canReplyGlobal={Boolean(capabilities?.canReply)}
            canResolveGlobal={Boolean(capabilities?.canResolve)}
            busyAction={comments.busyAction}
            onReply={async (commentId, content) =>
              Boolean(await comments.replyToComment({ commentId, content }))
            }
            onSetResolved={async (commentId, resolved) => {
              await comments.setResolved({ commentId, resolved })
            }}
            onOpenError={() => setOpenFailed(true)}
          />
        ))}
      </div>
    </div>
  )
}
