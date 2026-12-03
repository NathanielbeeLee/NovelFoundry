import { useCallback, useEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import { useMutation, type QueryClient } from "@tanstack/react-query";
import type { SetURLSearchParams } from "react-router-dom";
import type { ApiResponse } from "@novelfoundry/shared/types/api";
import type {
  CreativeHubInterrupt,
  CreativeHubResourceBinding,
  CreativeHubThread,
} from "@novelfoundry/shared/types/creativeHub";
import {
  createCreativeHubThread,
  deleteCreativeHubThread,
  resolveCreativeHubInterrupt,
  updateCreativeHubThread,
} from "@/api/creativeHub";
import { queryKeys } from "@/api/queryKeys";
import { toast } from "@/components/ui/toast";
import {
  applyCreativeHubBindingPatch,
  applyCreativeHubBindingsToSearch,
} from "../routing/creativeHubRouteBindings";

export const DEFAULT_CREATIVE_HUB_THREAD_TITLE = "\u65b0\u5bf9\u8bdd";
const pendingAutoCreateThreadKeys = new Set<string>();

interface UseCreativeHubThreadMutationsOptions {
  activeThreadId: string;
  activeThreadIdRef: MutableRefObject<string>;
  activeThreadSessionRef: MutableRefObject<number>;
  currentLocationKeyRef: MutableRefObject<string>;
  activeInterruptIdRef: MutableRefObject<string | null>;
  setSearchParams: SetURLSearchParams;
  queryClient: QueryClient;
  threads: CreativeHubThread[];
  initialThread: CreativeHubThread | null | undefined;
  threadsQueryIsSuccess: boolean;
  initialBindings: CreativeHubResourceBinding;
  shouldCreateBoundThread: boolean;
  autoCreateThreadKey: string;
  rawThreadBindings: CreativeHubResourceBinding;
  currentBindings: CreativeHubResourceBinding;
  productionWorldId: string | null;
  interrupt: CreativeHubInterrupt | undefined;
  clearInterrupt: () => void;
}

export function useCreativeHubThreadMutations({
  activeThreadId,
  activeThreadIdRef,
  activeThreadSessionRef,
  currentLocationKeyRef,
  activeInterruptIdRef,
  setSearchParams,
  queryClient,
  threads,
  initialThread,
  threadsQueryIsSuccess,
  initialBindings,
  shouldCreateBoundThread,
  autoCreateThreadKey,
  rawThreadBindings,
  currentBindings,
  productionWorldId,
  interrupt,
  clearInterrupt,
}: UseCreativeHubThreadMutationsOptions) {
  const createOriginThreadIdRef = useRef(activeThreadId);
  const createOriginSessionRef = useRef(0);
  const createOriginLocationKeyRef = useRef(currentLocationKeyRef.current);
  const createThreadInFlightRef = useRef(false);
  const threadActionInFlightRef = useRef(false);
  const bindingInFlightRef = useRef(false);
  const approvalInFlightRef = useRef(false);

  const [approvalNote, setApprovalNote] = useState("");
  const [threadActionPendingId, setThreadActionPendingId] = useState("");
  const [bindingPending, setBindingPending] = useState(false);
  const [approvalPending, setApprovalPending] = useState(false);

  useEffect(() => {
    setApprovalNote("");
  }, [activeThreadId]);

  const createThreadMutation = useMutation({
    mutationFn: createCreativeHubThread,
    onSuccess: async (response, variables) => {
      const threadId = response.data?.id;
      queryClient.setQueryData<ApiResponse<CreativeHubThread[]>>(queryKeys.creativeHub.threads, (previous) => {
        const createdThread = response.data;
        if (!createdThread) {
          return previous;
        }
        const existingThreads = previous?.data ?? [];
        if (existingThreads.some((thread) => thread.id === createdThread.id)) {
          return previous;
        }
        return previous
          ? { ...previous, data: [createdThread, ...existingThreads] }
          : {
            success: true,
            data: [createdThread],
            message: "Creative Hub thread list updated.",
          };
      });
      await queryClient.invalidateQueries({ queryKey: queryKeys.creativeHub.threads });
      if (
        threadId
        && activeThreadIdRef.current === createOriginThreadIdRef.current
        && activeThreadSessionRef.current === createOriginSessionRef.current
        && currentLocationKeyRef.current === createOriginLocationKeyRef.current
      ) {
        setSearchParams((prev) => {
          const next = applyCreativeHubBindingsToSearch(prev, variables?.resourceBindings ?? {});
          next.set("threadId", threadId);
          return next;
        }, { replace: true });
      }
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "创作线程创建失败，请重试。");
    },
  });

  const requestThreadCreation = useCallback(async (
    input: Parameters<typeof createCreativeHubThread>[0],
  ) => {
    if (createThreadInFlightRef.current) {
      return;
    }
    createThreadInFlightRef.current = true;
    createOriginThreadIdRef.current = activeThreadIdRef.current;
    createOriginSessionRef.current = activeThreadSessionRef.current;
    createOriginLocationKeyRef.current = currentLocationKeyRef.current;
    try {
      await createThreadMutation.mutateAsync(input);
    } catch {
      // 失败提示由 mutation 的 onError 统一处理。
    } finally {
      createThreadInFlightRef.current = false;
    }
  }, [activeThreadIdRef, activeThreadSessionRef, createThreadMutation, currentLocationKeyRef]);

  const autoCreateThread = useCallback(() => {
    if (!threadsQueryIsSuccess) {
      return;
    }
    if (createThreadMutation.isPending || createThreadMutation.isError) {
      return;
    }
    if (pendingAutoCreateThreadKeys.has(autoCreateThreadKey)) {
      return;
    }
    pendingAutoCreateThreadKeys.add(autoCreateThreadKey);
    void requestThreadCreation({
      title: DEFAULT_CREATIVE_HUB_THREAD_TITLE,
      resourceBindings: shouldCreateBoundThread ? initialBindings : {},
    }).finally(() => {
      pendingAutoCreateThreadKeys.delete(autoCreateThreadKey);
    });
  }, [
    autoCreateThreadKey,
    createThreadMutation,
    initialBindings,
    requestThreadCreation,
    shouldCreateBoundThread,
    threadsQueryIsSuccess,
  ]);

  useEffect(() => {
    if (activeThreadId) return;
    if (!threadsQueryIsSuccess) return;
    if (initialThread) {
      setSearchParams((prev) => {
        const next = applyCreativeHubBindingsToSearch(prev, initialThread.resourceBindings);
        next.set("threadId", initialThread.id);
        return next;
      }, { replace: true });
    }
  }, [activeThreadId, initialThread, setSearchParams, threadsQueryIsSuccess]);

  useEffect(() => {
    if (activeThreadId) return;
    if (!threadsQueryIsSuccess) return;
    if (initialThread) return;
    autoCreateThread();
  }, [activeThreadId, autoCreateThread, initialThread, threadsQueryIsSuccess]);

  useEffect(() => {
    if (!activeThreadId || !productionWorldId || rawThreadBindings.worldId === productionWorldId) {
      return;
    }
    void updateCreativeHubThread(activeThreadId, {
      resourceBindings: {
        ...rawThreadBindings,
        worldId: productionWorldId,
      },
    }).then(async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.creativeHub.threads });
      await queryClient.invalidateQueries({ queryKey: queryKeys.creativeHub.state(activeThreadId) });
      await queryClient.invalidateQueries({ queryKey: queryKeys.creativeHub.history(activeThreadId) });
    }).catch((error: unknown) => {
      if (activeThreadIdRef.current === activeThreadId) {
        toast.error(error instanceof Error ? error.message : "世界观绑定同步失败，请重新加载当前线程后重试。");
      }
    });
  }, [activeThreadId, activeThreadIdRef, productionWorldId, queryClient, rawThreadBindings]);

  const archiveThread = async (threadId: string, archived: boolean) => {
    if (threadActionInFlightRef.current) {
      return;
    }
    threadActionInFlightRef.current = true;
    setThreadActionPendingId(threadId);
    try {
      await updateCreativeHubThread(threadId, { archived });
      await queryClient.invalidateQueries({ queryKey: queryKeys.creativeHub.threads });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "线程归档操作失败，请重试。");
    } finally {
      threadActionInFlightRef.current = false;
      setThreadActionPendingId("");
    }
  };

  const handleBindingsChange = useCallback(async (patch: Partial<CreativeHubResourceBinding>) => {
    if (!activeThreadId || bindingInFlightRef.current) {
      return;
    }
    bindingInFlightRef.current = true;
    const bindingThreadId = activeThreadId;
    const bindingThreadSession = activeThreadSessionRef.current;
    const nextBindings = applyCreativeHubBindingPatch(currentBindings, patch);
    setBindingPending(true);
    try {
      await updateCreativeHubThread(bindingThreadId, { resourceBindings: nextBindings });
      await queryClient.invalidateQueries({ queryKey: queryKeys.creativeHub.threads });
      await queryClient.invalidateQueries({ queryKey: queryKeys.creativeHub.state(bindingThreadId) });
      await queryClient.invalidateQueries({ queryKey: queryKeys.creativeHub.history(bindingThreadId) });
      if (
        activeThreadIdRef.current === bindingThreadId
        && activeThreadSessionRef.current === bindingThreadSession
      ) {
        setSearchParams((prev) => {
          const next = applyCreativeHubBindingsToSearch(prev, nextBindings);
          next.set("threadId", bindingThreadId);
          return next;
        }, { replace: true });
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "小说工作区切换失败，请重试。");
    } finally {
      bindingInFlightRef.current = false;
      setBindingPending(false);
    }
  }, [activeThreadId, activeThreadIdRef, activeThreadSessionRef, currentBindings, queryClient, setSearchParams]);

  const removeThread = async (threadId: string) => {
    if (threadActionInFlightRef.current) {
      return;
    }
    threadActionInFlightRef.current = true;
    setThreadActionPendingId(threadId);
    try {
      await deleteCreativeHubThread(threadId);
      queryClient.setQueryData<ApiResponse<CreativeHubThread[]>>(queryKeys.creativeHub.threads, (previous) => (
        previous?.data
          ? { ...previous, data: previous.data.filter((thread) => thread.id !== threadId) }
          : previous
      ));
      if (activeThreadIdRef.current === threadId) {
        setSearchParams((prev) => {
          const next = applyCreativeHubBindingsToSearch(prev, {});
          next.delete("threadId");
          return next;
        }, { replace: true });
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.creativeHub.threads });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "创作线程删除失败，请重试。");
    } finally {
      threadActionInFlightRef.current = false;
      setThreadActionPendingId("");
    }
  };

  const handleResolveInterrupt = async (action: "approve" | "reject") => {
    if (!activeThreadId || !interrupt?.id || approvalInFlightRef.current) return;
    approvalInFlightRef.current = true;
    const interruptThreadId = activeThreadId;
    setApprovalPending(true);
    try {
      await resolveCreativeHubInterrupt(interruptThreadId, interrupt.id, {
        action,
        note: approvalNote.trim() || undefined,
      });
      await queryClient.invalidateQueries({ queryKey: queryKeys.creativeHub.state(interruptThreadId) });
      await queryClient.invalidateQueries({ queryKey: queryKeys.creativeHub.history(interruptThreadId) });
      await queryClient.invalidateQueries({ queryKey: queryKeys.creativeHub.threads });
      if (
        activeThreadIdRef.current === interruptThreadId
        && activeInterruptIdRef.current === interrupt.id
      ) {
        setApprovalNote("");
        clearInterrupt();
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "待确认操作提交失败，请重试。");
    } finally {
      approvalInFlightRef.current = false;
      setApprovalPending(false);
    }
  };

  const selectThread = useCallback((threadId: string) => {
    const selectedThread = threads.find((thread) => thread.id === threadId);
    setSearchParams((prev) => {
      const next = selectedThread
        ? applyCreativeHubBindingsToSearch(prev, selectedThread.resourceBindings)
        : new URLSearchParams(prev);
      next.set("threadId", threadId);
      return next;
    }, { replace: true });
  }, [setSearchParams, threads]);

  return {
    approvalNote,
    setApprovalNote,
    threadActionPendingId,
    bindingPending,
    approvalPending,
    createThreadMutation,
    requestThreadCreation,
    archiveThread,
    handleBindingsChange,
    removeThread,
    handleResolveInterrupt,
    selectThread,
  };
}
