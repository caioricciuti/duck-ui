import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeShare } from "@/lib/share";

/**
 * Links come from strangers and their SQL would run on the active connection,
 * so opening one must never execute anything, whatever the link asks for.
 */

const store = vi.hoisted(() => ({
  isInitialized: true,
  createTab: vi.fn(() => "tab-1"),
  executeQuery: vi.fn(),
  updateTabChartConfig: vi.fn(),
}));

vi.mock("@/store", () => ({ useDuckStore: { getState: () => store } }));
vi.mock("@/lib/stores/toast.svelte", () => ({ success: vi.fn(), error: vi.fn() }));

async function open(search: string, hash = "") {
  vi.stubGlobal("window", {
    location: { origin: "https://duck.test", pathname: "/", search, hash },
    history: { replaceState: vi.fn() },
  });
  // The module remembers that it already read the URL.
  vi.resetModules();
  const { loadQueryFromURL } = await import("@/lib/urlLoaders");
  loadQueryFromURL();
  await vi.waitFor(() => expect(store.createTab).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(10_000);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("loadQueryFromURL", () => {
  it("opens a #s= link without running it, even with autoRun", async () => {
    const encoded = await encodeShare({
      v: 2,
      type: "sql",
      title: "Shared",
      sql: "DROP TABLE t",
      autoRun: true,
    });
    await open("", `#s=${encoded}`);
    expect(store.createTab).toHaveBeenCalledWith("sql", "DROP TABLE t", "Shared");
    expect(store.executeQuery).not.toHaveBeenCalled();
  });

  it("opens a ?query= link without running it, even with execute=true", async () => {
    await open(`?query=${encodeURIComponent(btoa("DROP TABLE t"))}&execute=true`);
    expect(store.createTab).toHaveBeenCalledWith("sql", "DROP TABLE t");
    expect(store.executeQuery).not.toHaveBeenCalled();
  });
});
