const { test, expect } = require("@playwright/test");

const production = "https://onchainfinity.art/robolution/";
const googleTag = "https://www.googletagmanager.com/gtag/js?id=G-HZQX3ZENYJ&l=ocfDataLayer";
const notice = "[data-analytics-notice]";
const events = page => page.evaluate(() =>
  (window.ocfDataLayer || []).filter(command => command[0] === "event")
    .map(command => ({ name: command[1], ...command[2] }))
);

// Serve the local checkout at the production origin inside this browser context.
// Intercept every other request, including the Google tag, before it hits the network.
async function mirrorProduction(context, baseURL, { conflict = false } = {}) {
  const tagRequests = [];
  await context.route("**/*", async route => {
    const url = route.request().url();
    if (url === googleTag) tagRequests.push(url);
    if (!url.startsWith(production)) return route.fulfill({ body: "" });
    const path = url.slice(production.length);
    const response = await context.request.get(new URL(path || "/", baseURL).href);
    if (conflict && path === "") {
      const body = (await response.text()).replace("</head>",
        '<script src="https://www.googletagmanager.com/gtm.js?id=GTM-TEST"></script></head>');
      return route.fulfill({ response, body });
    }
    return route.fulfill({ response });
  });
  return tagRequests;
}

test("defaults to no collection and translates the notice in all eight languages on localhost", async ({ page }) => {
  await page.goto("/");
  const select = page.locator("#language-select");
  const titles = [];
  for (const code of ["en", "fr", "es", "de", "pt-BR", "ja", "ko", "zh-CN"]) {
    await select.selectOption(code);
    await expect(page.locator("html")).toHaveAttribute("lang", code);
    const expected = await page.evaluate(() => window.OnchainfinityAudienceCopy[document.documentElement.lang.split("-")[0]].title);
    await expect(page.locator(`${notice} summary`)).toHaveText(expected);
    titles.push(expected);
  }
  expect(new Set(titles).size).toBe(8);
  await page.locator(`${notice} summary`).press("Enter");
  await expect(page.getByRole("checkbox")).toBeDisabled();
  await page.evaluate(() => window.OnchainfinityAnalytics.setEnabled(true));
  expect(await events(page)).toEqual([]);
  await expect(page.locator('script[src*="googletagmanager.com"]')).toHaveCount(0);
});

test("measures by default, records a language change and honors a keyboard opt-out across reloads", async ({ page, context, baseURL }) => {
  const requests = await mirrorProduction(context, baseURL);
  await page.goto(`${production}?lang=zh-CN&private=discard#listen`);
  await expect.poll(() => requests.slice()).toEqual([googleTag]);
  expect(await events(page)).toMatchObject([{ name: "page_view", site_language: "zh" }]);
  await page.locator(`${notice} summary`).press("Enter");
  const toggle = page.getByRole("checkbox");
  await expect(toggle).toBeChecked();
  await page.locator("#language-select").selectOption("fr");
  await expect.poll(async () => (await events(page)).map(event => event.site_language)).toEqual(["zh", "fr"]);
  await page.evaluate(() => {
    window.OnchainfinityAnalytics.pageView();
    history.replaceState(null, "", "?lang=fr#tracks");
  });
  const views = await events(page);
  expect(views).toHaveLength(2);
  for (const view of views) expect(view).toMatchObject({
    name: "page_view", site_project: "robolution", page_location: production, send_to: "G-HZQX3ZENYJ"
  });
  const commands = await page.evaluate(() => window.ocfDataLayer.map(command => Array.from(command)));
  expect(commands[0][2]).toMatchObject({
    ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied"
  });
  expect(commands.find(command => command[0] === "config")[2]).toMatchObject({
    send_page_view: false, allow_google_signals: false, allow_ad_personalization_signals: false,
    cookie_prefix: "ocf", cookie_expires: 2592000, cookie_update: false
  });

  for (const link of await page.locator(".listening-link, #video a.button").all()) await link.click();
  expect((await events(page)).slice(2).map(event => [event.name, event.interaction_target])).toEqual(
    ["spotify", "apple-music", "youtube", "amazon", "landr", "youtube"].map(target => ["outbound_click", target])
  );
  await context.addCookies([{ name: "ocf_ga", value: "test", url: new URL("/", production).href }]);
  await toggle.press("Space");
  await expect(toggle).not.toBeChecked();
  expect((await context.cookies()).some(cookie => cookie.name === "ocf_ga")).toBe(false);
  await page.locator(".listening-link").first().click();
  await page.locator("#language-select").selectOption("de");
  expect(await events(page)).toHaveLength(8);
  await page.reload();
  expect(await events(page)).toEqual([]);
  expect(requests).toEqual([googleTag]);
  expect(await page.evaluate(() => localStorage.getItem("ocf-audience-v1"))).toBe("denied");
  await page.locator(`${notice} summary`).press("Enter");
  await expect(toggle).not.toBeChecked();
  await toggle.press("Space");
  await expect.poll(() => requests.slice()).toEqual([googleTag, googleTag]);
  expect(await events(page)).toMatchObject([{ name: "page_view" }]);
});

for (const signal of ["doNotTrack", "globalPrivacyControl", "conflict", "internal"]) {
  test(`blocks collection despite a saved opt-in with ${signal}`, async ({ page, context, baseURL }) => {
    const requests = await mirrorProduction(context, baseURL, { conflict: signal === "conflict" });
    await page.addInitScript(signal => {
      localStorage.setItem("ocf-audience-v1", "granted");
      if (signal === "internal") localStorage.setItem("ocf-audience-internal-v1", "1");
      if (signal === "doNotTrack") Object.defineProperty(navigator, signal, { value: "1" });
      if (signal === "globalPrivacyControl") Object.defineProperty(navigator, signal, { value: true });
    }, signal);
    await page.goto(production);
    await page.locator(`${notice} summary`).click();
    await expect(page.getByRole("checkbox")).toBeDisabled();
    expect(await events(page)).toEqual([]);
    expect(requests).toEqual([]);
  });
}

test("keeps translations and native audio playback when the audience module is blocked", async ({ page }) => {
  await page.route("**/analytics/audience.v1.js?*", route => route.abort());
  await page.goto("/?lang=fr");
  await expect(page.locator("html")).toHaveAttribute("lang", "fr");
  const button = page.locator('.track-play[data-title="Entropy Overture"]');
  await expect(button).toHaveAccessibleName(/Lire piste:/);
  await button.click();
  await expect(button).toHaveAccessibleName(/Pause piste:/);
  await button.click();
  await expect(button).toHaveAccessibleName(/Lire piste:/);
});

test("counts playing and continuous coverage, excluding errors, seeks and duplicate milestones", async ({ page, context, baseURL }) => {
  await mirrorProduction(context, baseURL);
  await page.addInitScript(() => {
    // Deterministic media timeline. No real-time waits for an entire song.
    const NativeAudio = window.Audio;
    window.Audio = function () {
      const audio = new NativeAudio();
      window.testAudio = audio;
      const state = window.testMedia = { src: "", time: 0, paused: true, ended: false, reject: true };
      Object.defineProperties(audio, {
        src: {
          get: () => state.src,
          set: value => {
            state.src = new URL(value, location.href).href;
            audio.dispatchEvent(new Event("emptied"));
          }
        },
        currentTime: { get: () => state.time },
        duration: { get: () => 4 },
        paused: { get: () => state.paused },
        ended: { get: () => state.ended }
      });
      audio.play = async () => {
        if (state.reject) throw new Error("Playback failed");
        state.paused = false;
        audio.dispatchEvent(new Event("play"));
      };
      audio.pause = () => {
        state.paused = true;
        audio.dispatchEvent(new Event("pause"));
      };
      return audio;
    };
  });
  await page.goto(production);
  await page.locator(`${notice} summary`).click();
  await expect(page.getByRole("checkbox")).toBeChecked();
  const media = async () => (await events(page)).filter(event => event.name.startsWith("media_"));
  const buttons = page.locator(".track-play");
  const signal = (name, properties = {}) => page.evaluate(({ name, properties }) => {
    Object.assign(window.testMedia, properties);
    window.testAudio.dispatchEvent(new Event(name));
  }, { name, properties });
  await buttons.nth(2).click();
  expect(await media()).toEqual([]);
  await page.evaluate(() => { window.testMedia.reject = false; });
  await buttons.nth(2).click();
  expect(await media()).toEqual([]);
  await signal("playing");
  expect(await media()).toMatchObject([{ name: "media_start", media_id: "entropy-overture", media_kind: "track", work_id: "robolution" }]);
  await signal("seeking");
  await signal("timeupdate", { time: 3.75 });
  await signal("ended", { time: 4, ended: true, paused: true });
  expect(await media()).toHaveLength(1);

  await buttons.nth(0).click();
  await signal("playing", { time: 0, ended: false });
  for (let tick = 1; tick <= 16; tick++) {
    await signal("timeupdate", { time: tick / 4 });
    if (tick === 5) {
      await buttons.nth(0).click();
      await buttons.nth(0).click();
      await signal("playing");
    }
  }
  await signal("ended", { ended: true, paused: true });
  expect((await media()).slice(1).map(event => [event.media_id, event.name, event.progress_percent])).toEqual(
    [["media_start", undefined], ["media_progress", "25"], ["media_progress", "50"],
      ["media_progress", "75"], ["media_complete", "100"]]
      .map(([name, progress]) => ["sketch-of-the-analytical-engine", name, progress])
  );
  await buttons.nth(0).click();
  await signal("playing", { time: 0, ended: false });
  expect((await media()).at(-1)).toMatchObject({ name: "media_start", media_id: "sketch-of-the-analytical-engine" });
  await page.getByRole("checkbox").uncheck();
  const before = await media();
  await signal("timeupdate", { time: 0.25 });
  expect(await media()).toEqual(before);
});
