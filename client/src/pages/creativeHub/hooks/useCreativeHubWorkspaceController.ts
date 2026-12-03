import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CreativeHubResourceBinding } from "@novelfoundry/shared/types/creativeHub";
import type { LangChainMessage } from "@assistant-ui/react-langgraph";
import { useSearchParams } from "react-router-dom";
import {
  getCreativeHubThreadHistory,
  getCreativeHubThreadState,
  listCreativeHubThreads,
} from "@/api/creativeHub";
import { getNovelList } from "@/api/novel";
import { queryKeys } from "@/api/queryKeys";
import { useLLMStore } from "@/store/llmStore";
import { hasCreativeHubBindings } from "@/lib/creativeHubLinks";
import { useCreativeHubRuntime } from "./useCreativeHubRuntime";
import {
  DEFAULT_CREATIVE_HUB_THREAD_TITLE,
  useCreativeHubThreadMutations,
} from "./useCreativeHubThreadMutations";
import {
  buildCreativeHubAutoCreateKey,
  buildCreativeHubBindingsFromSearch,
  findCreativeHubInitialThread,
} from "../routing/creativeHubRouteBindings";
import { resolveCreativeHubWorkspacePresentation } from "../presentation/creativeHubWorkspaceViewModel";
import { createCreativeHubStateRefresh } from "../infrastructure";

const RUNTIME_DETAILS_COLLAPSED_STORAGE_KEY = "creative-hub.runtime-details-collapsed";

export function useCreativeHubWorkspaceController() {
  const llm = useLLMStore();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedThreadId = searchParams.get("threadId")?.trim() ?? "";
  const activeThreadId = requestedThreadId;
  const activeThreadIdRef = useRef(activeThreadId);
  const previousActiveThreadIdRef = useRef(activeThreadId);
  const activeThreadSessionRef = useRef(0);
  const currentLocationKeyRef = useRef(searchParams.toString());
  const activeInterruptIdRef = useRef<string | null>(null);

  if (previousActiveThreadIdRef.current !== activeThreadId) {
    previousActiveThreadIdRef.current = activeThreadId;
    activeThreadSessionRef.current += 1;
  }
  activeThreadIdRef.current = activeThreadId;
  currentLocationKeyRef.current = searchParams.toString();

  const [defaultRuntimeDetailsCollapsed, setDefaultRuntimeDetailsCollapsed] = useState<boolean>(() => {
    if (typeof window === "undefined") {
      return true;
    }
    return window.localStorage.getItem(RUNTIME_DETAILS_COLLAPSED_STORAGE_KEY) !== "expanded";
  });

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    window.localStorage.setItem(
      RUNTIME_DETAILS_COLLAPSED_STORAGE_KEY,
      defaultRuntimeDetailsCollapsed ? "collapsed" : "expanded",
    );
  }, [defaultRuntimeDetailsCollapsed]);

  const initialBindings = useMemo(
    () => buildCreativeHubBindingsFromSearch(searchParams),
    [searchParams],
  );
  const shouldCreateBoundThread = useMemo(
    () => !searchParams.get("threadId") && hasCreativeHubBindings(initialBindings),
    [initialBindings, searchParams],
  );
  const autoCreateThreadKey = useMemo(
    () => buildCreativeHubAutoCreateKey(initialBindings, shouldCreateBoundThread),
    [initialBindings, shouldCreateBoundThread],
  );

  const threadsQuery = useQuery({
    queryKey: queryKeys.creativeHub.threads,
    queryFn: listCreativeHubThreads,
    staleTime: 30_000,
  });
  const threads = threadsQuery.data?.data ?? [];
  const initialThread = useMemo(
    () => findCreativeHubInitialThread(threads, initialBindings, shouldCreateBoundThread),
    [initialBindings, shouldCreateBoundThread, threads],
  );

  const novelsQuery = useQuery({
    queryKey: queryKeys.novels.list(1, 100),
    queryFn: () => getNovelList({ page: 1, limit: 100 }),
    staleTime: 60_000,
  });
  const novels = (novelsQuery.data?.data?.items ?? []).map((item) => ({
    id: item.id,
    title: item.title,
  }));

  const stateQuery = useQuery({
    queryKey: queryKeys.creativeHub.state(activeThreadId || "none"),
    queryFn: () => getCreativeHubThreadState(activeThreadId),
    enabled: Boolean(activeThreadId),
  });

  const rawThreadBindings = stateQuery.data?.data?.thread.resourceBindings ?? initialBindings;
  const currentThread = stateQuery.data?.data?.thread ?? threads.find((item) => item.id === activeThreadId);
  const productionStatus = stateQuery.data?.data?.metadata?.productionStatus ?? null;
  const novelSetup = stateQuery.data?.data?.metadata?.novelSetup ?? null;
  const persistedLatestTurnSummary = stateQuery.data?.data?.metadata?.latestTurnSummary ?? null;
  const currentBindings = useMemo<CreativeHubResourceBinding>(() => ({
    ...rawThreadBindings,
    worldId: rawThreadBindings.worldId ?? productionStatus?.worldId ?? null,
  }), [productionStatus?.worldId, rawThreadBindings]);

  const loadThread = useCallback(async (threadId: string) => {
    const response = await queryClient.fetchQuery({
      queryKey: queryKeys.creativeHub.state(threadId),
      queryFn: () => getCreativeHubThreadState(threadId),
      staleTime: 0,
    });
    const state = response.data;
    return {
      messages: (state?.messages ?? []) as unknown as LangChainMessage[],
      interrupts: state?.interrupts ?? [],
      checkpointId: state?.currentCheckpointId ?? null,
      latestRunId: state?.thread.latestRunId ?? null,
      threadStatus: state?.thread.status,
      latestTurnSummary: state?.metadata?.latestTurnSummary ?? null,
    };
  }, [queryClient]);

  const resolveCheckpointId = useCallback(async (threadId: string, parentMessages: unknown[]) => {
    const response = await getCreativeHubThreadHistory(threadId);
    const history = response.data ?? [];
    const target = JSON.stringify(parentMessages);
    const matched = history.find((item) => JSON.stringify(item.messages) === target);
    return matched?.checkpointId ?? null;
  }, []);

  const runtimeState = useCreativeHubRuntime({
    threadId: activeThreadId,
    resourceBindings: currentBindings,
    runSettings: {
      provider: llm.provider,
      model: llm.model,
      temperature: llm.temperature,
      maxTokens: llm.maxTokens,
    },
    loadThread,
    getCheckpointId: resolveCheckpointId,
    onRefreshState: createCreativeHubStateRefresh(queryClient, activeThreadId),
    diagnostics: stateQuery.data?.data?.diagnostics,
    defaultRuntimeDetailsCollapsed,
  });
  activeInterruptIdRef.current = runtimeState.interrupt?.id ?? null;

  const mutations = useCreativeHubThreadMutations({
    activeThreadId,
    activeThreadIdRef,
    activeThreadSessionRef,
    currentLocationKeyRef,
    activeInterruptIdRef,
    setSearchParams,
    queryClient,
    threads,
    initialThread,
    threadsQueryIsSuccess: threadsQuery.isSuccess,
    initialBindings,
    shouldCreateBoundThread,
    autoCreateThreadKey,
    rawThreadBindings,
    currentBindings,
    productionWorldId: productionStatus?.worldId ?? null,
    interrupt: runtimeState.interrupt,
    clearInterrupt: () => runtimeState.setInterrupt(undefined),
  });

  const latestTurnSummary = runtimeState.latestTurnSummary === undefined
    ? persistedLatestTurnSummary
    : runtimeState.latestTurnSummary;
  const currentCheckpointId = runtimeState.checkpointId ?? stateQuery.data?.data?.currentCheckpointId ?? null;
  const currentNovelTitle = novels.find((novel) => novel.id === currentBindings.novelId)?.title
    ?? productionStatus?.title
    ?? novelSetup?.title
    ?? null;

  const workspacePresentation = useMemo(
    () => resolveCreativeHubWorkspacePresentation({
      thread: currentThread,
      currentNovelTitle,
      interrupt: runtimeState.interrupt,
      isRunning: runtimeState.isRunning,
      diagnostics: stateQuery.data?.data?.diagnostics,
      productionStatus,
      novelSetup,
      latestTurnSummary,
      threadsError: threadsQuery.error,
      stateError: stateQuery.error,
      threadLoadError: runtimeState.threadLoadError,
      novelsError: novelsQuery.error,
      createThreadError: activeThreadId ? null : mutations.createThreadMutation.error,
    }),
    [
      activeThreadId,
      currentNovelTitle,
      currentThread,
      latestTurnSummary,
      mutations.createThreadMutation.error,
      novelSetup,
      novelsQuery.error,
      productionStatus,
      runtimeState.interrupt,
      runtimeState.isRunning,
      runtimeState.threadLoadError,
      stateQuery.data?.data?.diagnostics,
      stateQuery.error,
      threadsQuery.error,
    ],
  );

  const handleQuickAction = useCallback(async (prompt: string) => {
    if (
      !activeThreadId
      || runtimeState.isRunning
      || runtimeState.isThreadLoading
      || Boolean(runtimeState.threadLoadError)
    ) {
      return;
    }
    await runtimeState.sendPrompt(prompt);
  }, [activeThreadId, runtimeState]);

  const handleCreateNovelQuickAction = useCallback(async (title: string) => {
    const normalized = title.trim();
    if (!normalized) {
      return;
    }
    await handleQuickAction(`创建一本小说《${normalized}》。`);
  }, [handleQuickAction]);

  const focusWorkspaceArea = (id: "creative-hub-activity" | "creative-hub-context") => {
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const workspaceActionDisabled = !activeThreadId
    || runtimeState.isRunResultPending
    || runtimeState.isRunning
    || runtimeState.isThreadLoading
    || Boolean(runtimeState.threadLoadError)
    || threadsQuery.isLoading
    || Boolean(threadsQuery.error)
    || stateQuery.isLoading
    || Boolean(stateQuery.error)
    || mutations.bindingPending
    || mutations.approvalPending
    || mutations.createThreadMutation.isPending
    || Boolean(mutations.threadActionPendingId);
  const threadNavigationDisabled = runtimeState.isRunning
    || runtimeState.isThreadLoading
    || threadsQuery.isLoading
    || Boolean(threadsQuery.error)
    || mutations.bindingPending
    || mutations.approvalPending
    || mutations.createThreadMutation.isPending
    || Boolean(mutations.threadActionPendingId);

  const handleWorkspaceRecommendation = () => {
    const recommendation = workspacePresentation.recommendation;
    if (recommendation.action === "retry_threads") {
      void threadsQuery.refetch();
      return;
    }
    if (recommendation.action === "retry_state") {
      void stateQuery.refetch();
      return;
    }
    if (recommendation.action === "retry_thread") {
      runtimeState.retryThreadLoad();
      return;
    }
    if (recommendation.action === "retry_novels") {
      void novelsQuery.refetch();
      return;
    }
    if (recommendation.action === "retry_create_thread") {
      void mutations.requestThreadCreation({
        title: DEFAULT_CREATIVE_HUB_THREAD_TITLE,
        resourceBindings: initialBindings,
      });
      return;
    }
    if (recommendation.action === "send_prompt" && recommendation.prompt) {
      void handleQuickAction(recommendation.prompt);
      return;
    }
    if (recommendation.action === "select_novel" || recommendation.action === "open_production") {
      focusWorkspaceArea("creative-hub-context");
      return;
    }
    focusWorkspaceArea("creative-hub-activity");
  };

  const recommendationPending = (
    workspacePresentation.recommendation.action === "retry_threads" && threadsQuery.isFetching
  ) || (
    workspacePresentation.recommendation.action === "retry_state" && stateQuery.isFetching
  ) || (
    workspacePresentation.recommendation.action === "retry_thread" && runtimeState.isThreadLoading
  ) || (
    workspacePresentation.recommendation.action === "retry_novels" && novelsQuery.isFetching
  ) || (
    workspacePresentation.recommendation.action === "retry_create_thread" && mutations.createThreadMutation.isPending
  );

  const isPreparingWorkspace = threadsQuery.isLoading
    || (mutations.createThreadMutation.isPending && !activeThreadId)
    || Boolean(activeThreadId && (stateQuery.isLoading || runtimeState.isThreadLoading));

  const createNewThread = () => {
    void mutations.requestThreadCreation({
      title: DEFAULT_CREATIVE_HUB_THREAD_TITLE,
      resourceBindings: {},
    });
  };

  return {
    activeThreadId,
    threads,
    novels,
    currentThread,
    currentBindings,
    productionStatus,
    novelSetup,
    latestTurnSummary,
    currentCheckpointId,
    diagnostics: stateQuery.data?.data?.diagnostics,
    modelSummary: {
      provider: llm.provider,
      model: llm.model,
      temperature: llm.temperature,
      maxTokens: llm.maxTokens,
    },
    runtimeState,
    workspacePresentation,
    defaultRuntimeDetailsCollapsed,
    toggleRuntimeDetailsDefault: () => setDefaultRuntimeDetailsCollapsed((value) => !value),
    workspaceActionDisabled,
    threadNavigationDisabled,
    isPreparingWorkspace,
    recommendationPending,
    handleWorkspaceRecommendation,
    handleQuickAction,
    handleCreateNovelQuickAction,
    createNewThread,
    threadsLoading: threadsQuery.isLoading,
    threadsErrorMessage: threadsQuery.error instanceof Error
      ? threadsQuery.error.message
      : threadsQuery.error ? "创作线程加载失败。" : "",
    threadsRetrying: threadsQuery.isFetching,
    retryThreads: () => void threadsQuery.refetch(),
    novelsLoading: novelsQuery.isLoading,
    novelsErrorMessage: novelsQuery.error instanceof Error
      ? novelsQuery.error.message
      : novelsQuery.error ? "小说列表加载失败。" : "",
    novelsRetrying: novelsQuery.isFetching,
    retryNovels: () => void novelsQuery.refetch(),
    approvalNote: mutations.approvalNote,
    setApprovalNote: mutations.setApprovalNote,
    approvalPending: mutations.approvalPending,
    createThreadPending: mutations.createThreadMutation.isPending,
    threadActionPendingId: mutations.threadActionPendingId,
    archiveThread: mutations.archiveThread,
    handleBindingsChange: mutations.handleBindingsChange,
    removeThread: mutations.removeThread,
    handleResolveInterrupt: mutations.handleResolveInterrupt,
    selectThread: mutations.selectThread,
  };
}
