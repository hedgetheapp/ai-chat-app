import { useEffect, useState } from "react";
import type { OutboxEngine } from "../../lib/outbox";
import { useOnlineStatus } from "../online-status";
import { OutboxProvider, useOutboxPendingCount, useOutboxSnapshot } from "../outbox-context";
import { useProvidersStatus } from "../providers-status";
import { useRunnerStatus } from "../runner-status";
import { PreviewFrame } from "./preview-frame";
import type { PreviewStatus } from "./status";

// The receiving staging host owns the session/authorization boundary and
// the isolated transport. Nothing here can grant an identity or permissions.
export type Sources = {
  runner: ReturnType<typeof useRunnerStatus>;
  outbox: ReturnType<typeof useOutboxSnapshot>;
  providers: ReturnType<typeof useProvidersStatus>;
};
export interface PreviewHost {
  readonly fetchFixture: typeof fetch;
  /** Recheck existing owner session AND scope. Reject/errors and revoked access deny. */
  authorize: () => boolean | Promise<boolean>;
  /** A dedicated, synthetic OutboxEngine, never the ordinary user's store. */
  fixtureEngine: OutboxEngine;
  /** Must refer to an isolated same-origin fixture API for the existing hooks. */
  assertFixtureBackend: () => boolean | Promise<boolean>;
  /** Projection only; use the existing evaluated categories, not new thresholds.
   * On fetch failure retain the last good fetched snapshot; absent stays unknown. */
  project: (
    sources: Sources,
  ) => Pick<
    PreviewStatus,
    "vmOffline" | "vmMinutes" | "lastGood" | "failed" | "cold" | "paused" | "runnerLabel"
  >;
  /** Revalidate synthetic feeds using their existing retry methods. Never send or replay outbox items. */
  retry: (sources: Sources) => void;
  /** Invalidate on sign-out/target revocation; emit only after checking the
   * actual session. Eager check on subscribe avoids check-to-subscribe gap. */
  subscribe: (onInvalidated: () => void) => () => void;
}
function SourcesView({ host }: { host: PreviewHost }) {
  const runner = useRunnerStatus({ fetchFn: host.fetchFixture });
  const pending = useOutboxPendingCount();
  const outbox = useOutboxSnapshot();
  const providers = useProvidersStatus("/__ui-v2-preview", { fetchFn: host.fetchFixture });
  const browserOnline = useOnlineStatus();
  const count = pending.status === "ready" && pending.state.available ? pending.state.count : null;
  return (
    <PreviewFrame
      source={{
        ...host.project({ runner, outbox, providers }),
        browserOnline,
        pending,
        count,
        noProviders: providers.hasZeroEnabledProviders === true,
      }}
      retrySource={() => host.retry({ runner, outbox, providers })}
    />
  );
}
export function PreviewBoundary({ host }: { host?: PreviewHost }) {
  const [verified, setVerified] = useState<PreviewHost | null>(null);
  useEffect(() => {
    setVerified(null);
    if (!host) return;
    let live = true,
      epoch = 0;
    const validate = () => {
      const e = ++epoch;
      setVerified(null);
      void (async () =>
        (await host.authorize()) === true && (await host.assertFixtureBackend()) === true)()
        .then((ok) => {
          if (live && epoch === e) setVerified(ok ? host : null);
        })
        .catch(() => {
          if (live && epoch === e) setVerified(null);
        });
    };
    const off = host.subscribe(validate);
    validate();
    return () => {
      live = false;
      off();
    };
  }, [host]);
  if (!host || verified !== host)
    return (
      <p>
        プレビューのアクセス権と隔離環境を確認できません。<a href="/">通常画面に戻る</a>
      </p>
    );
  return (
    <OutboxProvider engine={host.fixtureEngine}>
      <SourcesView host={host} />
    </OutboxProvider>
  );
}
