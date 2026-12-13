import { beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "@/store/createStore";
import type { DuckStoreState } from "@/store/types";
import type { SealedKey, StoredKey } from "@/services/persistence/crypto";

/**
 * A password-protected profile opens with its password and nothing else. A key
 * stored by an older version is not a way in, and goes away at the unlock.
 */

const db = vi.hoisted(() => ({
  profile: null as Record<string, unknown> | null,
  record: null as StoredKey | null,
  credentialsKey: null as CryptoKey | null,
}));

vi.mock("@/services/persistence/crypto", async (original) => ({
  ...(await original<typeof import("@/services/persistence/crypto")>()),
  storeKeyForProfile: vi.fn(async (_id: string, key: CryptoKey) => void (db.record = { key })),
  storeSealedKeyForProfile: vi.fn(
    async (_id: string, sealed: SealedKey) => void (db.record = { sealed })
  ),
  loadKeyForProfile: vi.fn(async () => db.record),
  deleteKeyForProfile: vi.fn(),
}));

vi.mock("@/services/persistence/repositories/profileRepository", () => ({
  createProfile: vi.fn(
    async (name: string, avatar: string, hasPassword: boolean, token: string | null) =>
      (db.profile = {
        id: "p1",
        name,
        avatar_emoji: avatar,
        has_password: hasPassword,
        password_verify_token: token,
      })
  ),
  getProfile: vi.fn(async () => db.profile),
  listProfiles: vi.fn(async () => [db.profile]),
  updateProfile: vi.fn(),
  deleteProfile: vi.fn(),
  updateLastActive: vi.fn(),
}));
vi.mock("@/services/persistence/repositories/connectionRepository", () => ({
  getConnections: vi.fn(async (_id: string, key: CryptoKey) => {
    db.credentialsKey = key;
    return [];
  }),
}));
vi.mock("@/services/persistence/repositories/queryHistoryRepository", () => ({
  getHistory: vi.fn(async () => []),
}));
vi.mock("@/services/persistence/repositories/workspaceRepository", () => ({
  loadWorkspace: vi.fn(async () => null),
}));
vi.mock("@/services/persistence/repositories/aiConfigRepository", () => ({
  getProviderConfigs: vi.fn(async () => []),
  getConversations: vi.fn(async () => []),
}));
vi.mock("@/services/persistence/repositories/settingsRepository", () => ({
  getSettingsByCategory: vi.fn(async () => ({})),
}));
vi.mock("@/services/duckdb/rangeReads", () => ({ loadRangeReadsPreference: vi.fn() }));
vi.mock("../connectionSlice", () => ({
  isBuiltInConnection: () => true,
  mergeConnections: () => [],
}));

import { createProfileSlice } from "../profileSlice";
import {
  decrypt,
  deriveLegacyKey,
  encrypt,
  generateEncryptionKey,
  generateSalt,
} from "@/services/persistence/crypto";

const makeStore = () =>
  createStore<DuckStoreState>(
    (...a) =>
      ({
        connectionList: { connections: [] },
        isInitialized: false,
        loadDashboards: async () => {},
        ...createProfileSlice(...a),
      }) as unknown as DuckStoreState
  );

beforeEach(() => {
  db.profile = null;
  db.record = null;
  db.credentialsKey = null;
});

describe("password-protected profiles", () => {
  it("stores the key sealed only, and opens it", async () => {
    const store = makeStore();
    await store.getState().createProfile("ana", "hunter22");
    expect(Object.keys(db.record ?? {})).toEqual(["sealed"]);
    await store.getState().loadProfile("p1", "hunter22");
    expect(store.getState().isProfileLoaded).toBe(true);
  });

  it.each([undefined, ""])("refuses password %j even with a stored key", async (password) => {
    const store = makeStore();
    await store.getState().createProfile("ana", "hunter22");
    db.record = { ...db.record, key: await generateEncryptionKey() };

    await expect(store.getState().loadProfile("p1", password)).rejects.toThrow(
      "needs its password"
    );
    expect(store.getState().encryptionKey).toBeNull();
    expect(db.credentialsKey).toBeNull();
  });

  it("refuses a wrong password and leaves the record alone", async () => {
    const store = makeStore();
    await store.getState().createProfile("ana", "hunter22");
    const before = db.record;
    await expect(store.getState().loadProfile("p1", "nope")).rejects.toThrow("Incorrect password");
    expect(db.record).toBe(before);
  });

  it("seals the key of an older version and still reads its data", async () => {
    const salt = generateSalt();
    const legacyKey = await deriveLegacyKey("hunter22", salt);
    const credentials = await encrypt("secret", legacyKey);
    const store = makeStore();
    await store.getState().createProfile("ana", "hunter22");
    db.profile!.password_verify_token = await encrypt("duck-ui-profile-verify", legacyKey);
    db.record = { salt, key: legacyKey };

    await expect(store.getState().loadProfile("p1", "nope")).rejects.toThrow("Incorrect password");
    expect(db.record.key).toBe(legacyKey);

    // The first unlock upgrades the record, the second reads the new one.
    for (let unlock = 0; unlock < 2; unlock++) {
      await store.getState().loadProfile("p1", "hunter22");
      expect(Object.keys(db.record)).toEqual(["sealed"]);
      expect(await decrypt(credentials, db.credentialsKey!)).toBe("secret");
      expect(db.credentialsKey!.extractable).toBe(false);
    }
  });

  it("keeps the current profile when switching with a wrong password", async () => {
    const store = makeStore();
    await store.getState().createProfile("ana", "hunter22");
    store.setState({ currentProfileId: "p0", isProfileLoaded: true });
    await expect(store.getState().switchProfile("p1", "nope")).rejects.toThrow();
    expect(store.getState()).toMatchObject({ currentProfileId: "p0", isProfileLoaded: true });
  });
});

describe("profiles without a password", () => {
  it("still open with their stored key", async () => {
    const store = makeStore();
    await store.getState().createProfile("ana");
    const key = db.record?.key;
    expect(key).toBeDefined();
    await store.getState().loadProfile("p1");
    expect(db.credentialsKey).toBe(key);
  });
});
