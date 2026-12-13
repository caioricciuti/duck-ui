import { afterEach, describe, expect, it, vi } from "vitest";
import type { SealedKey } from "@/services/persistence/crypto";

/**
 * Data from before profiles existed moves into the first profile. When that
 * profile has a password there is no stored key to encrypt with, and saving
 * without one drops the credentials silently.
 */

const saved = vi.hoisted(() => ({
  sealed: undefined as SealedKey | undefined,
  saveConnection: vi.fn(),
}));

vi.mock("@/store", () => ({ useDuckStore: {}, startAutoSave: vi.fn() }));
vi.mock("@/services/persistence/systemDb", () => ({ initializeSystemDb: vi.fn() }));
vi.mock("@/services/persistence/repositories/profileRepository", () => ({ listProfiles: vi.fn() }));
vi.mock("@/services/persistence/repositories/workspaceRepository", () => ({
  saveWorkspace: vi.fn(),
}));
vi.mock("@/services/persistence/repositories/queryHistoryRepository", () => ({
  addHistoryEntry: vi.fn(),
}));
vi.mock("@/services/persistence/repositories/aiConfigRepository", () => ({
  saveProviderConfig: vi.fn(),
  saveConversation: vi.fn(),
}));
vi.mock("@/services/persistence/repositories/settingsRepository", () => ({ setSetting: vi.fn() }));
vi.mock("@/services/persistence/repositories/connectionRepository", () => ({
  saveConnection: saved.saveConnection,
}));
vi.mock("@/services/persistence/crypto", async (original) => ({
  ...(await original<typeof import("@/services/persistence/crypto")>()),
  loadKeyForProfile: vi.fn(async () => ({ sealed: saved.sealed })),
}));

import { migrateFromLocalStorage } from "@/lib/boot";
import { scrubLegacyStorage } from "@/services/persistence/cleanup";
import { decrypt, encrypt, generateEncryptionKey, sealKey } from "@/services/persistence/crypto";

const legacy = JSON.stringify({
  state: {
    connectionList: {
      connections: [{ id: "c1", name: "Server", scope: "External", password: "secret" }],
    },
    duckBrain: { providerConfigs: { openai: { modelId: "m", apiKey: "sk-1" } } },
    tabs: [{ id: "t1", content: "SELECT 1" }],
  },
});

function stubStorage(entries: Record<string, string>) {
  const items = new Map(Object.entries(entries));
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => items.get(name) ?? null,
    setItem: (name: string, value: string) => void items.set(name, value),
    removeItem: (name: string) => void items.delete(name),
  });
  return items;
}

afterEach(() => {
  vi.unstubAllGlobals();
  saved.saveConnection.mockReset();
});

describe("migrateFromLocalStorage", () => {
  it("encrypts with the sealed key, then deletes the plain text original", async () => {
    const items = stubStorage({ "duck-ui-storage": legacy });
    const key = await generateEncryptionKey();
    saved.sealed = await sealKey(key, "hunter22");

    await migrateFromLocalStorage("p1", "hunter22");

    const [, input, usedKey] = saved.saveConnection.mock.calls[0];
    expect(input.credentials).toEqual({ password: "secret" });
    expect(await decrypt(await encrypt("x", usedKey), key)).toBe("x");
    expect(items.has("duck-ui-storage")).toBe(false);
  });

  it("keeps the original when the copy fails", async () => {
    const items = stubStorage({ "duck-ui-storage": legacy });
    saved.sealed = await sealKey(await generateEncryptionKey(), "hunter22");
    saved.saveConnection.mockRejectedValue(new Error("disk full"));
    await migrateFromLocalStorage("p1", "hunter22");
    expect(items.get("duck-ui-storage")).toBe(legacy);
  });
});

describe("scrubLegacyStorage", () => {
  it("removes the secrets and keeps the queries once migrated", () => {
    const items = stubStorage({ "duck-ui-storage": legacy, "duck-ui-migrated": "true" });
    scrubLegacyStorage();
    const left = items.get("duck-ui-storage");
    expect(left).not.toMatch(/secret|sk-1/);
    expect(left).toContain("SELECT 1");
  });

  it("touches nothing before the migration", () => {
    const items = stubStorage({ "duck-ui-storage": legacy });
    scrubLegacyStorage();
    expect(items.get("duck-ui-storage")).toBe(legacy);
  });
});
