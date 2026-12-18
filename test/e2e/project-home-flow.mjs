import assert from "node:assert/strict";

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

// Bootstrap with a disposable Chromium authenticator; never enable an HTTP
// password enrollment backdoor in the running test Control.
export async function submitPasskeySetup(page, token) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true,
      hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  try {
    const setup = page.locator("#setup-form");
    await setup.waitFor({ state: "visible", timeout: 15_000 });
    await setup.locator('[name="token"]').fill(token);
    await setup.getByRole("button", { name: "パスキーで設定", exact: true }).click();
    const recovery = await setup.getByTestId("setup-recovery-key").textContent();
    assert.match(recovery, /^kp-recovery-/);
    await setup.getByRole("checkbox", { name: "復旧キーを保存した" }).check();
    await setup.getByRole("button", { name: "パスキーを登録", exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/");
    return recovery;
  } finally {
    await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }).catch(() => {});
    await cdp.detach().catch(() => {});
  }
}
