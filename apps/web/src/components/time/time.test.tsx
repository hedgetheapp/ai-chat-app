import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  AbsoluteDate,
  ActualDuration,
  ContextualDateTime,
  CumulativeActiveDuration,
  EstimatedDuration,
  FullDateTime,
  OngoingElapsed,
  RelativeElapsed,
  StandardDateTime,
  TaskDateTimezoneNote,
  TimeWithSeconds,
} from "./index";

describe("P8 time display components", () => {
  const sampleInstant = "2026-12-08T05:32:05.000Z"; // 2026-12-08 14:32:05 JST
  const sameDayNow = "2026-12-08T06:00:00.000Z"; // 2026-12-08 15:00:00 JST
  const otherDayNow = "2026-12-09T06:00:00.000Z";
  const nextYearNow = "2027-01-01T00:00:00.000Z";

  it("renders FullDateTime with ISO dateTime attribute and tabular-nums", () => {
    const { container } = render(<FullDateTime value={sampleInstant} timeZone="Asia/Tokyo" />);
    const timeEl = container.querySelector("time");
    expect(timeEl).toHaveAttribute("datetime", sampleInstant);
    expect(timeEl).toHaveClass("tabular-nums");
    expect(timeEl).toHaveTextContent("2026年12月8日 14:32:05");
  });

  it("converts instant to user timeZone when provided", () => {
    const { container } = render(<FullDateTime value={sampleInstant} timeZone="UTC" />);
    const timeEl = container.querySelector("time");
    expect(timeEl).toHaveAttribute("datetime", sampleInstant);
    expect(timeEl).toHaveTextContent("2026年12月8日 05:32:05");
  });

  it("renders TimeWithSeconds for same day, same year, and cross-year", () => {
    const sameDay = render(
      <TimeWithSeconds value={sampleInstant} now={sameDayNow} timeZone="Asia/Tokyo" />,
    );
    expect(sameDay.container.querySelector("time")).toHaveTextContent("14:32:05");
    expect(sameDay.container.querySelector("time")).toHaveAttribute("datetime", sampleInstant);

    const otherDay = render(
      <TimeWithSeconds value={sampleInstant} now={otherDayNow} timeZone="Asia/Tokyo" />,
    );
    expect(otherDay.container.querySelector("time")).toHaveTextContent("12月8日 14:32:05");

    const nextYear = render(
      <TimeWithSeconds value={sampleInstant} now={nextYearNow} timeZone="Asia/Tokyo" />,
    );
    expect(nextYear.container.querySelector("time")).toHaveTextContent("2026年12月8日 14:32:05");
  });

  it("renders StandardDateTime with YYYY年M月D日 HH:mm", () => {
    const { container } = render(<StandardDateTime value={sampleInstant} timeZone="Asia/Tokyo" />);
    const timeEl = container.querySelector("time");
    expect(timeEl).toHaveAttribute("datetime", sampleInstant);
    expect(timeEl).toHaveClass("tabular-nums");
    expect(timeEl).toHaveTextContent("2026年12月8日 14:32");
  });

  it("renders ContextualDateTime with full date-time title", () => {
    const { container } = render(
      <ContextualDateTime value={sampleInstant} now={sameDayNow} timeZone="Asia/Tokyo" />,
    );
    const timeEl = container.querySelector("time");
    expect(timeEl).toHaveAttribute("datetime", sampleInstant);
    expect(timeEl).toHaveAttribute("title", "2026年12月8日 14:32:05");
    expect(timeEl).toHaveTextContent("14:32");
  });

  it("renders AbsoluteDate with YYYY-MM-DD dateTime attribute", () => {
    const { container } = render(<AbsoluteDate value="2026-12-08" />);
    const timeEl = container.querySelector("time");
    expect(timeEl).toHaveAttribute("datetime", "2026-12-08");
    expect(timeEl).toHaveClass("tabular-nums");
    expect(timeEl).toHaveTextContent("2026年12月8日（火）");
  });

  it("renders RelativeElapsed with ISO duration and clamps negative clock skew to 0", () => {
    const { container: c1 } = render(<RelativeElapsed seconds={150} />);
    expect(c1.querySelector("time")).toHaveAttribute("datetime", "PT2M30S");
    expect(c1.querySelector("time")).toHaveTextContent("2分前");

    const { container: c2 } = render(
      <RelativeElapsed from="2026-12-08T05:32:10.000Z" now="2026-12-08T05:32:05.000Z" />,
    );
    expect(c2.querySelector("time")).toHaveAttribute("datetime", "PT0S");
    expect(c2.querySelector("time")).toHaveTextContent("0秒前");
  });

  it("renders OngoingElapsed with ISO duration", () => {
    const { container } = render(
      <OngoingElapsed startedAt="2026-12-08T05:30:00.000Z" now="2026-12-08T05:32:15.000Z" />,
    );
    const timeEl = container.querySelector("time");
    expect(timeEl).toHaveAttribute("datetime", "PT2M15S");
    expect(timeEl).toHaveClass("tabular-nums");
    expect(timeEl).toHaveTextContent("2分");
  });

  it("renders ActualDuration, CumulativeActiveDuration, and EstimatedDuration", () => {
    const actual = render(<ActualDuration seconds={135} />);
    expect(actual.container.querySelector("time")).toHaveAttribute("datetime", "PT2M15S");
    expect(actual.container.querySelector("time")).toHaveTextContent("2分15秒");

    const cumulative = render(<CumulativeActiveDuration seconds={128 * 3600 + 40 * 60} />);
    expect(cumulative.container.querySelector("time")).toHaveAttribute("datetime", "PT128H40M");
    expect(cumulative.container.querySelector("time")).toHaveTextContent("128時間40分");

    const estimated = render(<EstimatedDuration seconds={1500} />);
    expect(estimated.container.querySelector("time")).toHaveAttribute("datetime", "PT25M");
    expect(estimated.container.querySelector("time")).toHaveTextContent("25分");
  });

  it("shows TaskDateTimezoneNote only when timezone is not Asia/Tokyo", () => {
    const { container: tokyoContainer } = render(<TaskDateTimezoneNote timeZone="Asia/Tokyo" />);
    expect(tokyoContainer).toBeEmptyDOMElement();

    render(<TaskDateTimezoneNote timeZone="America/New_York" />);
    expect(screen.getByText("タスクの日付は東京時間（JST）基準です")).toBeInTheDocument();
  });
});
