import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchProjectMembers } from "../conversation/api";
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
  readonly projectRostersById: ReadonlyMap<string, readonly OutboxMemberSummary[]>;
  readonly projectRostersStatus: OutboxLookupStatus;
  readonly projectsById: ReadonlyMap<string, ReturnType<typeof useProjects>["projects"][number]>;
  readonly membersLoaded: boolean;
  readonly getAdoptedConversations: () => AdoptedConversationsSnapshot;
  readonly refetchConversations: () => Promise<RefetchConversationsResult>;
  readonly refetchMembers: () => Promise<FetchMembersResult>;
}

/**
 * 会話が属するプロジェクト ID。プロジェクト会話は自身の project_id を持ち、
 * プロジェクトのスレッドは親会話経由で辿る (U-23 R3 必須15)。
 */
export function projectIdForConversation(
  conversation: OutboxConversationSummary | undefined,
  conversationsById: ReadonlyMap<string, OutboxConversationSummary>,
): string | null {
  if (!conversation) return null;
  if (conversation.project_id) return conversation.project_id;
  if (conversation.parent_conversation_id) {
    return conversationsById.get(conversation.parent_conversation_id)?.project_id ?? null;
  }
  return null;
}

/** 複数の取得状態を「最も進んでいないもの」に合わせる（検証は未完了側へ倒す）。 */
export function combineLookupStatus(
  a: OutboxLookupStatus,
  b: OutboxLookupStatus,
): OutboxLookupStatus {
  if (a === "error" || b === "error") return "error";
  if (a === "loading" || b === "loading") return "loading";
  return "success";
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
  // U-23 R3 必須15: プロジェクト会話（とそのスレッド）の修正再送は、名鑑の
  // アーカイブ状態ではなく「有効な配属一覧」で宛先を検証する。そのための
  // プロジェクト別 roster を会話一覧に連動して取得する。
  const [projectRosters, setProjectRosters] = useState<
    ReadonlyMap<string, readonly OutboxMemberSummary[]>
  >(new Map());
  const [projectRostersStatus, setProjectRostersStatus] = useState<OutboxLookupStatus>("loading");
  const rostersControllerRef = useRef<AbortController | null>(null);
  const rostersRequestIdRef = useRef(0);

  const loadProjectRosters = useCallback(
    async (convs: readonly OutboxConversationSummary[]): Promise<void> => {
      const byId = new Map(convs.map((c) => [c.id, c]));
      const projectIds = new Set<string>();
      for (const conv of convs) {
        const pid = projectIdForConversation(conv, byId);
        if (pid) projectIds.add(pid);
      }
      rostersControllerRef.current?.abort();
      const controller = new AbortController();
      rostersControllerRef.current = controller;
      const requestId = rostersRequestIdRef.current + 1;
      rostersRequestIdRef.current = requestId;
      if (projectIds.size === 0) {
        setProjectRosters(new Map());
        setProjectRostersStatus("success");
        return;
      }
      setProjectRostersStatus("loading");
      try {
        const entries = await Promise.all(
          [...projectIds].map(async (pid) => {
            const assignments = await fetchProjectMembers(pid, controller.signal, fetchFn);
            const seen = new Set<string>();
            const roster: OutboxMemberSummary[] = [];
            for (const a of assignments) {
              if (
                a.project_id === pid &&
                a.is_active &&
                a.member_id === a.member.id &&
                !a.member.is_archived &&
                !seen.has(a.member.id)
              ) {
                seen.add(a.member.id);
                roster.push({
                  id: a.member.id,
                  name: a.member.name,
                  is_archived: a.member.is_archived,
                });
              }
            }
            return [pid, roster] as const;
          }),
        );
        if (controller.signal.aborted || rostersRequestIdRef.current !== requestId) return;
        setProjectRosters(new Map(entries));
        setProjectRostersStatus("success");
      } catch {
        if (controller.signal.aborted || rostersRequestIdRef.current !== requestId) return;
        // 取得できない roster は「有効な宛先なし」ではなく検証不能として
        // error に倒し、確定を止める（画面側が status を合成する）。
        setProjectRostersStatus("error");
      }
    },
    [fetchFn],
  );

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
      void loadProjectRosters(result.conversations);
    } else {
      adoptedConversationsRef.current = {
        status: "error",
        conversations: adoptedConversationsRef.current.conversations,
      };
      setConversationsStatus("error");
    }
    return { ...result, adopted: true };
  }, [fetchFn, loadProjectRosters]);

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
      // メンバーの再取得に合わせて配属 roster も取り直す（配属解除が
      // 名鑑の変化なしに起きていても、再取得操作で検証へ反映される）。
      void loadProjectRosters(adoptedConversationsRef.current.conversations);
    } else {
      setMembersStatus("error");
    }
    return result;
  }, [fetchFn, loadProjectRosters]);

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

  useEffect(
    () => () => {
      rostersControllerRef.current?.abort();
    },
    [],
  );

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
    projectRostersById: projectRosters,
    projectRostersStatus,
    projectsById,
    membersLoaded: membersStatus === "success",
    getAdoptedConversations,
    refetchConversations,
    refetchMembers,
  };
}
