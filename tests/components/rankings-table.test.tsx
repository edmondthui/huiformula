import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { RankingsTable } from "@/components/site/rankings-table";
import type { RankingRow } from "@/lib/dashboard/rankings";

function r(query: string, over: Partial<RankingRow> = {}): RankingRow {
  return { query, page: "https://example.com/a", clicks: 3, impressions: 200, ctr: 0.015, position: 5.2, band: "4-10", previous: { position: 7.2, clicks: 1 }, opportunity: true, ...over };
}
const rows = [
  r("blue shoes", { position: 2.1, band: "1-3", opportunity: false, previous: { position: 1.1, clicks: 5 } }),
  r("red shoes"),
  r("green hats", { position: 14, band: "11-20", previous: "not_in_top_1000" }),
  r("tiny", { position: 40, band: "21+", opportunity: false, impressions: 4, previous: "no_previous_window" }),
];
const bodyRows = () => screen.getAllByRole("row").slice(1);

describe("RankingsTable", () => {
  it("labels positions as average position and shows change, new and unmeasured states", () => {
    render(<RankingsTable rows={rows} />);
    expect(screen.getByRole("columnheader", { name: "Avg. position" })).toBeTruthy();
    const red = within(screen.getByRole("row", { name: /red shoes/ }));
    expect(red.getByText("Up 2.0")).toBeTruthy();
    expect(within(screen.getByRole("row", { name: /blue shoes/ })).getByText("Down 1.0")).toBeTruthy();
    expect(within(screen.getByRole("row", { name: /green hats/ })).getByText("Not in top 1,000 last period")).toBeTruthy();
    expect(within(screen.getByRole("row", { name: /tiny/ })).getByText("Not measured (no earlier period yet)")).toBeTruthy();
  });

  it("filters by band and opportunities", () => {
    render(<RankingsTable rows={rows} />);
    fireEvent.click(screen.getByRole("button", { name: "1–3" }));
    expect(bodyRows()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Opportunities" }));
    expect(bodyRows()).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(bodyRows()).toHaveLength(4);
  });

  it("searches query and page text", () => {
    render(<RankingsTable rows={rows} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search queries" }), { target: { value: "HATS" } });
    expect(bodyRows()).toHaveLength(1);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search queries" }), { target: { value: "zzz" } });
    expect(screen.getByText("No queries match.")).toBeTruthy();
  });

  it("shows the truncation note only when truncated", () => {
    const { rerender } = render(<RankingsTable rows={rows} truncated />);
    expect(screen.getByText("Showing Google's top 1,000 rows for this period.")).toBeTruthy();
    rerender(<RankingsTable rows={rows} />);
    expect(screen.queryByText("Showing Google's top 1,000 rows for this period.")).toBeNull();
  });

  describe("sorting by column header", () => {
    const queries = () => bodyRows().map((row) => within(row).getAllByRole("cell")[0].textContent!.replace("Opportunity", ""));
    const header = (name: string) => screen.getByRole("columnheader", { name: new RegExp(`^${name}`) });
    const sortButton = (name: string) => within(header(name)).getByRole("button");

    it("starts in the server's order, marked as clicks descending", () => {
      render(<RankingsTable rows={rows} />);
      expect(queries()).toEqual(["blue shoes", "red shoes", "green hats", "tiny"]);
      expect(header("Clicks").getAttribute("aria-sort")).toBe("descending");
      expect(header("Query").getAttribute("aria-sort")).toBe("none");
    });

    it("sorts by average position best first, then reverses on a second click", () => {
      render(<RankingsTable rows={rows} />);
      fireEvent.click(sortButton("Avg. position"));
      expect(queries()).toEqual(["blue shoes", "red shoes", "green hats", "tiny"]);
      expect(header("Avg. position").getAttribute("aria-sort")).toBe("ascending");
      expect(header("Clicks").getAttribute("aria-sort")).toBe("none");
      fireEvent.click(sortButton("Avg. position"));
      expect(queries()).toEqual(["tiny", "green hats", "red shoes", "blue shoes"]);
      expect(header("Avg. position").getAttribute("aria-sort")).toBe("descending");
    });

    it("sorts numbers largest first and text A to Z on the first click", () => {
      const mixed = [r("b", { impressions: 10 }), r("c", { impressions: 30 }), r("a", { impressions: 20 })];
      render(<RankingsTable rows={mixed} />);
      fireEvent.click(sortButton("Impressions"));
      expect(queries()).toEqual(["c", "a", "b"]);
      fireEvent.click(sortButton("Query"));
      expect(queries()).toEqual(["a", "b", "c"]);
      fireEvent.click(sortButton("Query"));
      expect(queries()).toEqual(["c", "b", "a"]);
    });

    it("sorts by change biggest gain first and keeps unmeasured rows last in both directions", () => {
      render(<RankingsTable rows={rows} />);
      fireEvent.click(sortButton("Change"));
      expect(queries()).toEqual(["red shoes", "blue shoes", "green hats", "tiny"]);
      fireEvent.click(sortButton("Change"));
      expect(queries()).toEqual(["blue shoes", "red shoes", "green hats", "tiny"]);
    });

    it("keeps the sort while filtering", () => {
      render(<RankingsTable rows={rows} />);
      fireEvent.click(sortButton("Avg. position"));
      fireEvent.click(sortButton("Avg. position"));
      fireEvent.click(screen.getByRole("button", { name: "Opportunities" }));
      expect(queries()).toEqual(["green hats", "red shoes"]);
    });
  });
});
