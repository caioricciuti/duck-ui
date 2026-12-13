import type { StateCreator } from "@/store/createStore";
import type { DuckStoreState, ProfileSlice, Profile } from "../types";
import { restorePanes } from "../tabPanes";
import { isBuiltInConnection, mergeConnections } from "./connectionSlice";
import {
  createProfile as createProfileRepo,
  getProfile as getProfileRepo,
  listProfiles as listProfilesRepo,
  updateProfile as updateProfileRepo,
  deleteProfile as deleteProfileRepo,
  updateLastActive,
} from "@/services/persistence/repositories/profileRepository";
import { getConnections } from "@/services/persistence/repositories/connectionRepository";
import { getHistory } from "@/services/persistence/repositories/queryHistoryRepository";
import { loadWorkspace } from "@/services/persistence/repositories/workspaceRepository";
import {
  getProviderConfigs,
  getConversations,
} from "@/services/persistence/repositories/aiConfigRepository";
import { getSettingsByCategory } from "@/services/persistence/repositories/settingsRepository";
import { loadRangeReadsPreference } from "@/services/duckdb/rangeReads";
import {
  generateEncryptionKey,
  deriveLegacyKey,
  sealKey,
  unsealKey,
  encrypt,
  decrypt,
  storeKeyForProfile,
  storeSealedKeyForProfile,
  loadKeyForProfile,
  deleteKeyForProfile,
  type StoredKey,
} from "@/services/persistence/crypto";
import type {
  EditorTab,
  ConnectionProvider,
  QueryHistoryItem,
  AIProviderType,
  ProviderConfigs,
  DuckBrainMessage,
} from "../types";

const VERIFY_TOKEN_PLAINTEXT = "duck-ui-profile-verify";

/** Finds a profile and its encryption key. Changes nothing in the store. */
async function unlockProfile(profileId: string, password?: string) {
  const profile = await getProfileRepo(profileId);
  if (!profile) throw new Error("Profile not found");
  const stored = await loadKeyForProfile(profileId);

  if (profile.has_password) {
    // Fails closed: the password is the only way in, a stored key never is.
    if (!password) throw new Error("This profile needs its password");
    const cryptoKey = await openWithPassword(
      profileId,
      password,
      stored,
      profile.password_verify_token
    );
    return { profile, cryptoKey };
  }

  if (stored?.key) return { profile, cryptoKey: stored.key };
  const cryptoKey = await generateEncryptionKey();
  await storeKeyForProfile(profileId, cryptoKey);
  return { profile, cryptoKey };
}

async function openWithPassword(
  profileId: string,
  password: string,
  stored: StoredKey | null,
  verifyToken: string | null
): Promise<CryptoKey> {
  if (stored?.sealed) {
    // AES-GCM authenticates, so a wrong password fails to decrypt.
    return unsealKey(stored.sealed, password).catch(() => {
      throw new Error("Incorrect password");
    });
  }

  if (!stored?.salt) throw new Error("No salt found for password-protected profile");
  if (!verifyToken) throw new Error("The password of this profile cannot be verified");
  const legacyKey = await deriveLegacyKey(password, stored.salt);
  const verified = await decrypt(verifyToken, legacyKey).catch(() => null);
  if (verified !== VERIFY_TOKEN_PLAINTEXT) throw new Error("Incorrect password");

  // Replaces the weaker record of 2.6.0 and older, which also held the raw
  // key. A failure must not lock the person out; the next unlock retries.
  try {
    const sealed = await sealKey(legacyKey, password);
    await storeSealedKeyForProfile(profileId, sealed);
    return await unsealKey(sealed, password);
  } catch (error) {
    console.warn("[profile] Failed to upgrade the stored key:", error);
    return legacyKey;
  }
}

export const createProfileSlice: StateCreator<DuckStoreState, [], [], ProfileSlice> = (
  set,
  get
) => ({
  currentProfileId: null,
  currentProfile: null,
  profiles: [],
  isProfileLoaded: false,
  encryptionKey: null,
  savedConnectionId: null,
  savedQueriesVersion: 0,

  bumpSavedQueriesVersion: () => set({ savedQueriesVersion: get().savedQueriesVersion + 1 }),

  createProfile: async (name, password, avatarEmoji) => {
    const cryptoKey = await generateEncryptionKey();
    const verifyToken = password ? await encrypt(VERIFY_TOKEN_PLAINTEXT, cryptoKey) : null;

    const profile = await createProfileRepo(name, avatarEmoji || "logo", !!password, verifyToken);
    if (password) {
      await storeSealedKeyForProfile(profile.id, await sealKey(cryptoKey, password));
    } else {
      await storeKeyForProfile(profile.id, cryptoKey);
    }

    const profiles = await listProfilesRepo();
    set({
      profiles: profiles.map(mapProfile),
    });

    return profile.id;
  },

  loadProfile: async (profileId, password) => {
    const { profile, cryptoKey } = await unlockProfile(profileId, password);

    // Load workspace state
    const workspace = await loadWorkspace(profileId);
    if (workspace) {
      try {
        // Tab types that no longer exist (the old Brain settings tab) are
        // dropped rather than rendered as a mystery blank.
        const validTypes = new Set(["sql", "notebook", "dashboard", "table", "home"]);
        const tabs = (JSON.parse(workspace.tabs) as EditorTab[]).filter((tab) =>
          validTypes.has(tab.type)
        );
        set({
          // Connections and Settings became pages, so a workspace saved while
          // one of them was the active tab points at a tab that is gone:
          // the first tab takes over. Home is pinned since split view, so a
          // workspace saved without it gets it back.
          ...restorePanes(tabs, workspace.active_tab_id),
          currentDatabase: workspace.current_database ?? "memory",
          // Picked up by the engine's initialize, which runs after this.
          savedConnectionId: workspace.current_connection_id,
        });
      } catch {
        // Invalid workspace JSON, use defaults
      }
    }

    // Load connections. The engine may already have put WASM and the ENV
    // connection in the list (or will, and merges in turn); those stay. A
    // previous profile's own connections go, so switching profiles does not
    // carry them over.
    const savedConns = await getConnections(profileId, cryptoKey);
    const connections: ConnectionProvider[] = savedConns.map((c) => ({
      environment: (c.environment as "APP" | "ENV" | "BUILT_IN") ?? "APP",
      id: c.id,
      name: c.name,
      scope: c.scope as "WASM" | "External" | "OPFS",
      ...(c.config as Record<string, unknown>),
      ...(c.credentials ?? {}),
    }));
    set((state) => ({
      connectionList: {
        connections: mergeConnections(
          state.connectionList.connections.filter(isBuiltInConnection),
          connections
        ),
      },
    }));

    // Load query history
    const history = await getHistory(profileId, 100);
    if (history.length > 0) {
      const queryHistory: QueryHistoryItem[] = history.map((h) => ({
        id: h.id,
        query: h.sql_text,
        timestamp: new Date(h.executed_at),
        ...(h.error ? { error: h.error } : {}),
      }));
      set({ queryHistory });
    }

    // Dashboards, so a restored dashboard tab has something to render rather
    // than reporting that it no longer exists.
    await get().loadDashboards(profileId);

    // Load AI provider configs
    const aiConfigs = await getProviderConfigs(profileId, cryptoKey);
    if (aiConfigs.length > 0) {
      const providerConfigs: ProviderConfigs = {};
      let aiProvider: AIProviderType = "openai-compatible";

      for (const cfg of aiConfigs) {
        const config = cfg.config as Record<string, string>;
        if (cfg.provider === "openai") {
          providerConfigs.openai = {
            apiKey: cfg.apiKey ?? "",
            modelId: config.modelId ?? "gpt-5-mini",
          };
          if (cfg.apiKey) aiProvider = "openai";
        } else if (cfg.provider === "anthropic") {
          providerConfigs.anthropic = {
            apiKey: cfg.apiKey ?? "",
            modelId: config.modelId ?? "claude-sonnet-5",
          };
          if (cfg.apiKey) aiProvider = "anthropic";
        } else if (cfg.provider === "openai-compatible") {
          providerConfigs["openai-compatible"] = {
            baseUrl: config.baseUrl ?? "",
            modelId: config.modelId ?? "",
            apiKey: cfg.apiKey ?? undefined,
          };
          if (config.baseUrl) aiProvider = "openai-compatible";
        }
      }

      if (!providerConfigs["openai-compatible"]?.baseUrl) {
        providerConfigs["openai-compatible"] = {
          baseUrl: "http://localhost:11434/v1",
          modelId: providerConfigs["openai-compatible"]?.modelId ?? "",
        };
      }

      set((state) => ({
        duckBrain: {
          ...state.duckBrain,
          providerConfigs,
          aiProvider,
        },
      }));
    }

    // Load AI conversations (most recent)
    const conversations = await getConversations(profileId);
    if (conversations.length > 0) {
      try {
        const messages = JSON.parse(conversations[0].messages);
        if (Array.isArray(messages) && messages.length > 0) {
          set((state) => ({
            duckBrain: {
              ...state.duckBrain,
              messages: messages.map((m: Record<string, unknown>) => ({
                id: String(m.id ?? ""),
                role: (m.role as "user" | "assistant") ?? "user",
                content: String(m.content ?? ""),
                timestamp: new Date((m.timestamp as string) ?? Date.now()),
                ...(m.sql ? { sql: String(m.sql) } : {}),
                ...(m.queryResult
                  ? { queryResult: m.queryResult as DuckBrainMessage["queryResult"] }
                  : {}),
              })),
            },
          }));
        }
      } catch {
        // Invalid messages JSON
      }
    }

    // Load theme setting
    const themeSettings = await getSettingsByCategory(profileId, "theme");
    if (themeSettings.mode) {
      try {
        const theme = JSON.parse(themeSettings.mode);
        localStorage.setItem("vite-ui-theme", theme);
      } catch {
        // Invalid theme value
      }
    }

    await updateLastActive(profileId);

    const allProfiles = await listProfilesRepo();

    set({
      currentProfileId: profileId,
      currentProfile: mapProfile(profile),
      profiles: allProfiles.map(mapProfile),
      isProfileLoaded: true,
      encryptionKey: cryptoKey,
    });

    // Applied by each engine before its next statement.
    await loadRangeReadsPreference(profileId);

    // On first boot the engine starts later and restores them itself.
    if (get().isInitialized) {
      await get()
        .restoreQuackAttachments()
        .catch((error) => console.warn("[Quack] Failed to restore attachments:", error));
    }
  },

  switchProfile: async (profileId, password) => {
    // Checked before anything is cleared: a wrong password used to leave the
    // app without a profile, and nothing was saved from then on.
    await unlockProfile(profileId, password);
    set({
      isProfileLoaded: false,
      currentProfileId: null,
      currentProfile: null,
      encryptionKey: null,
    });
    await get().loadProfile(profileId, password);
  },

  deleteProfile: async (profileId) => {
    await deleteProfileRepo(profileId);
    await deleteKeyForProfile(profileId);

    const profiles = await listProfilesRepo();
    set({ profiles: profiles.map(mapProfile) });
  },

  updateProfile: async (updates) => {
    const { currentProfileId } = get();
    if (!currentProfileId) return;

    await updateProfileRepo(currentProfileId, {
      ...(updates.name !== undefined ? { name: updates.name } : {}),
      ...(updates.avatarEmoji !== undefined ? { avatar_emoji: updates.avatarEmoji } : {}),
    });

    const profile = await getProfileRepo(currentProfileId);
    if (profile) {
      set({ currentProfile: mapProfile(profile) });
    }

    const profiles = await listProfilesRepo();
    set({ profiles: profiles.map(mapProfile) });
  },
});

function mapProfile(p: {
  id: string;
  name: string;
  avatar_emoji: string;
  has_password: boolean;
  created_at: string;
  last_active: string;
}): Profile {
  return {
    id: p.id,
    name: p.name,
    avatarEmoji: p.avatar_emoji,
    hasPassword: p.has_password,
    createdAt: p.created_at,
    lastActive: p.last_active,
  };
}
