import { fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, expect, it, vi } from "vitest";

import type { TFunction } from "../../util/i18n";
import BaseDashlet from "./BaseDashlet";

vi.mock("../../views/MainWindow", () => ({
  MainContext: React.createContext({ api: { events: { emit: vi.fn() } } }),
}));

afterEach(() => vi.unstubAllGlobals());

it("links to web pages and renders the other feed titles as plain text", () => {
  const openUrl = vi.fn();
  vi.stubGlobal("api", { ...window.api, shell: { ...window.api.shell, openUrl } });
  const items = [
    { name: "News article", link: "https://example.com/news" },
    { name: "Local link", link: "file:///tmp/sample.txt" },
    { name: "Malformed link", link: "https://" },
  ].map((item) => ({ ...item, summary: "", imageUrl: undefined, extra: [] }));

  const t = vi.fn() as unknown as TFunction;
  render(<BaseDashlet t={t} title="News" items={items} emptyText="No news" />);

  expect(screen.getAllByRole("link")).toHaveLength(1);
  fireEvent.click(screen.getByRole("link", { name: "News article" }));
  expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://example.com/news");
  expect(screen.getByText("Local link").closest("a")).toBeNull();
  expect(screen.getByText("Malformed link").closest("a")).toBeNull();
});
