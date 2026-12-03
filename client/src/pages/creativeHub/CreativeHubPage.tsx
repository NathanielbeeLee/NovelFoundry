import { MessagesSquare, RefreshCw } from "lucide-react";
import {
  WorkspaceHeader,
  WorkspaceNextAction,
  WorkspaceStateNotice,
} from "@/components/workspace";
import { Button } from "@/components/ui/button";
import CreativeHubConversation from "./components/CreativeHubConversation";
import CreativeHubSidebar from "./components/CreativeHubSidebar";
import CreativeHubThreadList from "./components/CreativeHubThreadList";
import { useCreativeHubWorkspaceController } from "./hooks/useCreativeHubWorkspaceController";

export default function CreativeHubPage() {
  const {
    activeThreadId,
    threads,
    novels,
    currentThread,
    currentBindings,
    productionStatus,
    novelSetup,
    latestTurnSummary,
    currentCheckpointId,
    diagnostics,
    modelSummary,
    runtimeState,
    workspacePresentation,
    defaultRuntimeDetailsCollapsed,
    toggleRuntimeDetailsDefault,
    workspaceActionDisabled,
    threadNavigationDisabled,
    isPreparingWorkspace,
    recommendationPending,
    handleWorkspaceRecommendation,
    handleQuickAction,
    handleCreateNovelQuickAction,
    createNewThread,
    threadsLoading,
    threadsErrorMessage,
    threadsRetrying,
    retryThreads,
    novelsLoading,
    novelsErrorMessage,
    novelsRetrying,
    retryNovels,
    approvalNote,
    setApprovalNote,
    approvalPending,
    createThreadPending,
    threadActionPendingId,
    archiveThread,
    handleBindingsChange,
    removeThread,
    handleResolveInterrupt,
    selectThread,
  } = useCreativeHubWorkspaceController();

  return (
    <div className="space-y-4">
      <WorkspaceHeader
        icon={MessagesSquare}
        context="当前小说与创作线程"
        title="创作中枢"
        description="围绕当前小说整理创作目标、查看 AI 执行记录，并从真实任务状态继续推进整本作品。"
        meta={(
          <>
            <span>小说：{workspacePresentation.objectTitle}</span>
            <span>阶段：{workspacePresentation.stageLabel}</span>
            <span>线程：{currentThread?.title ?? "正在准备"}</span>
            <span>状态：{workspacePresentation.threadStatusLabel}</span>
            {currentBindings.knowledgeDocumentIds?.length ? (
              <span>已绑定知识资料：{currentBindings.knowledgeDocumentIds.length} 份</span>
            ) : null}
          </>
        )}
        actions={(
          <Button
            type="button"
            variant="outline"
            disabled={threadNavigationDisabled}
            onClick={createNewThread}
          >
            {createThreadPending ? "正在创建..." : "新建创作线程"}
          </Button>
        )}
      />

      {isPreparingWorkspace ? (
        <WorkspaceStateNotice
          loading
          tone="info"
          title="正在准备当前创作现场"
          description="系统正在读取线程、小说绑定和最近执行记录，完成后会给出唯一推荐下一步。"
        />
      ) : (
        <WorkspaceNextAction
          tone={workspacePresentation.recommendation.tone}
          title={workspacePresentation.recommendation.title}
          description={workspacePresentation.recommendation.description}
          action={(
            <Button
              type="button"
              size="sm"
              onClick={handleWorkspaceRecommendation}
              disabled={recommendationPending || (
                workspaceActionDisabled && workspacePresentation.recommendation.action === "send_prompt"
              )}
            >
              {workspacePresentation.recommendation.action.startsWith("retry_") ? (
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              ) : null}
              {recommendationPending ? "正在重试..." : workspacePresentation.recommendation.actionLabel}
            </Button>
          )}
        />
      )}

      <div className="grid min-h-[72vh] gap-4 lg:grid-cols-[minmax(0,1fr)_320px] xl:h-[calc(100vh-13rem)] xl:grid-cols-[240px_minmax(0,1fr)_320px]">
        <div id="creative-hub-activity" className="min-h-0 scroll-mt-4 lg:col-start-1 lg:row-start-1 xl:col-start-2">
          <CreativeHubConversation
            runtime={runtimeState.runtime}
            onQuickAction={(prompt) => void handleQuickAction(prompt)}
            interrupt={runtimeState.interrupt}
            approvalNote={approvalNote}
            onApprovalNoteChange={setApprovalNote}
            onResolveInterrupt={(action) => void handleResolveInterrupt(action)}
            approvalPending={approvalPending}
            diagnostics={diagnostics}
            loading={runtimeState.isThreadLoading}
            errorMessage={runtimeState.threadLoadError ?? ""}
            onRetry={runtimeState.retryThreadLoad}
            actionDisabled={workspaceActionDisabled}
            runResultNotice={runtimeState.runResultNotice}
            onRefreshRunResult={runtimeState.refreshRunResult}
            refreshingRunResult={runtimeState.isRefreshingRun}
          />
        </div>

        <div id="creative-hub-context" className="min-h-0 scroll-mt-4 lg:col-start-2 lg:row-start-1 xl:col-start-3">
          <CreativeHubSidebar
            thread={currentThread}
            bindings={currentBindings}
            novels={novels}
            interrupt={runtimeState.interrupt}
            diagnostics={diagnostics}
            productionStatus={productionStatus}
            novelSetup={novelSetup}
            latestTurnSummary={latestTurnSummary}
            currentCheckpointId={currentCheckpointId}
            modelSummary={modelSummary}
            defaultRuntimeDetailsCollapsed={defaultRuntimeDetailsCollapsed}
            actionDisabled={workspaceActionDisabled}
            novelsLoading={novelsLoading}
            novelsErrorMessage={novelsErrorMessage}
            novelsRetrying={novelsRetrying}
            onToggleRuntimeDetailsDefault={toggleRuntimeDetailsDefault}
            onRetryNovels={retryNovels}
            onNovelChange={(novelId) => handleBindingsChange({ novelId: novelId || null })}
            onQuickAction={(prompt) => void handleQuickAction(prompt)}
            onCreateNovel={handleCreateNovelQuickAction}
            onStartProduction={handleQuickAction}
          />
        </div>

        <div className="min-h-0 lg:col-span-2 lg:row-start-2 xl:col-span-1 xl:col-start-1 xl:row-start-1">
          <CreativeHubThreadList
            threads={threads}
            activeThreadId={activeThreadId}
            loading={threadsLoading}
            errorMessage={threadsErrorMessage}
            retryPending={threadsRetrying}
            actionPending={createThreadPending}
            actionDisabled={threadNavigationDisabled}
            pendingThreadId={threadActionPendingId}
            onRetry={retryThreads}
            onSelect={selectThread}
            onCreate={createNewThread}
            onArchive={(threadId, archived) => void archiveThread(threadId, archived)}
            onDelete={(threadId) => void removeThread(threadId)}
          />
        </div>
      </div>
    </div>
  );
}
