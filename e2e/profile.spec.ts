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

/** Puts a raw key beside the salt, as versions up to 2.6.0 did. */
async function plantLegacyKey(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("duck-ui-keys");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("encryption-keys", "readwrite");
          const store = tx.objectStore("encryption-keys");
          const all = store.getAll();
          all.onsuccess = () => {
            const raw = crypto.getRandomValues(new Uint8Array(32));
            store.put({ ...all.result[0], key: btoa(String.fromCharCode(...raw)) });
          };
          tx.onerror = () => reject(tx.error);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
        };
      })
  );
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
  expect(created.salt).toHaveLength(16);
  expect(created.key).toBeUndefined();

  await plantLegacyKey(page);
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
  expect(unlocked.salt).toEqual(created.salt);
  expect(unlocked.key).toBeUndefined();
});
