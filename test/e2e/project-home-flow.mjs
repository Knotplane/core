import assert from "node:assert/strict";

// These suites test the application journey, not WebAuthn. Explicitly choose
// the password fallback when the browser presents a passkey-first setup.
export async function createProjectFromHome(page, name) {
  const create = page.getByRole("button", { name: "新規プロジェクト" });
  await create.waitFor({ state: "visible", timeout: 15_000 });
  assert.equal(new URL(page.url()).pathname, "/");
  await create.click();
  const dialog = page.getByRole("dialog", { name: "プロジェクトを作成" });
  await dialog.getByLabel("プロジェクト名").fill(name);
  await dialog.getByRole("button", { name: "作成", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/canvas" && url.searchParams.has("project"));
  await page.locator("#dashboard-view").waitFor({ state: "visible", timeout: 15_000 });
  return new URL(page.url()).searchParams.get("project");
}

export async function submitPasswordSetup(page, token, password) {
  const setup = page.locator("#setup-form");
  await setup.waitFor({ state: "visible", timeout: 15_000 });
  await setup.locator('[name="token"]').fill(token);
  const fallback = setup.getByRole("button", { name: /パスワードで設定/ });
  if (await fallback.isVisible()) await fallback.click();
  await setup.locator('[name="password"]').fill(password);
  await setup.locator('button.primary:not([type="button"])').click();
}
