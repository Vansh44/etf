/**
 * Tests for the scoring rules.
 *
 *   node --experimental-strip-types scripts/test-strategy.ts
 */
import {
  CHEAPNESS_FULL_MARKS_PCT,
  CHEAPNESS_LOOKBACK,
  CHEAPNESS_WEIGHT,
  GAP_FULL_MARKS_PP,
  GAP_WEIGHT,
  NEUTRAL_MARKS,
  fixedMarks,
  lastCompletedSession,
  markCheapness,
  markGap,
  premiumOverFairValue,
  premiumVerdict,
  runStrategy,
  scoreCheapness,
  sessionsBetween,
  sizeOrder,
  type PriceData,
  type Settings,
  type WatchlistItem,
} from "../src/lib/strategy.ts";
import { afterBuy, valuePortfolio } from "../src/lib/valuation.ts";

let pass = 0;
let fail = 0;

function check(name: string, got: unknown, want: unknown, tol = 1e-9) {
  const ok =
    typeof got === "number" && typeof want === "number"
      ? Math.abs(got - want) < tol
      : JSON.stringify(got) === JSON.stringify(want);
  if (ok) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    console.log(`  ❌ ${name}\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`);
  }
}
function ok(name: string, cond: boolean, detail = "") {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    console.log(`  ❌ ${name} ${detail}`);
  }
}

// Spelled out rather than spread from DEFAULT_SETTINGS, so retuning a default
// never silently changes what these tests assert.
const SETTINGS: Settings = {
  budget: 2500,
  limitBufferPct: 0.2,
  maxPremiumPct: 3,
  premiumFloorPct: 0.75,
  maxPremiumPctile: 90,
  minCandles: 252,
  maxBarAgeSessions: 1,
  maxNavAgeDays: 4,
  maxInavAgeMinutes: 120,
  nseHolidays: [],
};

/** An IST wall-clock time, e.g. ist("2026-08-10T10:00:00"). */
const ist = (local: string) => Date.parse(`${local}+05:30`);

const NOW = ist("2026-08-05T12:00:00"); // a Wednesday, mid-session
const YESTERDAY = "2026-08-04";

/** A flat series, so the 14-day average is exactly `level`. */
function flat(level = 100, n = 300): number[] {
  return Array.from({ length: n }, () => level);
}

function priceRow(over: Partial<PriceData> & { symbol: string }): PriceData {
  return {
    closes: flat(),
    livePrice: 100,
    lastBar: YESTERDAY,
    nav: null,
    navDate: null,
    inav: null,
    inavAt: null,
    premiumHistory: [],
    fetchedAt: new Date(NOW - 10 * 60_000).toISOString(),
    ...over,
  };
}

/** One fresh price row per watchlist entry, at its 14-day average. */
function pricesFor(watchlist: WatchlistItem[]): Map<string, PriceData> {
  return new Map(watchlist.map((w) => [w.symbol, priceRow({ symbol: w.symbol })]));
}

/** Score the way the strategy says it does, from the two marks. */
const combined = (cheap: number, gap: number) => CHEAPNESS_WEIGHT * cheap + GAP_WEIGHT * gap;

// ════════════════════════════════════════════════════════════════════════════
console.log(`\n── CHEAPNESS VS THE ${CHEAPNESS_LOOKBACK}-DAY AVERAGE ──`);
{
  const below = scoreCheapness(flat(100), 95);
  check("average of a flat series is its level", below.recentAvg, 100);
  check("5% under the average reads +5 (cheap)", below.belowAvgPct, 5);
  check("5% over the average reads -5 (dear)", scoreCheapness(flat(100), 105).belowAvgPct, -5);

  // Exactly CHEAPNESS_LOOKBACK closes count — one older is out, the boundary is in.
  const outside = flat(100);
  outside[outside.length - CHEAPNESS_LOOKBACK - 1] = 200;
  check(`a spike ${CHEAPNESS_LOOKBACK + 1} sessions back is ignored`, scoreCheapness(outside, 100).belowAvgPct, 0);

  const inside = flat(100);
  inside[inside.length - CHEAPNESS_LOOKBACK] = 200;
  const avgWithSpike = (100 * (CHEAPNESS_LOOKBACK - 1) + 200) / CHEAPNESS_LOOKBACK;
  check(`a spike ${CHEAPNESS_LOOKBACK} sessions back is counted`, scoreCheapness(inside, 100).recentAvg, avgWithSpike);

  // During market hours the newest stored bar IS today; the live price replaces it.
  const withToday = [...flat(100), 500];
  check(
    "today's own bar is left out of the average when flagged",
    scoreCheapness(withToday, 100, { lastCloseIsToday: true }).recentAvg,
    100,
  );
  ok("without the flag it would leak in", scoreCheapness(withToday, 100, { lastCloseIsToday: false }).recentAvg > 100);
}

// ════════════════════════════════════════════════════════════════════════════
console.log("\n── MARKS ARE ON A FIXED 0-100 SCALE ──");
{
  check("at the average -> neutral", markCheapness(0), NEUTRAL_MARKS);
  check(`${CHEAPNESS_FULL_MARKS_PCT}% below the average -> full marks`, markCheapness(CHEAPNESS_FULL_MARKS_PCT), 100);
  check(`${CHEAPNESS_FULL_MARKS_PCT}% above it -> 0`, markCheapness(-CHEAPNESS_FULL_MARKS_PCT), 0);
  check("2% below -> 70, in proportion", markCheapness(2), 70);
  check("a crash earns no more than full marks", markCheapness(20), 100);
  check("a spike earns no less than 0", markCheapness(-20), 0);

  check("on target -> neutral", markGap(0), NEUTRAL_MARKS);
  check(`${GAP_FULL_MARKS_PP}pp under target -> full marks`, markGap(GAP_FULL_MARKS_PP), 100);
  check(`${GAP_FULL_MARKS_PP}pp over it -> 0`, markGap(-GAP_FULL_MARKS_PP), 0);
  check("4pp under -> 60, in proportion", markGap(4), 60);
  check("far over target stops at 0", markGap(-45), 0);

  check(
    "the scale is symmetric about neutral",
    fixedMarks(1.5, 5) - NEUTRAL_MARKS,
    NEUTRAL_MARKS - fixedMarks(-1.5, 5),
  );
}

// ════════════════════════════════════════════════════════════════════════════
console.log(`\n── SCORE = ${CHEAPNESS_WEIGHT} x CHEAPNESS + ${GAP_WEIGHT} x ALLOCATION ──`);
{
  // A is 5% under its average, B 2%, C at it. Targets 40 / 30 / 30.
  const watchlist = [
    { symbol: "A", name: "a", targetPct: 40 },
    { symbol: "B", name: "b", targetPct: 30 },
    { symbol: "C", name: "c", targetPct: 30 },
  ];
  const live: Record<string, number> = { A: 95, B: 98, C: 100 };
  const prices = new Map<string, PriceData>(
    Object.entries(live).map(([symbol, livePrice]) => [symbol, priceRow({ symbol, livePrice })]),
  );
  /** Holdings sized so each ETF is exactly `weights[i]` percent of the portfolio. */
  const run = (weights: [number, number, number]) =>
    runStrategy({
      watchlist,
      holdings: (["A", "B", "C"] as const).map((symbol, i) => ({
        symbol,
        units: (weights[i] * 100) / live[symbol],
      })),
      settings: SETTINGS,
      prices,
      priceFailures: [],
      nowMs: NOW,
    });

  // A on target, B 20pp under, C 20pp over.
  const r = run([40, 10, 50]);
  const by = (s: string) => r.ranked.find((c) => c.symbol === s)!;
  check("5% below its average earns full cheapness marks", by("A").cheapnessMarks, 100, 1e-9);
  check("2% below earns 70", by("B").cheapnessMarks, 70, 1e-9);
  check("at its average earns a neutral 50", by("C").cheapnessMarks, NEUTRAL_MARKS, 1e-9);
  check("on target earns a neutral 50 for allocation", by("A").gapMarks, NEUTRAL_MARKS, 1e-6);
  check("20pp under target earns full allocation marks", by("B").gapMarks, 100, 1e-6);
  check("20pp over earns 0", by("C").gapMarks, 0, 1e-6);
  ok(
    "every score is exactly the weighted sum of its two marks",
    r.ranked.every((c) => Math.abs(c.finalScore - combined(c.cheapnessMarks, c.gapMarks)) < 1e-9),
  );
  check("B scores 85", by("B").finalScore, 85, 1e-6);
  check("A scores 75", by("A").finalScore, 75, 1e-6);
  check("C scores 25", by("C").finalScore, 25, 1e-6);
  check(
    "ranked highest score first",
    r.ranked.map((c) => c.symbol),
    ["B", "A", "C"],
  );
  check("20pp under target beats an extra 3% of discount", r.recommendation?.symbol, "B");

  // A's extra 3% of discount is worth 12pp of gap: once B is closer than that
  // to its target, A wins.
  const nearer = run([40, 19, 41]);
  check("with B 11pp under target, the deeper discount wins", nearer.recommendation?.symbol, "A");

  // Same prices, but now A — still the cheapest — is 20pp over target.
  const heavy = run([60, 5, 35]);
  const hb = (s: string) => heavy.ranked.find((c) => c.symbol === s)!;
  check("the cheapest ETF gets 0 allocation marks 20pp over target", hb("A").gapMarks, 0, 1e-6);
  check("so it scores only its cheapness half", hb("A").finalScore, combined(100, 0), 1e-6);
  check("and the underweight one wins instead", heavy.recommendation?.symbol, "B");
}

// ════════════════════════════════════════════════════════════════════════════
console.log("\n── MARKS DEPEND ONLY ON THE ETF ITSELF ──");
{
  /** Each ETF's live price against a flat 100 average, target and portfolio weight. */
  type Spec = { symbol: string; live: number; target: number | null; weight: number };
  const field = (specs: Spec[]) =>
    runStrategy({
      // getWatchlist() orders by symbol, so this is the order the app sees.
      watchlist: [...specs]
        .sort((a, b) => a.symbol.localeCompare(b.symbol))
        .map((s) => ({ symbol: s.symbol, name: s.symbol, targetPct: s.target })),
      holdings: specs.filter((s) => s.weight > 0).map((s) => ({ symbol: s.symbol, units: (s.weight * 100) / s.live })),
      settings: SETTINGS,
      prices: new Map(specs.map((s) => [s.symbol, priceRow({ symbol: s.symbol, livePrice: s.live })])),
      priceFailures: [],
      nowMs: NOW,
    });

  // Relative marks gave these two 100/0 and 0/100: a 50-50 tie, won by whichever
  // symbol sorted first — the ETF 25pp over target, for a 2-paisa difference.
  const overweightCheaper = { live: 99.98, target: 50, weight: 75 };
  const underweight = { symbol: "BBB", live: 100, target: 50, weight: 25 };
  const first = field([{ symbol: "AAA", ...overweightCheaper }, underweight]);
  check("a 0.02% discount does not outweigh 25pp over target", first.recommendation?.symbol, "BBB");
  ok(
    "and the two do not tie",
    Math.abs(first.ranked[0].finalScore - first.ranked[1].finalScore) > 10,
    JSON.stringify(first.ranked.map((c) => c.finalScore)),
  );
  const renamed = field([{ symbol: "ZZZ", ...overweightCheaper }, underweight]);
  check("renaming the ETFs does not change the pick", renamed.recommendation?.symbol, "BBB");

  // The reverse: a real discount against a trivial allocation difference.
  const deep = field([
    { symbol: "DEEP", live: 92, target: 50, weight: 50.1 },
    { symbol: "EVEN", live: 100, target: 50, weight: 49.9 },
  ]);
  check("an 8% discount beats being 0.2pp less underweight", deep.recommendation?.symbol, "DEEP");

  // An ETF that comes last either way must not decide between the other two.
  const pair = [
    { symbol: "AAA", live: 97, target: 40, weight: 40 },
    { symbol: "BBB", live: 99, target: 30, weight: 20 },
  ];
  const calm = field([...pair, { symbol: "CCC", live: 100, target: 30, weight: 40 }]);
  const spiked = field([...pair, { symbol: "CCC", live: 110, target: 30, weight: 40 }]);
  const scoreOf = (r: typeof calm, s: string) => r.ranked.find((c) => c.symbol === s)!.finalScore;
  check("a third ETF's price leaves AAA's score alone", scoreOf(spiked, "AAA"), scoreOf(calm, "AAA"));
  check("and BBB's", scoreOf(spiked, "BBB"), scoreOf(calm, "BBB"));
  check("so it cannot flip the pick between them", spiked.recommendation?.symbol, calm.recommendation?.symbol);
  check("and it really does come last in both", [calm.ranked[2].symbol, spiked.ranked[2].symbol], ["CCC", "CCC"]);

  // A flat day: differences of a few hundredths of a percent are noise.
  const flatDay = field([
    { symbol: "N1", live: 99.99, target: null, weight: 0 },
    { symbol: "N2", live: 99.97, target: null, weight: 0 },
  ]);
  const spread = Math.abs(flatDay.ranked[0].cheapnessMarks - flatDay.ranked[1].cheapnessMarks);
  ok("a 0.02% price difference moves cheapness marks by well under 1", spread < 1, `spread ${spread}`);

  // A lone eligible ETF is marked on its own numbers, not parked at neutral.
  const alone = field([{ symbol: "SOLO", live: 96, target: 100, weight: 100 }]);
  check(
    "a single eligible ETF still earns its real cheapness marks",
    alone.ranked[0].cheapnessMarks,
    markCheapness(4),
    1e-9,
  );
}

// Exact ties go to the more underweight ETF, not to alphabetical order.
{
  // AAA: 4% below (90 marks), 8pp over (30) -> 60.
  // ZZZ: at average (50 marks), 8pp under (70) -> 60.
  const r = runStrategy({
    watchlist: [
      { symbol: "AAA", name: "aaa", targetPct: 50 },
      { symbol: "ZZZ", name: "zzz", targetPct: 50 },
    ],
    holdings: [
      { symbol: "AAA", units: 5800 / 96 },
      { symbol: "ZZZ", units: 4200 / 100 },
    ],
    settings: SETTINGS,
    prices: new Map([
      ["AAA", priceRow({ symbol: "AAA", livePrice: 96 })],
      ["ZZZ", priceRow({ symbol: "ZZZ", livePrice: 100 })],
    ]),
    priceFailures: [],
    nowMs: NOW,
  });
  ok(
    "the two really do tie",
    Math.abs(r.ranked[0].finalScore - r.ranked[1].finalScore) < 1e-9,
    JSON.stringify(r.ranked.map((c) => c.finalScore)),
  );
  check("the tie goes to the underweight ETF", r.recommendation?.symbol, "ZZZ");
}

// No targets anywhere: every gap is 0, so cheapness alone decides.
{
  const watchlist = [
    { symbol: "DEEP", name: "deep dip", targetPct: null },
    { symbol: "MILD", name: "mild dip", targetPct: null },
  ];
  const r = runStrategy({
    watchlist,
    holdings: [],
    settings: SETTINGS,
    prices: new Map([
      ["DEEP", priceRow({ symbol: "DEEP", livePrice: 92 })],
      ["MILD", priceRow({ symbol: "MILD", livePrice: 99 })],
    ]),
    priceFailures: [],
    nowMs: NOW,
  });
  ok(
    "with no targets every ETF gets neutral allocation marks",
    r.ranked.every((c) => c.gapMarks === NEUTRAL_MARKS),
  );
  check("so the cheapest wins", r.recommendation?.symbol, "DEEP");
  ok(
    "and no target is reported as implied",
    r.ranked.every((c) => !c.targetImplied && c.targetPct === null),
  );
}

// Once other ETFs have targets, one without a target is held to 0%.
{
  // AAA + BBB targets already add up to 100. UUU has none but is 30% of the
  // portfolio — and at 5% below its average it is by far the cheapest. Counted
  // as "on target" it would score 75 and win; held to 0% it scores 50.
  const live: Record<string, number> = { AAA: 100, BBB: 101, UUU: 95 };
  const run = (weights: Record<string, number>) =>
    runStrategy({
      watchlist: [
        { symbol: "AAA", name: "aaa", targetPct: 50 },
        { symbol: "BBB", name: "bbb", targetPct: 50 },
        { symbol: "UUU", name: "untargeted", targetPct: null },
      ],
      holdings: Object.entries(weights)
        .filter(([, w]) => w > 0)
        .map(([symbol, w]) => ({ symbol, units: (w * 100) / live[symbol] })),
      settings: SETTINGS,
      prices: new Map(Object.entries(live).map(([symbol, livePrice]) => [symbol, priceRow({ symbol, livePrice })])),
      priceFailures: [],
      nowMs: NOW,
    });

  const held = run({ AAA: 40, BBB: 30, UUU: 30 });
  const u = held.ranked.find((c) => c.symbol === "UUU")!;
  check("an untargeted ETF is measured against 0%", u.targetPct, 0);
  ok("and says the 0% is implied, not set", u.targetImplied);
  check("so 30% of the portfolio is 30pp over", u.gapPct, -30, 1e-6);
  check("which earns 0 allocation marks", u.gapMarks, 0, 1e-6);
  ok(
    "so being cheapest no longer wins it the pick",
    held.recommendation?.symbol !== "UUU",
    `picked ${held.recommendation?.symbol}`,
  );
  check("the most underweight ETF wins instead", held.recommendation?.symbol, "BBB");
  ok(
    "ETFs with their own target are not marked implied",
    held.ranked.filter((c) => c.symbol !== "UUU").every((c) => !c.targetImplied),
  );

  const unheld = run({ AAA: 50, BBB: 50, UUU: 0 });
  const fresh = unheld.ranked.find((c) => c.symbol === "UUU")!;
  check("not held at all, it sits exactly on its 0%", fresh.gapPct, 0, 1e-9);
  check("so allocation neither helps nor hurts it", fresh.gapMarks, NEUTRAL_MARKS, 1e-9);
}

// ════════════════════════════════════════════════════════════════════════════
console.log("\n── NO TREND FILTER ──");
{
  // Falling steadily from 130 to 100, live under every average.
  const falling = Array.from({ length: 300 }, (_, i) => 130 - (30 * i) / 299);
  const r = runStrategy({
    watchlist: [{ symbol: "SLIDE", name: "still falling", targetPct: 100 }],
    holdings: [],
    settings: SETTINGS,
    prices: new Map([["SLIDE", priceRow({ symbol: "SLIDE", closes: falling, livePrice: 99 })]]),
    priceFailures: [],
    nowMs: NOW,
  });
  check("an ETF below its 50- and 14-day averages is still considered", r.recommendation?.symbol, "SLIDE");
  ok("and reads as cheap against its 14-day average", (r.ranked[0]?.belowAvgPct ?? 0) > 0);
}

// ════════════════════════════════════════════════════════════════════════════
console.log("\n── PREMIUM OVER FAIR VALUE ──");
{
  const rich = premiumOverFairValue(
    priceRow({ symbol: "MON100", livePrice: 321.82, nav: 277.146, navDate: YESTERDAY }),
    SETTINGS,
    NOW,
  );
  ok("MON100-style premium is ~16%", Math.abs((rich.premiumPct ?? 0) - 16.12) < 0.02, `got ${rich.premiumPct}`);
  check("with no iNAV it is measured against the EOD NAV", rich.premiumSource, "nav");

  const noRef = premiumOverFairValue(priceRow({ symbol: "X" }), SETTINGS, NOW);
  check("missing iNAV and NAV reports unavailable", noRef.premiumUnavailable, "no iNAV or NAV published for this ETF");
  ok("missing iNAV and NAV does not fabricate a premium", noRef.premiumPct === null);

  const oldNav = premiumOverFairValue(priceRow({ symbol: "X", nav: 100, navDate: "2026-07-01" }), SETTINGS, NOW);
  ok("stale NAV is refused rather than trusted", oldNav.premiumPct === null, `got ${oldNav.premiumPct}`);
  ok("and says how stale", (oldNav.premiumUnavailable ?? "").includes("days old"), oldNav.premiumUnavailable ?? "");

  const dayOld = premiumOverFairValue(
    priceRow({ symbol: "MON100", livePrice: 110, nav: 100, navDate: YESTERDAY }),
    SETTINGS,
    NOW,
  );
  ok("a one-day-old NAV is still used (international ETFs lag)", dayOld.premiumPct !== null);

  const both = premiumOverFairValue(
    priceRow({
      symbol: "X",
      livePrice: 101,
      inav: 100,
      inavAt: new Date(NOW - 10 * 60_000).toISOString(),
      nav: 90,
      navDate: YESTERDAY,
    }),
    SETTINGS,
    NOW,
  );
  check("a fresh iNAV is preferred over the EOD NAV", both.premiumSource, "inav");
  check("and the premium is measured against it", both.premiumPct, 1);

  const staleInav = premiumOverFairValue(
    priceRow({
      symbol: "X",
      livePrice: 101,
      inav: 100,
      inavAt: new Date(NOW - 180 * 60_000).toISOString(), // past the 120-minute limit
      nav: 90,
      navDate: YESTERDAY,
    }),
    SETTINGS,
    NOW,
  );
  check("an iNAV past max_inav_age_minutes falls back to the EOD NAV", staleInav.premiumSource, "nav");

  // A reference with no usable date could be from any session: never trusted.
  const undatedInav = premiumOverFairValue(
    priceRow({ symbol: "X", livePrice: 101, inav: 100, inavAt: null, nav: 90, navDate: YESTERDAY }),
    SETTINGS,
    NOW,
  );
  check("an iNAV with no timestamp is not used", undatedInav.premiumSource, "nav");
  check("the dated EOD NAV is used instead", undatedInav.referenceValue, 90);

  const garbledInav = premiumOverFairValue(
    priceRow({ symbol: "X", livePrice: 101, inav: 100, inavAt: "not a time", nav: 90, navDate: YESTERDAY }),
    SETTINGS,
    NOW,
  );
  check("nor is one whose timestamp cannot be read", garbledInav.premiumSource, "nav");

  const onlyUndatedInav = premiumOverFairValue(
    priceRow({ symbol: "X", livePrice: 101, inav: 100, inavAt: null }),
    SETTINGS,
    NOW,
  );
  ok("with nothing else to fall back on, the premium is unavailable", onlyUndatedInav.premiumPct === null);
  check(
    "and says why",
    onlyUndatedInav.premiumUnavailable,
    "iNAV has no usable timestamp, and no NAV published for this ETF",
  );

  const undatedNav = premiumOverFairValue(
    priceRow({ symbol: "X", livePrice: 101, nav: 100, navDate: null }),
    SETTINGS,
    NOW,
  );
  ok("a NAV with no date is not used", undatedNav.premiumPct === null, `got ${undatedNav.premiumPct}`);
  check("and says why", undatedNav.premiumUnavailable, "NAV has no usable date and no fresh iNAV");

  const garbledNav = premiumOverFairValue(
    priceRow({ symbol: "X", livePrice: 101, nav: 100, navDate: "yesterday" }),
    SETTINGS,
    NOW,
  );
  check(
    "nor one whose date cannot be read, without calling it Infinity days old",
    garbledNav.premiumUnavailable,
    "NAV has no usable date and no fresh iNAV",
  );
}

// ════════════════════════════════════════════════════════════════════════════
console.log("\n── THE PREMIUM CAP IS ON THE LIMIT PRICE ──");
{
  // Market price 2.9% over iNAV — under the 3% cap. The limit, 0.2% higher at
  // ₹103.11, is 3.11% over it: an order that fills there pays past the cap.
  const nearCap = premiumOverFairValue(
    priceRow({ symbol: "X", livePrice: 102.9, inav: 100, inavAt: new Date(NOW - 5 * 60_000).toISOString() }),
    SETTINGS,
    NOW,
  );
  check("the market premium is still measured at the live price", nearCap.premiumPct, 2.9, 1e-9);
  check("and the premium at the limit price alongside it", nearCap.limitPremiumPct, 3.11, 1e-9);
  ok(
    "the absolute cap fires on the limit price",
    (premiumVerdict(nearCap, SETTINGS, false) ?? "").includes("absolute limit"),
    premiumVerdict(nearCap, SETTINGS, false) ?? "null",
  );

  const roomy = premiumOverFairValue(
    priceRow({ symbol: "X", livePrice: 102.7, inav: 100, inavAt: new Date(NOW - 5 * 60_000).toISOString() }),
    SETTINGS,
    NOW,
  );
  check("a limit that stays under the cap passes", premiumVerdict(roomy, SETTINGS, false), null);

  // The percentile ranks the market premium: the history it is ranked against
  // comes from market closes, so the buffer must not be added on one side only.
  const history = Array.from({ length: 100 }, (_, i) => i / 100); // 0.00% .. 0.99%
  const ranked = premiumOverFairValue(
    priceRow({
      symbol: "X",
      livePrice: 100.85,
      inav: 100,
      inavAt: new Date(NOW - 5 * 60_000).toISOString(),
      premiumHistory: history,
    }),
    SETTINGS,
    NOW,
  );
  ok(
    "the percentile ranks the live-price premium, not the limit one",
    ranked.premiumPctile !== null && ranked.premiumPctile < 90,
    `got ${ranked.premiumPctile}; the limit premium ${ranked.limitPremiumPct} would rank at 100`,
  );
}

// ════════════════════════════════════════════════════════════════════════════
console.log("\n── PREMIUM PERCENTILE GATE ──");
{
  // 100 trailing observations spread evenly over 0.00% .. 0.99%.
  const history = Array.from({ length: 100 }, (_, i) => i / 100);
  const fresh = new Date(NOW - 5 * 60_000).toISOString();
  const at = (premiumPct: number, samples = history) =>
    premiumOverFairValue(
      priceRow({
        symbol: "X",
        livePrice: 100 * (1 + premiumPct / 100),
        inav: 100,
        inavAt: fresh,
        premiumHistory: samples,
      }),
      SETTINGS,
      NOW,
    );

  const unusual = at(1.2); // above every sample, above the floor, under the cap
  check("today's premium is ranked against its own history", unusual.premiumPctile, 100);
  ok(
    "an unusually high premium for this ETF is gated",
    (premiumVerdict(unusual, SETTINGS, false) ?? "").includes("percentile"),
    premiumVerdict(unusual, SETTINGS, false) ?? "null",
  );

  check("a premium typical for this ETF passes", premiumVerdict(at(0.8), SETTINGS, false), null);

  const tight = Array.from({ length: 100 }, () => 0); // a NIFTYBEES-style tracker
  check(
    "a premium under the noise floor is never gated, however unusual",
    premiumVerdict(at(0.5, tight), SETTINGS, false),
    null,
  );

  const thin = at(1.2, history.slice(0, 30));
  check("under 60 samples the percentile stays quiet", thin.premiumPctile, null);
  check("and the gate does not fire", premiumVerdict(thin, SETTINGS, false), null);

  ok(
    "past max_premium_pct the absolute cap fires regardless",
    (premiumVerdict(at(3.5, history.slice(0, 30)), SETTINGS, false) ?? "").includes("absolute limit"),
  );
}

// ════════════════════════════════════════════════════════════════════════════
console.log("\n── PREMIUM-SENSITIVE ETFs FAIL CLOSED ──");
{
  const run = (premiumSensitive: boolean, over: Partial<PriceData> = {}) =>
    runStrategy({
      watchlist: [{ symbol: "INTL", name: "international", targetPct: 100, premiumSensitive }],
      holdings: [],
      settings: SETTINGS,
      prices: new Map([["INTL", priceRow({ symbol: "INTL", ...over })]]),
      priceFailures: [],
      nowMs: NOW,
    });

  const blind = run(true);
  ok(
    "no iNAV or NAV + premium-sensitive -> excluded",
    blind.excluded.some((e) => e.symbol === "INTL" && e.reason.includes("cannot be checked")),
    JSON.stringify(blind.excluded),
  );
  ok("and nothing is recommended", blind.recommendation === null);

  check("the same ETF without the flag is still recommended", run(false).recommendation?.symbol, "INTL");

  const eodOnly = run(true, { nav: 100, navDate: YESTERDAY });
  check("with an EOD NAV it is judged, not refused", eodOnly.recommendation?.symbol, "INTL");
  ok(
    "but warns that the EOD NAV carries a day of drift",
    eodOnly.warnings.some((w) => w.startsWith("INTL:")),
    JSON.stringify(eodOnly.warnings),
  );

  const withInav = run(true, { inav: 100, inavAt: new Date(NOW - 5 * 60_000).toISOString() });
  check("with a fresh iNAV there is nothing to warn about", withInav.warnings, []);

  const undated = run(true, { nav: 100, navDate: null, inav: 100, inavAt: null });
  ok(
    "undated iNAV and NAV + premium-sensitive -> excluded, not waved through",
    undated.excluded.some((e) => e.symbol === "INTL" && e.reason.includes("no usable")),
    JSON.stringify(undated.excluded),
  );
  ok("so nothing is recommended", undated.recommendation === null);
}

// ════════════════════════════════════════════════════════════════════════════
console.log("\n── NSE SESSION CALENDAR ──");
{
  const none = new Set<string>();
  check("Monday morning expects Friday's bar", lastCompletedSession(ist("2026-08-10T10:00:00"), none), "2026-08-07");
  check("after the 15:30 close, today counts", lastCompletedSession(ist("2026-08-10T15:45:00"), none), "2026-08-10");
  check(
    "a listed holiday is skipped",
    lastCompletedSession(ist("2026-08-11T10:00:00"), new Set(["2026-08-10"])),
    "2026-08-07",
  );
  check("Friday to Monday is one session, not three days", sessionsBetween("2026-08-07", "2026-08-10", none), 1);
  check("same day -> 0 sessions", sessionsBetween("2026-08-10", "2026-08-10", none), 0);
}

// ════════════════════════════════════════════════════════════════════════════
console.log("\n── STALE DATA IS REFUSED ──");
{
  // One symbol lags the newest session -> excluded, the fresh one survives.
  const prices = new Map<string, PriceData>([
    ["FRESH", priceRow({ symbol: "FRESH", lastBar: YESTERDAY })],
    ["LAGGY", priceRow({ symbol: "LAGGY", lastBar: "2026-07-28" })],
  ]);
  const r = runStrategy({
    watchlist: [
      { symbol: "FRESH", name: "fresh", targetPct: 50 },
      { symbol: "LAGGY", name: "laggy", targetPct: 50 },
    ],
    holdings: [],
    settings: SETTINGS,
    prices,
    priceFailures: [],
    nowMs: NOW,
  });
  ok(
    "symbol behind the latest session is excluded",
    r.excluded.some((e) => e.symbol === "LAGGY" && e.reason.includes("latest session")),
    JSON.stringify(r.excluded),
  );
  ok(
    "the up-to-date symbol still ranks",
    r.ranked.some((c) => c.symbol === "FRESH"),
  );

  // Everything stale -> refuse outright, name nothing.
  const blocked = runStrategy({
    watchlist: [{ symbol: "A", name: "a", targetPct: 100 }],
    holdings: [],
    settings: SETTINGS,
    prices: new Map([["A", priceRow({ symbol: "A", lastBar: "2026-07-20" })]]),
    priceFailures: [],
    nowMs: NOW,
  });
  ok("missed session flagged", blocked.freshness.missedSession);
  ok("no recommendation when the data missed a session", blocked.recommendation === null);
  ok(
    "reason explains the refusal",
    (blocked.blockedReason ?? "").includes("last completed NSE session"),
    blocked.blockedReason ?? "",
  );

  // The case calendar-day counting got wrong: a weekend is not a gap.
  const monday = runStrategy({
    watchlist: [{ symbol: "A", name: "a", targetPct: 100 }],
    holdings: [],
    settings: { ...SETTINGS, maxBarAgeSessions: 0 },
    prices: new Map([["A", priceRow({ symbol: "A", lastBar: "2026-08-07" })]]),
    priceFailures: [],
    nowMs: ist("2026-08-10T10:00:00"),
  });
  ok(
    "Friday's bar on a Monday morning is fresh, even with zero slack",
    !monday.freshness.missedSession && monday.recommendation !== null,
    JSON.stringify(monday.freshness),
  );
}

// ════════════════════════════════════════════════════════════════════════════
console.log("\n── THIN HISTORY IS EXCLUDED AT THE CONFIGURED BAR ──");
{
  const short = flat(100, 150);
  const run = (minCandles: number) =>
    runStrategy({
      watchlist: [{ symbol: "NEW", name: "recently listed", targetPct: 100 }],
      holdings: [],
      settings: { ...SETTINGS, minCandles },
      prices: new Map([["NEW", priceRow({ symbol: "NEW", closes: short })]]),
      priceFailures: [],
      nowMs: NOW,
    });
  ok(
    "150 closes excluded when 252 required",
    run(252).excluded.some((e) => e.symbol === "NEW" && e.reason.includes("need 252")),
  );
  check("lowering the bar admits it", run(120).recommendation?.symbol, "NEW");
}

// ════════════════════════════════════════════════════════════════════════════
console.log("\n── PREMIUM BLOCKS A BUY END-TO-END ──");
{
  const r = runStrategy({
    watchlist: [
      { symbol: "RICH", name: "at a premium", targetPct: 50 },
      { symbol: "FAIR", name: "at NAV", targetPct: 50 },
    ],
    holdings: [],
    settings: SETTINGS,
    prices: new Map([
      // RICH is the deeper discount — it would win on marks if it got that far.
      ["RICH", priceRow({ symbol: "RICH", livePrice: 95, nav: 82, navDate: YESTERDAY })],
      ["FAIR", priceRow({ symbol: "FAIR", livePrice: 100, nav: 100, navDate: YESTERDAY })],
    ]),
    priceFailures: [],
    nowMs: NOW,
  });
  ok(
    "ETF far above NAV is excluded",
    r.excluded.some((e) => e.symbol === "RICH" && e.reason.includes("absolute limit")),
    JSON.stringify(r.excluded),
  );
  check("the fairly-priced one is recommended", r.recommendation?.symbol, "FAIR");
}

// ════════════════════════════════════════════════════════════════════════════
console.log("\n── INTEGRITY GATES ──");
{
  // A held symbol with no price would be valued at zero and skew every weight.
  const unpriced = runStrategy({
    watchlist: [{ symbol: "A", name: "a", targetPct: 100 }],
    holdings: [
      { symbol: "A", units: 1 },
      { symbol: "GOLD", units: 10 },
    ],
    settings: SETTINGS,
    prices: new Map([["A", priceRow({ symbol: "A" })]]),
    priceFailures: [],
    nowMs: NOW,
  });
  check("an unpriced holding is reported", unpriced.unpricedHoldings, ["GOLD"]);
  ok(
    "and blocks the recommendation",
    unpriced.recommendation === null && (unpriced.blockedReason ?? "").includes("GOLD"),
    unpriced.blockedReason ?? "",
  );

  const withTargets = (targets: Array<number | null>) => {
    const watchlist = targets.map((targetPct, i) => ({ symbol: `E${i}`, name: `e${i}`, targetPct }));
    return runStrategy({
      watchlist,
      holdings: [],
      settings: SETTINGS,
      prices: pricesFor(watchlist),
      priceFailures: [],
      nowMs: NOW,
    });
  };

  const slightlyOff = withTargets([50, 47]);
  ok(
    "targets 3pp off warn",
    slightlyOff.warnings.some((w) => w.startsWith("Targets sum")),
    JSON.stringify(slightlyOff.warnings),
  );
  ok("but still recommend", slightlyOff.recommendation !== null);

  const wayOff = withTargets([50, 40]);
  ok(
    "targets 10pp off block the run",
    wayOff.recommendation === null && (wayOff.blockedReason ?? "").includes("targets sum"),
    wayOff.blockedReason ?? "",
  );

  const noTargets = withTargets([null, null]);
  check("no targets at all is not a target-sum problem", noTargets.warnings, []);
  ok("and still recommends", noTargets.recommendation !== null);
}

// ════════════════════════════════════════════════════════════════════════════
console.log("\n── BUDGET, SIZING AND PROJECTION ──");
{
  const r = runStrategy({
    watchlist: [{ symbol: "A", name: "a", targetPct: 100 }],
    holdings: [{ symbol: "A", units: 1 }],
    settings: SETTINGS,
    prices: new Map([["A", priceRow({ symbol: "A" })]]),
    priceFailures: [],
    nowMs: NOW,
  });
  const rec = r.recommendation!;
  check("limit price sits limitBufferPct above live", rec.limitPrice, 100.2);
  check("as many whole units as the budget allows", rec.qty, 24);
  ok("cost stays inside the budget", rec.cost <= SETTINGS.budget, `cost=${rec.cost}`);
  check("and is not flagged", rec.overBudget, false);
  check("leftover is what the budget did not use", rec.leftover, 95.2, 1e-9);
  ok("projected weight is reported", rec.projectedPct > 0);
}

// The case this rule exists for: one unit of the pick costs more than the budget.
{
  const r = runStrategy({
    watchlist: [{ symbol: "DEAR", name: "one unit over budget", targetPct: 100 }],
    holdings: [],
    settings: { ...SETTINGS, budget: 2000 },
    prices: new Map([["DEAR", priceRow({ symbol: "DEAR", closes: flat(2500), livePrice: 2500 })]]),
    priceFailures: [],
    nowMs: NOW,
  });
  const rec = r.recommendation;
  check("a pick costing ₹2,505 a unit on a ₹2,000 budget is still recommended", rec?.symbol, "DEAR");
  check("as the minimum of one unit", rec?.qty, 1);
  check("costing that one unit", rec?.cost, 2505);
  check("flagged as over budget", rec?.overBudget, true);
  check("with leftover showing how far over", rec?.leftover, -505, 1e-9);
  check("and nothing is excluded for it", r.excluded, []);
}

// The over-budget pick is not skipped in favour of an affordable runner-up.
{
  const r = runStrategy({
    watchlist: [
      { symbol: "PRICEY", name: "pricey", targetPct: 34 },
      { symbol: "B", name: "b", targetPct: 33 },
      { symbol: "C", name: "c", targetPct: 33 },
    ],
    holdings: [],
    settings: SETTINGS,
    prices: new Map([
      // 10% under its average and the biggest target: tops both marks.
      ["PRICEY", priceRow({ symbol: "PRICEY", closes: flat(10_000), livePrice: 9000 })],
      ["B", priceRow({ symbol: "B", livePrice: 98 })],
      ["C", priceRow({ symbol: "C", livePrice: 100 })],
    ]),
    priceFailures: [],
    nowMs: NOW,
  });
  check("an ETF over budget is still marked", r.ranked.find((c) => c.symbol === "PRICEY")?.cheapnessMarks, 100);
  check("and wins when it scores highest", r.recommendation?.symbol, "PRICEY");
  check("as one unit", r.recommendation?.qty, 1);
}

// The boundary: one unit exactly at the budget fits; one paisa under does not.
{
  check("one unit exactly at budget is not over", sizeOrder(100, 100.2, 0.2), {
    qty: 1,
    limitPrice: 100.2,
    cost: 100.2,
    overBudget: false,
  });
  check("a paisa short of one unit -> one unit, over budget", sizeOrder(100, 100.19, 0.2), {
    qty: 1,
    limitPrice: 100.2,
    cost: 100.2,
    overBudget: true,
  });
  check("room for more than one unit is never flagged", sizeOrder(100, 250, 0.2).overBudget, false);
}

console.log("\n── PORTFOLIO: EVERY WATCHLIST ETF HAS A ROW ──");

{
  const prices = new Map([
    ["HELD", priceRow({ symbol: "HELD", livePrice: 110 })],
    ["NEW", priceRow({ symbol: "NEW", livePrice: 50 })],
    ["GOLD", priceRow({ symbol: "GOLD", livePrice: 20 })],
  ]);
  const holdings = [
    { symbol: "HELD", units: 10, avgPrice: 100 },
    { symbol: "GOLD", units: 5, avgPrice: null },
  ];
  const { rows, totals } = valuePortfolio(holdings, prices, new Set(["HELD", "NEW"]));
  const fresh = rows.find((r) => r.symbol === "NEW");

  check(
    "a watchlist ETF you don't hold is listed",
    rows.map((r) => r.symbol),
    ["HELD", "GOLD", "NEW"],
  );
  check("with zero units", fresh?.units, 0);
  check("and nothing invested, rather than an unknown basis", fresh?.invested, 0);
  check("and no P&L to report", fresh?.pnl, null);
  check("and no weight", fresh?.weight, 0);
  check("a held watchlist ETF is listed once", rows.filter((r) => r.symbol === "HELD").length, 1);

  // The unheld row must leave every figure exactly as the holdings alone give it.
  const alone = valuePortfolio(holdings, prices, new Set(["HELD"])).totals;
  check("it changes no total", totals, alone);
  check("it isn't counted as missing an average price", totals.countWithoutBasis, 1);
  check(
    "or as unpriced, even with no price at all",
    valuePortfolio([], new Map(), new Set(["NEW"])).totals.countUnpriced,
    0,
  );
}

console.log("\n── PORTFOLIO: RECORDING A BUY ──");

check("a first buy is bought at its own price", afterBuy({ units: 0, avgPrice: null }, 37, 66.13), {
  units: 37,
  avgPrice: 66.13,
});
// 45 x 62.61 + 37 x 66.13 = 5264.26 over 82 units = 64.198..., shown to the paisa.
check("a further buy moves to the weighted average", afterBuy({ units: 45, avgPrice: 62.61 }, 37, 66.13), {
  units: 82,
  avgPrice: 64.2,
});
check("buying at the average leaves it alone", afterBuy({ units: 10, avgPrice: 50 }, 5, 50), {
  units: 15,
  avgPrice: 50,
});
check("an unknown average stays unknown rather than guessed", afterBuy({ units: 10, avgPrice: null }, 5, 50), {
  units: 15,
  avgPrice: null,
});

console.log(`\n${fail === 0 ? "✅ ALL PASS" : "❌ FAILURES"} — ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
