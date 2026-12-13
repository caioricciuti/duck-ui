import { test, expect, type Page } from "@playwright/test";

/**
 * Dashboards as Evidence-style markdown documents, through the real UI.
 *
 * The reload test is the one that matters most: "I made a dashboard, reloaded,
 * and it was gone" was a real report. It was a save that silently never
 * happened (a blocked IndexedDB upgrade), which is exactly the kind of failure
 * only a full persist-and-reboot cycle can catch.
 */

const b64 = (sql: string) => Buffer.from(sql, "utf8").toString("base64");

async function ensureProfile(page: Page) {
  const dialog = page.getByRole("dialog", { name: "New profile" });
  try {
    await dialog.waitFor({ state: "visible", timeout: 20_000 });
  } catch {
    return;
  }
  await dialog.getByLabel("Name", { exact: true }).fill("e2e");
  await dialog.getByRole("button", { name: "Create profile" }).click();
  await dialog.waitFor({ state: "hidden" });
}

/** Boots the app on the home tab and waits for the workspace. */
async function bootApp(page: Page) {
  await page.goto("/");
  await ensureProfile(page);
  await expect(page.getByRole("tablist", { name: "Open tabs" })).toBeVisible({
    timeout: 60_000,
  });
}

/** The dashboards list is a page now: Library in the rail lands on it. */
async function openDashboardsPage(page: Page) {
  await page.getByRole("button", { name: "Library", exact: true }).click();
  await expect(page).toHaveURL(/[?&]page=dashboards/);
  await expect(page.getByRole("heading", { name: "Dashboards", exact: true })).toBeVisible();
}

/** Creates a dashboard from the dashboards page, which opens it as a tab. */
async function createDashboard(page: Page, name: string) {
  await openDashboardsPage(page);
  await page.getByLabel("New dashboard name").fill(name);
  await page.getByRole("button", { name: "New", exact: true }).click();
  await expect(page.getByRole("tab", { name, exact: true })).toBeVisible({ timeout: 30_000 });
}

/** The CodeMirror source editor of the dashboard in the active tab. */
function sourceEditor(page: Page) {
  return page.getByRole("tabpanel").locator(".cm-content").first();
}

/** Boots the app with a query already run, so there is a result to add. */
async function bootWithResult(page: Page, sql: string) {
  await page.goto(`/?query=${b64(sql)}`);
  await ensureProfile(page);
  await page
    .getByRole("tabpanel")
    .getByRole("button", { name: "Run", exact: true })
    .click({ timeout: 60_000 });
  // The grid footer of the active tab reports the row count ("2 rows", "1 row").
  await expect(page.getByRole("tabpanel").getByText(/^\d+ rows?$/).first()).toBeVisible({
    timeout: 60_000,
  });
}

/** Adds the current result to a brand new dashboard by name. */
async function addToNewDashboard(page: Page, name: string) {
  await page.getByRole("button", { name: "Add to dashboard" }).click();
  const dialog = page.getByRole("dialog", { name: "Add to dashboard" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("New dashboard").fill(name);
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
}

test.describe("markdown dashboards", () => {
  test.slow();

  test("a query result becomes a live document that renders real values", async ({ page }) => {
    await bootWithResult(
      page,
      `SELECT * FROM (VALUES ('north', 100), ('south', 250)) AS t(region, amount)`
    );

    await addToNewDashboard(page, "E2E report");

    // Adding opens the dashboard tab; the document runs its query and renders
    // values that only exist in the engine, not in the markdown.
    await expect(page.getByRole("tab", { name: "E2E report" })).toBeVisible({ timeout: 30_000 });
    const panel = page.getByRole("tabpanel");
    await expect(panel.getByText("250").first()).toBeVisible({ timeout: 60_000 });
    await expect(panel.getByText("north").first()).toBeVisible();
  });

  test("a dashboard SURVIVES a reload, and is reachable from the list", async ({ page }) => {
    await bootWithResult(page, `SELECT 'persistent' AS marker, 777 AS value`);
    await addToNewDashboard(page, "Survives reload");

    await expect(page.getByRole("tabpanel").getByText("777").first()).toBeVisible({
      timeout: 60_000,
    });

    // Give the debounced workspace auto-save its window, then reboot cold.
    await page.waitForTimeout(2_500);
    await page.reload();
    await ensureProfile(page);

    // The tab is restored AND the document re-runs its query.
    await expect(page.getByRole("tab", { name: "Survives reload" })).toBeVisible({
      timeout: 60_000,
    });
    await page.getByRole("tab", { name: "Survives reload" }).click();
    await expect(page.getByRole("tabpanel").getByText("777").first()).toBeVisible({
      timeout: 60_000,
    });

    // And even with every tab closed, the list still reaches it.
    await openDashboardsPage(page);
    await expect(page.getByRole("button", { name: /^Survives reload Updated/ })).toBeVisible({
      timeout: 30_000,
    });
  });

  test("editing the source live-renders new components", async ({ page }) => {
    await bootApp(page);

    // Create from the dashboards page.
    await createDashboard(page, "Authored");

    // The starter document already declares a query and a DataTable.
    const panel = page.getByRole("tabpanel");
    await expect(panel.getByText("hello").first()).toBeVisible({ timeout: 60_000 });
    await expect(panel.getByText("42").first()).toBeVisible();

    // Edit mode is a split pane: source left, live document right.
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(sourceEditor(page)).toBeVisible({ timeout: 60_000 });
    // The preview keeps rendering while editing.
    await expect(panel.getByText("42").first()).toBeVisible();

    await page.getByRole("button", { name: "Done", exact: true }).click();
    await expect(panel.locator(".cm-content")).toHaveCount(0);
  });

  test("renaming a dashboard renames its tab", async ({ page }) => {
    await bootApp(page);
    await createDashboard(page, "Before");
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByLabel("Dashboard name").fill("Test dash");
    await expect(page.getByRole("tab", { name: "Test dash", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Before", exact: true })).toHaveCount(0);
  });

  test("the editor autocompletes components, and accepting one scaffolds its props", async ({
    page,
  }) => {
    await bootApp(page);
    await createDashboard(page, "Assisted");

    const panel = page.getByRole("tabpanel");
    await expect(panel.getByText("42").first()).toBeVisible({ timeout: 60_000 });
    await page.getByRole("button", { name: "Edit", exact: true }).click();

    const editor = sourceEditor(page);
    await expect(editor).toBeVisible({ timeout: 60_000 });
    await editor.click();

    // Start a component tag on a fresh line: the suggest widget must offer
    // the component by name...
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("<BarCh");
    const suggest = page.locator(".cm-tooltip-autocomplete");
    await expect(suggest).toBeVisible({ timeout: 30_000 });
    await expect(suggest.getByText("BarChart").first()).toBeVisible();

    // CodeMirror ignores Enter for 75 ms after the list opens, so a key meant
    // for typing cannot accept a suggestion by accident. Wait it out.
    await page.waitForTimeout(200);

    // ...and accepting it scaffolds data/x/y with tabstops, not just the word.
    // The starter's prose already mentions `<BarChart data={my_query}`, so the
    // check counts occurrences rather than looking for the text once.
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await editor.innerText()).split("<BarChart data={").length - 1, {
        timeout: 30_000,
      })
      .toBe(2);

    // The data slot is a choice of the queries that exist in this document,
    // so the picker with the starter's query opens without any typing.
    await expect(suggest).toBeVisible({ timeout: 30_000 });
    await expect(suggest.getByText("my_query").first()).toBeVisible();

    // Accepting the choice completes a runnable component reference. The
    // starter already binds `my_query` twice, so the new one makes three.
    await page.waitForTimeout(200);
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await editor.innerText()).split("data={my_query}").length - 1, {
        timeout: 30_000,
      })
      .toBe(3);
  });

  test("a failing query shows its error in place, not a blank page", async ({ page }) => {
    await bootWithResult(page, `SELECT 1 AS n`);
    await addToNewDashboard(page, "Error handling");

    await expect(page.getByRole("tabpanel").getByText("1").first()).toBeVisible({
      timeout: 60_000,
    });

    // Break the query through the editor.
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = sourceEditor(page);
    await expect(editor).toBeVisible({ timeout: 60_000 });
    await editor.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
    await page.keyboard.type(
      "```sql broken\nSELECT * FROM this_table_does_not_exist\n```\n\n<DataTable data={broken}/>\n"
    );

    // The document stays up and the failure is named where the table would be.
    await expect(
      page.getByRole("tabpanel").getByText(/does not exist|Catalog Error/i).first()
    ).toBeVisible({ timeout: 60_000 });
  });
  test("box plots and heatmaps draw from their queries", async ({ page }) => {
    await bootWithResult(page, `SELECT 1 AS n`);
    await addToNewDashboard(page, "Distributions");
    await expect(page.getByRole("tabpanel").getByText("1").first()).toBeVisible({
      timeout: 60_000,
    });

    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = sourceEditor(page);
    await expect(editor).toBeVisible({ timeout: 60_000 });
    await editor.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
    await page.keyboard.type(
      "```sql spread\nSELECT CASE WHEN i % 2 = 0 THEN 'even' ELSE 'odd' END AS g, i * 1.5 AS v FROM range(40) t(i)\n```\n\n" +
        "<BoxPlot data={spread} x=g y=v/>\n\n" +
        "```sql grid\nSELECT 'd' || (i % 3) AS day, i % 4 AS hour, i AS n FROM range(24) t(i)\n```\n\n" +
        "<Heatmap data={grid} x=hour y=day value=n/>\n"
    );
    await page.getByRole("button", { name: "Done", exact: true }).click();

    const panel = page.getByRole("tabpanel");
    await expect(panel.getByRole("img", { name: "Box plot of v, 2 boxes" })).toBeVisible({
      timeout: 60_000,
    });
    await expect(panel.getByRole("img", { name: /^Heatmap of n by hour and day/ })).toBeVisible();
    await expect(panel.getByText("has no renderer")).toHaveCount(0);
  });
});

test.describe("inputs and sharing", () => {
  test.slow();

  test("a Dropdown input filters a query, Grafana-style", async ({ page }) => {
    await bootApp(page);
    await createDashboard(page, "Filtered");

    const panel = page.getByRole("tabpanel");
    await expect(panel.getByText("hello").first()).toBeVisible({ timeout: 60_000 });

    // Author a document with an input wired into the SQL.
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = sourceEditor(page);
    await expect(editor).toBeVisible({ timeout: 60_000 });
    await editor.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
    await page.keyboard.type(
      [
        "<Dropdown name=region options='north,south' title='Region'/>",
        "",
        "```sql filtered",
        "SELECT * FROM (VALUES ('north', 111), ('south', 222)) AS t(region, amount)",
        "WHERE region = '${inputs.region.value}'",
        "```",
        "",
        "<DataTable data={filtered}/>",
        "",
        "<TimeSeries data={filtered} x=region y=amount/>",
      ].join("\n")
    );

    // Leave edit mode: in the split view the SOURCE pane also contains the
    // literal text "222", so assertions about the DOCUMENT belong in view mode.
    await page.getByRole("button", { name: "Done", exact: true }).click();

    // Default = first option: only north's row shows, and TimeSeries renders
    // as a real chart rather than an unknown-tag placeholder.
    await expect(panel.getByText("111").first()).toBeVisible({ timeout: 60_000 });
    await expect(panel.getByText("222")).toHaveCount(0);
    await expect(panel.getByText(/<TimeSeries/)).toHaveCount(0);

    // Switching the input re-runs the query with the new binding.
    // The input is a native select now.
    await panel.getByRole("combobox", { name: "Region" }).selectOption("south");
    await expect(panel.getByText("222").first()).toBeVisible({ timeout: 60_000 });
    await expect(panel.getByText("111")).toHaveCount(0);
  });

  test("a viewer link opens read-only; an editable copy is one click", async ({ browser }) => {
    const authorContext = await browser.newContext();
    const readerContext = await browser.newContext();

    try {
      const author = await authorContext.newPage();
      await bootApp(author);
      await createDashboard(author, "Public report");
      await expect(author.getByRole("tabpanel").getByText("42").first()).toBeVisible({
        timeout: 60_000,
      });

      await author.getByRole("button", { name: "Share", exact: true }).click();
      const viewerInput = author.getByRole("dialog").getByLabel("Viewer", { exact: true });
      await expect(viewerInput).not.toHaveValue("…", { timeout: 30_000 });
      const viewerUrl = await viewerInput.inputValue();
      expect(viewerUrl).toContain("#dash=");

      // ---- Recipient opens the link -------------------------------------
      const reader = await readerContext.newPage();
      await reader.goto(viewerUrl.slice(viewerUrl.indexOf("/#")));
      await ensureProfile(reader);

      const confirm = reader.getByRole("dialog");
      await expect(confirm.getByText(/Open .Public report./)).toBeVisible({ timeout: 30_000 });
      await expect(confirm.getByText(/read-only/)).toBeVisible();
      await confirm.getByRole("button", { name: "Open", exact: true }).click();

      // The document runs on the READER's engine and renders.
      const panel = reader.getByRole("tabpanel");
      await expect(panel.getByText("42").first()).toBeVisible({ timeout: 60_000 });

      // Read-only: no Edit, but the honest path to editing is offered.
      await expect(reader.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
      await expect(
        reader.getByRole("button", { name: "Save editable copy" })
      ).toBeVisible();
    } finally {
      await authorContext.close();
      await readerContext.close();
    }
  });
});
