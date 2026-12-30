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
  readonly projectRostersStatusById: ReadonlyMap<string, OutboxLookupStatus>;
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
  const resolution = resolveConversationProject(conversation, conversationsById);
  return resolution.kind === "project" ? resolution.projectId : null;
}

/**
 * 会話の所属の解決結果 (U-23 R4 必須15)。
 * - "main": メイン会話（またはメイン会話のスレッド）と確認できた
 * - "project": 所属プロジェクトを確認できた
 * - "unknown": 会話自体が未取得、親会話が未取得、または所属を辿れない。
 *   未確認をメイン会話とみなして全体名鑑で検証してはならない。
 */
export type ConversationProjectResolution =
  | { readonly kind: "main" }
  | { readonly kind: "project"; readonly projectId: string }
  | { readonly kind: "unknown" };

export function resolveConversationProject(
  conversation: OutboxConversationSummary | undefined,
  conversationsById: ReadonlyMap<string, OutboxConversationSummary>,
): ConversationProjectResolution {
  if (!conversation) return { kind: "unknown" };
  let current: OutboxConversationSummary | undefined = conversation;
  const seen = new Set<string>();
  while (current) {
    if (seen.has(current.id)) return { kind: "unknown" };
    seen.add(current.id);
    if (current.project_id) return { kind: "project", projectId: current.project_id };
    if (current.scope_type === "main" && !current.parent_conversation_id) return { kind: "main" };
    if (current.scope_type === "project_stream") return { kind: "unknown" };
    if (!current.parent_conversation_id) {
      // 親を持たないのに main でも project_stream でもない会話は所属未確認。
      return current.scope_type === "main" ? { kind: "main" } : { kind: "unknown" };
    }
    current = conversationsById.get(current.parent_conversation_id);
    if (!current) return { kind: "unknown" };
  }
  return { kind: "unknown" };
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
  // U-23 R4 必須18: 取得状態はプロジェクト単位で保持する。無関係な
  // プロジェクトの失敗が、正常なプロジェクトの検証まで error にしない。
  const [projectRostersStatusById, setProjectRostersStatusById] = useState<
    ReadonlyMap<string, OutboxLookupStatus>
  >(new Map());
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
      const isCurrent = () =>
        !controller.signal.aborted && rostersRequestIdRef.current === requestId;
      if (projectIds.size === 0) {
        setProjectRosters(new Map());
        setProjectRostersStatusById(new Map());
        setProjectRostersStatus("success");
        return;
      }
      // この取得対象に含まれないプロジェクトの古い結果は残さない。
      setProjectRosters((prev) => new Map([...prev].filter(([pid]) => projectIds.has(pid))));
      setProjectRostersStatusById(new Map([...projectIds].map((pid) => [pid, "loading" as const])));
      setProjectRostersStatus("loading");
      // U-23 R4 必須18: プロジェクトごとに独立して取得し、成否も個別に
      // 反映する (Promise.all で一括に倒さない)。
      let settled = 0;
      let anyError = false;
      const finishOne = () => {
        settled += 1;
        if (settled === projectIds.size && isCurrent()) {
          setProjectRostersStatus(anyError ? "error" : "success");
        }
      };
      await Promise.all(
        [...projectIds].map(async (pid) => {
          try {
            const assignments = await fetchProjectMembers(pid, controller.signal, fetchFn);
            if (!isCurrent()) return;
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
            setProjectRosters((prev) => new Map(prev).set(pid, roster));
            setProjectRostersStatusById((prev) => new Map(prev).set(pid, "success"));
          } catch {
            if (!isCurrent()) return;
            anyError = true;
            // 取得できない roster は検証不能として、そのプロジェクトだけ
            // error に倒す。他プロジェクトの成功結果は採用したままにする。
            setProjectRostersStatusById((prev) => new Map(prev).set(pid, "error"));
          } finally {
            finishOne();
          }
        }),
      );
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
    projectRostersStatusById,
    projectsById,
    membersLoaded: membersStatus === "success",
    getAdoptedConversations,
    refetchConversations,
    refetchMembers,
  };
}
