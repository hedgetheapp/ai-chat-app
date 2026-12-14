import { useEffect, useMemo, useRef, useState } from "react";
import { useProjects } from "../frame";
import {
  fetchConversationsList,
  fetchMembersList,
  type OutboxConversationSummary,
  type OutboxMemberSummary,
} from "./api";

export interface OutboxLookupsState {
  readonly conversationsById: ReadonlyMap<string, OutboxConversationSummary>;
  readonly membersById: ReadonlyMap<string, OutboxMemberSummary>;
  readonly activeMembers: readonly OutboxMemberSummary[];
  readonly projectsById: ReadonlyMap<string, ReturnType<typeof useProjects>["projects"][number]>;
  readonly membersLoaded: boolean;
}

/**
 * 会話一覧とメンバー一覧を取得するフック（判断3・4）。
 * 取得に失敗しても S21 本体（IDB スナップショットに基づく一覧・操作）は止めない。
 */
export function useOutboxLookups(fetchFn: typeof fetch = globalThis.fetch): OutboxLookupsState {
  const { projects } = useProjects();
  const [conversations, setConversations] = useState<readonly OutboxConversationSummary[]>([]);
  const [members, setMembers] = useState<readonly OutboxMemberSummary[]>([]);
  const [membersLoaded, setMembersLoaded] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;

    void Promise.all([
      fetchConversationsList(controller.signal, fetchFn),
      fetchMembersList(controller.signal, fetchFn),
    ]).then(([convResult, membersResult]) => {
      if (controller.signal.aborted) return;
      if (convResult.ok) {
        setConversations(convResult.conversations);
      }
      if (membersResult.ok) {
        setMembers(membersResult.members);
        setMembersLoaded(true);
      }
    });

    return () => {
      controller.abort();
    };
  }, [fetchFn]);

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

  const activeMembers = useMemo(() => members.filter((member) => !member.is_archived), [members]);

  const projectsById = useMemo(() => {
    const map = new Map<string, (typeof projects)[number]>();
    for (const project of projects) {
      map.set(project.id, project);
    }
    return map;
  }, [projects]);

  return {
    conversationsById,
    membersById,
    activeMembers,
    projectsById,
    membersLoaded,
  };
}
