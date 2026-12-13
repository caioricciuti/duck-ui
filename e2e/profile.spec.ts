import { test, expect, type Page } from "@playwright/test";

/**
 * A profile password must be needed to read what the profile encrypts, so the
 * key derived from it is never in the browser's storage. Checked against the
 * real IndexedDB, including the records versions up to 2.6.0 left behind.
 */

const PASSWORD = "correct horse";

interface KeyRecord {
  profileId: string;
  key?: string;
  salt?: number[];
  sealed?: { salt: number[]; iterations: number; data: string };
}

async function keyRecords(page: Page): Promise<KeyRecord[]> {
  return page.evaluate(
    () =>
      new Promise<KeyRecord[]>((resolve, reject) => {
        const open = indexedDB.open("duck-ui-keys");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const all = db.transaction("encryption-keys").objectStore("encryption-keys").getAll();
          all.onerror = () => reject(all.error);
          all.onsuccess = () => {
            db.close();
            resolve(all.result as KeyRecord[]);
          };
        };
      })
  );
}

/**
 * Rewrites the profile as 2.6.0 stored it: a key derived with 100,000
 * iterations, in plain text beside its salt, and a verify token made with it.
 */
async function downgradeProfile(page: Page, password: string) {
  await page.evaluate(async (pass) => {
    const request = <T>(req: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoder = new TextEncoder();
    const material = await crypto.subtle.importKey("raw", encoder.encode(pass), "PBKDF2", false, [
      "deriveKey",
    ]);
    const key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" },
      material,
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt"]
    );
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key));
    const token = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        key,
        encoder.encode("duck-ui-profile-verify")
      )
    );

    const data = await request(indexedDB.open("duck-ui-persistence"));
    const profiles = data.transaction("profiles", "readwrite").objectStore("profiles");
    const [profile] = await request(profiles.getAll());
    await request(
      profiles.put({ ...profile, password_verify_token: base64(new Uint8Array([...iv, ...token])) })
    );
    data.close();

    const keys = await request(indexedDB.open("duck-ui-keys"));
    const store = keys.transaction("encryption-keys", "readwrite").objectStore("encryption-keys");
    await request(
      store.put({ profileId: profile.id, key: base64(raw), salt: Array.from(salt) })
    );
    keys.close();
  }, password);
}

const workspace = (page: Page) => page.getByRole("tablist", { name: "Open tabs" });

test("a profile password is required and its key is never stored", async ({ page }) => {
  await page.goto("/");
  const create = page.getByRole("dialog", { name: "New profile" });
  await create.getByLabel("Name", { exact: true }).fill("locked");
  await create.getByText("Password protection").click();
  await create.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await create.getByLabel("Confirm password").fill(PASSWORD);
  await create.getByRole("button", { name: "Create profile" }).click();
  await expect(workspace(page)).toBeVisible({ timeout: 60_000 });

  const [created] = await keyRecords(page);
  expect(Object.keys(created).sort()).toEqual(["profileId", "sealed"]);

  await downgradeProfile(page, PASSWORD);
  expect((await keyRecords(page))[0].key).toBeTruthy();
  await page.reload();

  await page.getByRole("button", { name: /locked/ }).first().click();
  const unlock = page.getByRole("dialog", { name: "Unlock locked" });
  await unlock.getByLabel("Password").fill("wrong");
  await unlock.getByRole("button", { name: "Unlock" }).click();
  await expect(unlock.getByText("Incorrect password")).toBeVisible();
  expect((await keyRecords(page))[0].key).toBeTruthy();

  await unlock.getByLabel("Password").fill(PASSWORD);
  await unlock.getByRole("button", { name: "Unlock" }).click();
  await expect(workspace(page)).toBeVisible({ timeout: 60_000 });

  const [unlocked] = await keyRecords(page);
  expect(Object.keys(unlocked).sort()).toEqual(["profileId", "sealed"]);
  expect(unlocked.sealed?.iterations).toBe(600_000);
});
