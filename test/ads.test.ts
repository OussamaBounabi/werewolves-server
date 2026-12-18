import assert from "assert";
import { generateKeyPairSync, sign } from "node:crypto";
import { coinVideosLeft, signedWith, watchToday } from "../src/ads.js";
import { AD_SETTINGS } from "../src/plans.js";

const at = (d: number, h = 12) => Date.UTC(2026, 11, d, h); // December 2026, noon in Algiers
const a = AD_SETTINGS; // 1 save a month, 2 for a VIP

describe("ads", () => {
  it("Watch & Earn: a day a day, a missed day uses a save, none left starts again, after 30 the first", () => {
    assert.deepStrictEqual(watchToday(null, false, a, 30, at(1)), { taken: false, day: 1, uses: 0, savesLeft: 1 });
    assert.strictEqual(watchToday({ day: 4, at: "d-2026-12-01" }, false, a, 30, at(1, 20)).taken, true);
    assert.strictEqual(watchToday({ day: 4, at: "d-2026-12-01" }, false, a, 30, at(2)).day, 5);
    // one day missed: the save
    assert.deepStrictEqual(watchToday({ day: 4, at: "d-2026-12-01" }, false, a, 30, at(3)), { taken: false, day: 5, uses: 1, savesLeft: 0 });
    // the save used this month: back to day 1; a VIP has a second
    const used = { day: 4, at: "d-2026-12-01", saveMonth: "2026-12", saves: 1 };
    assert.strictEqual(watchToday(used, false, a, 30, at(3)).day, 1);
    assert.strictEqual(watchToday(used, true, a, 30, at(3)).day, 5);
    // two missed, one save: day 1
    assert.strictEqual(watchToday({ day: 4, at: "d-2026-12-01" }, false, a, 30, at(4)).day, 1);
    // last month's saves don't count
    assert.strictEqual(watchToday({ day: 4, at: "d-2026-11-30", saveMonth: "2026-11", saves: 1 }, false, a, 30, at(2)).day, 5);
    assert.strictEqual(watchToday({ day: 30, at: "d-2026-12-01" }, false, a, 30, at(2)).day, 1);
    // no video for days: each day he waited doesn't count as missed (no save used), and he can still take today's
    const waited = { day: 4, at: "d-2026-12-01", waited: "d-2026-12-05" };
    assert.deepStrictEqual(watchToday(waited, false, a, 30, at(6)), { taken: false, day: 5, uses: 0, savesLeft: 1 });
    assert.deepStrictEqual(watchToday(waited, false, a, 30, at(5, 20)), { taken: false, day: 5, uses: 0, savesLeft: 1 });
    assert.strictEqual(watchToday(waited, false, a, 30, at(8)).day, 1); // two days without trying: past his save
  });

  it("coin videos: so many a day", () => {
    assert.strictEqual(coinVideosLeft(null, a, at(1)), 5);
    assert.strictEqual(coinVideosLeft({ coinDay: "d-2026-12-01", coinVideos: 5 }, a, at(1)), 0);
    assert.strictEqual(coinVideosLeft({ coinDay: "d-2026-11-30", coinVideos: 5 }, a, at(1)), 5);
  });

  it("Google's callback: what comes before &signature= is signed", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const signed = "ad_network=5450213213286189855&ad_unit=1909876134&custom_data=watch&key_id=3335741209&reward_amount=1&reward_item=day&timestamp=1765990000000&transaction_id=123&user_id=abc";
    const signature = sign("sha256", Buffer.from(signed), privateKey).toString("base64url");
    assert.strictEqual(signedWith(`${signed}&signature=${signature}`, publicKey), true);
    assert.strictEqual(signedWith(`${signed.replace("user_id=abc", "user_id=evil")}&signature=${signature}`, publicKey), false);
    assert.strictEqual(signedWith(signed, publicKey), false);
  });
});
