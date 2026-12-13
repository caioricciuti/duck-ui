import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Data from before profiles existed moves into the first profile. When that
 * profile has a password there is no stored key to encrypt with, and saving
 * without one drops the credentials silently.
 */

const saved = vi.hoisted(() => ({
  salt: undefined as Uint8Array | undefined,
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
  loadKeyForProfile: vi.fn(async () => ({ salt: saved.salt })),
}));

import { migrateFromLocalStorage } from "@/lib/boot";
import {
  decrypt,
  deriveKeyFromPassword,
  encrypt,
  generateSalt,
} from "@/services/persistence/crypto";

afterEach(() => vi.unstubAllGlobals());

describe("migrateFromLocalStorage", () => {
  it("encrypts with the password's key when only a salt is stored", async () => {
    const legacy = {
      state: {
        connectionList: {
          connections: [{ id: "c1", name: "Server", scope: "External", password: "secret" }],
        },
      },
    };
    const items = new Map([["duck-ui-storage", JSON.stringify(legacy)]]);
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => items.get(name) ?? null,
      setItem: (name: string, value: string) => void items.set(name, value),
    });
    saved.salt = generateSalt();

    await migrateFromLocalStorage("p1", "hunter22");

    const [, input, key] = saved.saveConnection.mock.calls[0];
    expect(input.credentials).toEqual({ password: "secret" });
    const expected = await deriveKeyFromPassword("hunter22", saved.salt);
    expect(await decrypt(await encrypt("x", key), expected)).toBe("x");
  });
});
