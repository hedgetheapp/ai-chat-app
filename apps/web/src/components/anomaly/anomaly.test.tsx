import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FetchErrorView, OfflineNotice, StatusBanner } from "./index";

describe("P11 common anomaly components", () => {
  afterEach(() => {
    cleanup();
  });
  it("renders StatusBanner with neutral surface, strong border, and slots", () => {
    render(
      <StatusBanner title="認証停止" actions={<button type="button">再ログイン</button>}>
        セッションの有効期限が切れました。
      </StatusBanner>,
    );

    const banner = screen.getByRole("status");
    expect(banner.className).toContain("bg-surface");
    expect(banner.className).toContain("border-border-strong");
    expect(banner.className).toContain("py-[var(--banner-padding-block)]");
    expect(banner.className).toContain("px-[var(--banner-padding-inline)]");
    expect(screen.getByText("認証停止")).toBeInTheDocument();
    expect(screen.getByText("セッションの有効期限が切れました。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "再ログイン" })).toBeInTheDocument();
  });

  it("renders FetchErrorView initial failure variant with retry handler", () => {
    const onRetry = vi.fn();
    render(<FetchErrorView variant="initial" target="プロジェクト" onRetry={onRetry} />);

    expect(screen.getByRole("alert")).toHaveTextContent("プロジェクトを取得できませんでした");
    fireEvent.click(screen.getByRole("button", { name: "再取得" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders FetchErrorView update failure variant above preserved children with absolute timestamp", () => {
    const onRetry = vi.fn();
    render(
      <FetchErrorView
        variant="update"
        target="プロジェクト"
        lastFetchedAt="2026-12-13T05:00:00.000Z"
        onRetry={onRetry}
      >
        <div data-testid="preserved-list">保持済みアイテム</div>
      </FetchErrorView>,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("最新のプロジェクトを取得できません。");
    expect(alert).toHaveTextContent("最終取得");
    expect(alert.querySelector("time")?.getAttribute("dateTime")).toBe("2026-12-13T05:00:00.000Z");
    expect(screen.getByTestId("preserved-list")).toHaveTextContent("保持済みアイテム");
  });

  it("renders OfflineNotice in global C1 form and scoped area form", () => {
    const { rerender } = render(<OfflineNotice />);
    expect(screen.getByTestId("offline-banner")).toHaveTextContent("ネットワークに接続できません");

    rerender(<OfflineNotice target="会話" lastFetchedAt="2026-12-13T05:00:00.000Z" />);
    const notice = screen.getByTestId("offline-notice");
    expect(notice).toHaveTextContent("オフライン。前回取得した会話を表示中");
    expect(notice).toHaveTextContent("最終取得");
  });
});
