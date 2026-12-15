import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useProjects } from "../frame";
import {
  type FetchConversationsResult,
  type FetchMembersResult,
  fetchConversationsList,
  fetchMembersList,
  type OutboxConversationSummary,
  type OutboxMemberSummary,
} from "./api";

export type OutboxLookupStatus = "loading" | "success" | "error";

export interface RefetchConversationsResult extends FetchConversationsResult {
  readonly adopted: boolean;
}

export interface AdoptedConversationsSnapshot {
  readonly status: OutboxLookupStatus;
  readonly conversations: readonly OutboxConversationSummary[];
}

export interface OutboxLookupsState {
  readonly conversations: readonly OutboxConversationSummary[];
  readonly conversationsById: ReadonlyMap<string, OutboxConversationSummary>;
  readonly conversationsStatus: OutboxLookupStatus;
  readonly membersById: ReadonlyMap<string, OutboxMemberSummary>;
  readonly activeMembers: readonly OutboxMemberSummary[];
  readonly membersStatus: OutboxLookupStatus;
  readonly projectsById: ReadonlyMap<string, ReturnType<typeof useProjects>["projects"][number]>;
  readonly membersLoaded: boolean;
  readonly getAdoptedConversations: () => AdoptedConversationsSnapshot;
  readonly refetchConversations: () => Promise<RefetchConversationsResult>;
  readonly refetchMembers: () => Promise<FetchMembersResult>;
}

/**
 * 会話一覧とメンバー一覧を独立に取得・再取得するフック（判断変更1・I-2・I-3・I-4）。
 * 一方の遅延・失敗を他方へ波及させず、取得に失敗しても S21 本体は止めない。
 */
export function useOutboxLookups(fetchFn: typeof fetch = globalThis.fetch): OutboxLookupsState {
  const { projects } = useProjects();
  const [conversations, setConversations] = useState<readonly OutboxConversationSummary[]>([]);
  const [conversationsStatus, setConversationsStatus] = useState<OutboxLookupStatus>("loading");
  const [members, setMembers] = useState<readonly OutboxMemberSummary[]>([]);
  const [membersStatus, setMembersStatus] = useState<OutboxLookupStatus>("loading");

  const convControllerRef = useRef<AbortController | null>(null);
  const convRequestIdRef = useRef(0);
  const adoptedConversationsRef = useRef<AdoptedConversationsSnapshot>({
    status: "loading",
    conversations: [],
  });
  const membersControllerRef = useRef<AbortController | null>(null);
  const membersRequestIdRef = useRef(0);

  const getAdoptedConversations = useCallback(
    (): AdoptedConversationsSnapshot => adoptedConversationsRef.current,
    [],
  );

  const refetchConversations = useCallback(async (): Promise<RefetchConversationsResult> => {
    convControllerRef.current?.abort();
    const controller = new AbortController();
    convControllerRef.current = controller;
    const requestId = convRequestIdRef.current + 1;
    convRequestIdRef.current = requestId;

    adoptedConversationsRef.current = {
      status: "loading",
      conversations: adoptedConversationsRef.current.conversations,
    };
    setConversationsStatus("loading");
    const result = await fetchConversationsList(controller.signal, fetchFn);
    if (controller.signal.aborted || convRequestIdRef.current !== requestId) {
      return { ...result, adopted: false };
    }
    if (result.ok) {
      adoptedConversationsRef.current = {
        status: "success",
        conversations: result.conversations,
      };
      setConversations(result.conversations);
      setConversationsStatus("success");
    } else {
      adoptedConversationsRef.current = {
        status: "error",
        conversations: adoptedConversationsRef.current.conversations,
      };
      setConversationsStatus("error");
    }
    return { ...result, adopted: true };
  }, [fetchFn]);

  const refetchMembers = useCallback(async (): Promise<FetchMembersResult> => {
    membersControllerRef.current?.abort();
    const controller = new AbortController();
    membersControllerRef.current = controller;
    const requestId = membersRequestIdRef.current + 1;
    membersRequestIdRef.current = requestId;

    setMembersStatus("loading");
    const result = await fetchMembersList(controller.signal, fetchFn);
    if (controller.signal.aborted || membersRequestIdRef.current !== requestId) {
      return result;
    }
    if (result.ok) {
      setMembers(result.members);
      setMembersStatus("success");
    } else {
      setMembersStatus("error");
    }
    return result;
  }, [fetchFn]);

  useEffect(() => {
    void refetchConversations();
    return () => {
      convControllerRef.current?.abort();
    };
  }, [refetchConversations]);

  useEffect(() => {
    void refetchMembers();
    return () => {
      membersControllerRef.current?.abort();
    };
  }, [refetchMembers]);

  const conversationsById = useMemo(() => {
    const map = new Map<string, OutboxConversationSummary>();
    for (const conv of conversations) {
      map.set(conv.id, conv);
    }
    return map;
  }, [conversations]);

  const membersById = useMemo(() => {
    const map = new Map<string, OutboxMemberSummary>();
    for (const member of members) {
      map.set(member.id, member);
    }
    return map;
  }, [members]);

  const activeMembers = useMemo(
    () => (membersStatus === "success" ? members.filter((member) => !member.is_archived) : []),
    [members, membersStatus],
  );

  const projectsById = useMemo(() => {
    const map = new Map<string, (typeof projects)[number]>();
    for (const project of projects) {
      map.set(project.id, project);
    }
    return map;
  }, [projects]);

  return {
    conversations,
    conversationsById,
    conversationsStatus,
    membersById,
    activeMembers,
    membersStatus,
    projectsById,
    membersLoaded: membersStatus === "success",
    getAdoptedConversations,
    refetchConversations,
    refetchMembers,
  };
}
