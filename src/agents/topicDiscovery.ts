/**
 * Topic Discovery — Stages 0-2 of the pipeline redesign (see
 * pipeline-redesign-architecture.md; that file was not found in the repo
 * at the time this was written, so the query classes and verdict rubric
 * below are reconstructed from the spec given directly in the build
 * request, not read from the doc).
 *
 * STANDALONE. Does not modify, import from, or get imported by
 * agents/newsApiSync.ts, agents/sanityPublisher.ts (except the read-only
 * getSanityClient for the shadow-mode comparison query), agents/editorAgent.ts,
 * or src/agents/researchAgent.ts. Runs alongside the existing 5-slot
 * pipeline, not in place of it. SHADOW MODE ONLY: fetches from Bright Data's
 * SERP API (primary) / SerpAPI (fallback on error/timeout/empty/non-200),
 * classifies with OpenAI, logs to a file outside the repo. Never publishes
 * to Sanity.
 *
 * Stage 1 classification runs on OpenAI's Responses API (gpt-5.4-mini),
 * the PERMANENT default provider as of this build — not Gemini. (History:
 * OpenAI was the original implementation; commit a8d155c swapped to
 * Gemini 3.7 Flash for a session; that swap is reverted here after live
 * testing showed OpenAI's web_search tool completing 18/18 Stage 1 calls
 * with zero errors in a real run, vs. Gemini's volatile 503 "high demand"
 * rate (10%-55% failures across multiple real runs, even with retry-with-
 * backoff added). Output parsing/shape (verdict/section/relevanceScore/
 * subjectTag/excludeAsCrimeTragedy/editorialFit) is unchanged by the
 * provider choice.
 *
 * Stage 1 now runs a cheap, no-search pre-pass before the expensive
 * web_search-grounded call: one plain OpenAI call per candidate (no tools,
 * headline/snippet only) asks for the same classification PLUS a
 * self-reported confidence. A candidate is accepted straight from the
 * cheap pass — skipping the expensive search call entirely — only when
 * confidence is "high" AND the verdict is unambiguously "direct-local" or
 * "national-skip"; "national-reframe" and "national-verify-local" always
 * fall through to the expensive pass regardless of self-reported
 * confidence, since both verdicts are inherently about facts the model
 * cannot know without searching. See runStage1QuickPassForCandidate /
 * quickPassIsHighConfidence.
 *
 * `normalizeSourceRow` / `mergeSourcesByUrl` from src/agents/researchAgent.ts
 * were ported (copied, not imported — they are not exported there) and
 * adapted to the {title,url,summary} shape this module needs. `htmlToPlainText`
 * was NOT ported: Stage 1 is a locality read, not article research, and does
 * not fetch full page text or use Playwright.
 */
import axios from 'axios';
import { writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';

import { config } from '../../config';
import { getSanityClient } from '../../agents/sanityPublisher';
import { geminiChatJson, withGeminiFallback } from '../../agents/geminiAgent';

const SERPAPI_SEARCH = 'https://serpapi.com/search.json';
const BRIGHTDATA_REQUEST_URL = 'https://api.brightdata.com/request';
const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';
const STAGE1_OPENAI_MODEL = 'gpt-5.4-mini';

/**
 * After Stage 0 pool + dedupe, keep at most this many candidates (newest
 * first) before Stage 1. 80 = 20 (cannabis) + 20 (lifestyle) + 18 (sports) +
 * 6 (health-wellness) reserved slots + 16 general pool. On 2026-09-25
 * SPORTS_RESERVED_SLOTS was raised 6→18 WITHOUT changing this cap — funded
 * entirely by the general pool shrinking 28→16 (see SPORTS_RESERVED_SLOTS'
 * comment for why). Before that: raised from 44 to 80 on 2026-09-18 specifically to grow CANNABIS_RESERVED_SLOTS and
 * LIFESTYLE_RESERVED_SLOTS 10→20 each (+20 total, the two verticals with
 * the worst raw-supply-discard ratios); sports-az and health-wellness-az
 * reserves are UNCHANGED, per the same reasoning as the prior raise below
 * — sports-az already has its own per-team diversity cap
 * (SPORTS_ENTITY_MAX_PER_SLOT) and isn't exhibiting the discard problem,
 * and health-wellness-az's raw supply skews national/generic rather than
 * AZ-specific. The general pool is untouched as a constant — it's derived
 * as the remainder (see buildCappedStage0Pool) and grows from 12→28
 * automatically as a side effect of the reserve increases, not a separate
 * decision. Prior history: raised from 36 to 44 on 2026-09-14 specifically
 * to grow CANNABIS_RESERVED_SLOTS and LIFESTYLE_RESERVED_SLOTS 6→10 each
 * (+8 total); sports-az and health-wellness-az reserves were UNCHANGED,
 * and the 12-slot general pool was unchanged too — that raise only
 * enlarged the two reserves. Confirmed via investigation (2026-09-14, real
 * run + Sept 6 shadow log) that cannabis-az and lifestyle-az each had
 * 54-99 raw near-deduped candidates/day against only 6 reserved slots,
 * discarding 89-94% of raw supply purely on same-class recency —
 * including genuinely good, on-brand, AZ-specific candidates (e.g.
 * "Phoenix's best Labor Day weekend parties", "Phoenix Curaleaf workers
 * win first union contract") that lost only because they were a day or
 * two older than whatever published same-day. Even after the 6→10 raise,
 * cannabis-az/lifestyle-az raw supply (236/303 candidates/day as of
 * 2026-09-17) still dwarfed the 10-slot reserves, so this raise continues
 * the same fix rather than reopening the question. health-wellness-az was
 * deliberately left at 6: its raw supply skews national/generic (Harvard
 * Health, NYT wire content) rather than AZ-specific, so raising its slice
 * has lower expected value. sports-az was deliberately left at 6 too — it
 * already has its own per-team diversity cap (SPORTS_ENTITY_MAX_PER_SLOT)
 * from a prior fix and isn't exhibiting the same problem. Older history:
 * 24→36 (2026-09-04, uniform 1.5x scale) verified the cap itself, not
 * Stage 1's ~56-63% pass rate, was the bottleneck; 20→24 added
 * HEALTH_WELLNESS_RESERVED_SLOTS.
 */
export const STAGE1_CANDIDATE_CAP = 80;
/** Stage 1 in-flight concurrency — batches, not one Promise.all across the whole capped list. */
const STAGE1_BATCH_SIZE = 4;
/**
 * Slots within STAGE1_CANDIDATE_CAP reserved specifically for cannabis-az
 * topics, filled by recency WITHIN the cannabis-az class only — so
 * cannabis-az doesn't have to win a pure combined-recency race against
 * same-day breaking local/national news, which it was confirmed to lose
 * entirely on high-news-volume days despite healthy raw volume. Backfilled
 * from the general combined pool if cannabis-az has fewer than this many
 * candidates (see runStage0Discovery). Raised 4→6 on 2026-09-04 alongside
 * STAGE1_CANDIDATE_CAP's 24→36 raise (uniform 1.5x scale, ratio unchanged).
 * Raised 6→10 on 2026-09-14 (alongside LIFESTYLE_RESERVED_SLOTS, alongside
 * STAGE1_CANDIDATE_CAP's 36→44 raise): confirmed cannabis-az averages
 * 54+ raw near-deduped candidates/day, so the old 6-slot reserve was
 * discarding ~89% of same-day-or-recent AZ cannabis coverage purely on
 * recency-within-class, not quality. sports-az/health-wellness-az were not
 * touched in this raise — see STAGE1_CANDIDATE_CAP's comment for why.
 * Raised 10→20 on 2026-09-18 (alongside LIFESTYLE_RESERVED_SLOTS, alongside
 * STAGE1_CANDIDATE_CAP's 44→80 raise): cannabis-az raw supply (236
 * candidates as of 2026-09-17) still ran ~23.6:1 against the 10-slot
 * reserve, so the same discard problem persisted even after the prior
 * raise. sports-az/health-wellness-az were again not touched — see
 * STAGE1_CANDIDATE_CAP's comment for why.
 */
const CANNABIS_RESERVED_SLOTS = 20;
/**
 * Same mechanism as CANNABIS_RESERVED_SLOTS, mirrored exactly for
 * lifestyle-az (food/nightlife/events discovery) — confirmed the same
 * under-representation pattern in tonight's real KEEP lists: cannabis and
 * weather/news/sports dominated while food/nightlife barely showed up on
 * pure combined recency, the same symptom that justified the cannabis
 * reserve originally. Filled by recency WITHIN lifestyle-az only,
 * backfilled from the general pool if under-filled (see
 * runStage0Discovery). Raised 4→6 on 2026-09-04 alongside
 * STAGE1_CANDIDATE_CAP's 24→36 raise (uniform 1.5x scale, ratio unchanged).
 * Raised 6→10 on 2026-09-14 (alongside CANNABIS_RESERVED_SLOTS, alongside
 * STAGE1_CANDIDATE_CAP's 36→44 raise): confirmed lifestyle-az averages
 * 99+ raw near-deduped candidates/day, so the old 6-slot reserve was
 * discarding ~94% of same-day-or-recent AZ food/nightlife/events coverage
 * purely on recency-within-class — including specific, on-brand, usable
 * candidates like "Phoenix's best Labor Day weekend parties of 2026" that
 * lost only on age, not quality. sports-az/health-wellness-az were not
 * touched in this raise — see STAGE1_CANDIDATE_CAP's comment for why.
 * Raised 10→20 on 2026-09-18 (alongside CANNABIS_RESERVED_SLOTS, alongside
 * STAGE1_CANDIDATE_CAP's 44→80 raise): lifestyle-az raw supply (303
 * candidates as of 2026-09-17) still ran ~30.3:1 against the 10-slot
 * reserve, the worst raw-supply-discard ratio of the four reserved
 * verticals, so the same discard problem persisted even after the prior
 * raise. sports-az/health-wellness-az were again not touched — see
 * STAGE1_CANDIDATE_CAP's comment for why.
 */
const LIFESTYLE_RESERVED_SLOTS = 20;
/**
 * Same mechanism again, mirrored exactly for sports-az (Cardinals/Suns/
 * Diamondbacks/ASU/real game coverage) — added after an investigation
 * (2026-08-17) found zero MLB/Cardinals topics in a capped-20 pool where
 * 5 slots (25%) were consumed by sportsdata.usatoday.com auto-generated
 * schedule-stub pages ("Team at Team - NBA News - <future date>", no
 * snippet, no article content) riding in through the generic local-native
 * queries — there was no dedicated sports query lane at all, so real
 * sports journalism had no protected path into the pool the way cannabis
 * and lifestyle now do. The stub pages themselves are excluded separately
 * (see LOW_VALUE_STUB_DOMAINS below); this reserve exists so real sports
 * coverage doesn't *also* have to win a bare combined-recency race against
 * same-day breaking local/national news, same justification as the other
 * two reserves. Filled by recency WITHIN sports-az only, backfilled from
 * the general pool if under-filled (see runStage0Discovery). Raised 4→6
 * on 2026-09-04 alongside STAGE1_CANDIDATE_CAP's 24→36 raise (uniform
 * 1.5x scale, ratio unchanged). Raised 6→18 on 2026-09-25, funded by
 * shrinking the general pool 28→16 (STAGE1_CANDIDATE_CAP unchanged at 80):
 * real pool data showed 239 raw sports-az candidates competing for 6
 * slots (39.8:1, the worst ratio of any reserved class), and sports
 * coverage is daily/fresh rather than evergreen, so extra slots here
 * should yield genuinely new topics rather than already-seen noise.
 */
const SPORTS_RESERVED_SLOTS = 18;
/**
 * Per-team/entity cap WITHIN sports-az's own reserved quota — confirmed
 * real problem (2026-09 investigation): pure recency-within-class ranking
 * let one hot subject (e.g. the Diamondbacks on a game day, publishing
 * fresh coverage every few hours) mathematically sweep 7-8 of ~15 final
 * pool slots, crowding out equally-newsworthy but less frequently-updated
 * subjects (Arizona Cardinals season-opening-week news, ASU). This does
 * NOT reduce SPORTS_RESERVED_SLOTS or change its fill mechanism when
 * there's genuine team diversity available — it only kicks in when one
 * team's raw supply would otherwise dominate. 2 was chosen (not 3) to
 * guarantee at least 3 distinct teams got represented across the original
 * 6 slots (at 18 slots, up to 9 distinct teams) whenever that many teams
 * have real coverage that day, while still allowing a single very newsy
 * team to take 2 of the reserved slots when diversity
 * genuinely isn't available (see capSportsReservedSlotsByEntity's overflow
 * handling for what happens to the rest of that team's candidates).
 */
const SPORTS_ENTITY_MAX_PER_SLOT = 2;
/**
 * Keyword-based entity identification for sports-az candidates — matched
 * directly from STAGE0_QUERIES' own sports-az team list below, the same
 * "classify from title text, no separate extraction pipeline" approach
 * already used by sufficiencyGate.ts's BUSINESS_DEAL_KEYWORD_RE/
 * ENTITY_TITLE_RE (checked first as the reusable precedent per this
 * build's own instructions) — reused here as a philosophy, not literal
 * code, since that module classifies acquisition-shaped titles by capturing
 * two free-text entity names, a different problem (open-ended entities)
 * from this one (a small, known, enumerable list of AZ teams). A fixed
 * alias list is simpler and more reliable than generic NER for a list this
 * short and this static. Order matters where one name is a substring
 * concern (none currently overlap, but keep specific-before-generic if a
 * future alias ever would).
 */
const SPORTS_ENTITY_ALIASES: { entity: string; re: RegExp }[] = [
  { entity: 'Arizona Cardinals', re: /\bcardinals\b/i },
  { entity: 'Phoenix Suns', re: /\bsuns\b/i },
  { entity: 'Arizona Diamondbacks', re: /\b(diamondbacks|d-?backs)\b/i },
  { entity: 'ASU Sun Devils', re: /\b(asu|arizona state|sun devils)\b/i },
  { entity: 'Phoenix Mercury', re: /\bmercury\b/i },
  { entity: 'Arizona Wildcats', re: /\b(arizona wildcats|u of a wildcats|\bwildcats\b)\b/i },
  { entity: 'Grand Canyon University', re: /\b(grand canyon university|\bgcu\b)\b/i },
  { entity: 'NAU Lumberjacks', re: /\b(nau|northern arizona university|lumberjacks)\b/i },
  { entity: 'Arizona Rattlers', re: /\brattlers\b/i },
  { entity: 'Phoenix Rising', re: /\bphoenix rising\b/i },
];

/**
 * Best-effort team/entity name for a sports-az candidate — matches the
 * fixed alias list above via its title. Falls back to the item's own title
 * (a unique, never-shared key) when no known team matches, so an
 * unrecognized item is never accidentally lumped in with — or capped
 * against — anything else; the per-entity cap only ever constrains
 * candidates this function can confidently identify as the same team.
 */
function extractSportsEntity(item: RawNewsItem): string {
  for (const { entity, re } of SPORTS_ENTITY_ALIASES) {
    if (re.test(item.title)) return entity;
  }
  return `unrecognized:${item.title}`;
}

/**
 * Same recency ordering as capStage0PoolByRecency (undated items sort
 * last), extracted as its own function so capSportsReservedSlotsByEntity
 * below can walk the list in recency order while applying the per-entity
 * cap, without duplicating the comparator.
 */
function sortByRecencyDesc(items: RawNewsItem[]): RawNewsItem[] {
  const tagged = items.map((it, idx) => ({ it, idx }));
  tagged.sort((a, b) => {
    const ta = a.it.publishedDate?.getTime();
    const tb = b.it.publishedDate?.getTime();
    if (ta != null && tb != null && tb !== ta) return tb - ta;
    if (ta != null && tb == null) return -1;
    if (ta == null && tb != null) return 1;
    return a.idx - b.idx;
  });
  return tagged.map((x) => x.it);
}

/**
 * Fills sports-az's reserved quota by recency, same as every other reserved
 * class, but skips a candidate once its team/entity has already filled
 * SPORTS_ENTITY_MAX_PER_SLOT reserved slots — the next-freshest candidate
 * from a DIFFERENT team takes that slot instead. Candidates skipped purely
 * for hitting the per-entity cap (not for running out of slots) are
 * returned separately as `overflow`, distinct from `reserved` — see Part B
 * (runStage0Discovery's general-pool eligibility logic) for how overflow is
 * treated: it must NOT quietly slip into a general-pool slot instead, which
 * would undo the whole point of capping it here.
 *
 * The per-entity cap is a DIVERSITY PREFERENCE, not a hard ceiling on the
 * reserve's total size: a second backfill pass relaxes it to fill any
 * slots still open after the first pass, from the same recency-ordered
 * overflow, whenever there simply aren't enough distinct teams in supply
 * that day to reach `maxSlots` on diversity alone (confirmed real gap
 * found while testing this function: 3 teams x cap-of-2 = 6 in theory, but
 * with only 3 distinct teams and one of them (Cardinals) supplying just 1
 * candidate, the first pass alone left slot 6 unfilled at 5/6 — which
 * incorrectly read as sportsQuotaFull=false downstream, letting the
 * remaining Diamondbacks overflow leak into the general pool anyway and
 * defeating Part B's whole purpose). Backfilling keeps the diversity
 * benefit whenever real diversity exists, while still fully consuming
 * sports-az's own quota (and therefore correctly triggering Part B's
 * double-dip exclusion) whenever total sports-az supply is genuinely high,
 * which is exactly the over-supplied-day scenario this whole fix targets.
 */
function capSportsReservedSlotsByEntity(
  items: RawNewsItem[],
  maxSlots: number,
  maxPerEntity: number
): { reserved: RawNewsItem[]; overflow: RawNewsItem[] } {
  const sorted = sortByRecencyDesc(items);
  const reserved: RawNewsItem[] = [];
  const firstPassOverflow: RawNewsItem[] = [];
  const perEntityCount = new Map<string, number>();

  for (const it of sorted) {
    if (reserved.length >= maxSlots) {
      firstPassOverflow.push(it);
      continue;
    }
    const entity = extractSportsEntity(it);
    const count = perEntityCount.get(entity) ?? 0;
    if (count >= maxPerEntity) {
      firstPassOverflow.push(it);
      continue;
    }
    reserved.push(it);
    perEntityCount.set(entity, count + 1);
  }

  // Backfill pass — already in recency order (firstPassOverflow was built
  // by walking `sorted` in order), so simply taking from the front fills
  // the remaining slots with the next-freshest candidates regardless of
  // which team they're from.
  const overflow: RawNewsItem[] = [];
  for (const it of firstPassOverflow) {
    if (reserved.length < maxSlots) {
      reserved.push(it);
    } else {
      overflow.push(it);
    }
  }

  return { reserved, overflow };
}
/**
 * Same mechanism again, mirrored exactly for health-wellness-az —
 * investigation (2026-08-20) found zero health-wellness-section topics
 * survived across two consecutive runs while weather/sports dominated:
 * there was no dedicated health-wellness query lane at all (health content
 * only ever entered incidentally via local-native/lifestyle-az queries,
 * none of which are wellness-worded), so it had no protected path into the
 * pool the same way cannabis/lifestyle/sports now do. Filled by recency
 * WITHIN health-wellness-az only, backfilled from the general pool if
 * under-filled (see runStage0Discovery). STAGE1_CANDIDATE_CAP raised
 * 20→24 alongside this so the general pool and the other three reserves
 * stay exactly the same size. Raised again 4→6 on 2026-09-04 alongside
 * STAGE1_CANDIDATE_CAP's 24→36 raise (uniform 1.5x scale, ratio unchanged).
 */
const HEALTH_WELLNESS_RESERVED_SLOTS = 6;

const SHADOW_OUTPUT_DIR = join(
  process.env.TEMP || process.env.TMPDIR || '/tmp',
  'happytimesaz-topic-discovery'
);

// ---------------------------------------------------------------------------
// Stage 0 — Topic Discovery
// ---------------------------------------------------------------------------

export type QueryClass =
  | 'local-native'
  | 'national-with-potential-local-angle'
  | 'cannabis-az'
  | 'lifestyle-az'
  | 'sports-az'
  | 'health-wellness-az';

type Stage0Query = { query: string; queryClass: QueryClass };

/**
 * Data-driven query set, broader than the 5 existing slots' fixed lists.
 * `local-native`: generic Phoenix-metro discovery (mirrors/broadens old
 * slot-1/slot-3 territory, but content-agnostic — Stage 2 assigns section).
 * `national-with-potential-local-angle`: national/global story shapes that
 * can carry a real local hook (the gap the meteor-shower investigation
 * exposed — nothing in the 5 old slots' queries could ever surface these).
 * `cannabis-az`: Arizona dispensary/law/industry discovery — a real test of
 * whether Stage 0's broader-phrasing approach + Stage 1's model-judged,
 * logged verdict avoids the old slot-4-cannabis-az's opaque 270→0 collapse.
 * `lifestyle-az`: Arizona food/nightlife/events discovery — added after
 * confirming the same under-representation pattern cannabis-az originally
 * had (see LIFESTYLE_RESERVED_SLOTS). No dedicated "events" section
 * exists in SECTION_VALUES — event-shaped topics discovered here still
 * land under whichever real section fits (food/nightlife/news), same as
 * every other class; this only guarantees they get *discovered* into the
 * candidate pool, not a forced section. Expanded 2026-08-26 with 3 queries
 * targeting specific real, active Phoenix-area food sources that were
 * previously only caught opportunistically via the general restaurant/food
 * queries above: "Phoenix restaurant openings and closings" (worded close
 * to Phoenix Magazine's actual recurring column title — verified via
 * diagnostic: went from 4 to 6 direct hits on that column specifically) and
 * "Mouth By Southwest Phoenix restaurant" (name-mention query — verified:
 * 0 to 10 hits from mouthbysouthwest.com, all genuine restaurant-opening
 * content). A `site:mouthbysouthwest.com` variant was also tried but
 * dropped: it timed out on Bright Data both times it was tested (30s each,
 * reproducible, independent of the separate SerpAPI-quota issue seen the
 * same day) and never returned data, so it was pure dead weight given the
 * name-mention query already covers that source. "Scottsdale restaurant
 * dining new" was added for scottsdale.com/blog specifically — verified:
 * that exact domain still didn't surface, but the query does reliably pull
 * genuine Scottsdale-specific restaurant coverage from other outlets
 * (Phoenix New Times, Patch, Modern Luxury), so it stayed. No new noise
 * pattern was introduced by any of the three (spot-checked the full raw
 * pool against the pre-expansion baseline); the existing "Valley"-query
 * noise (Silicon/Napa/Hudson Valley content leaking in via
 * "Valley nightlife..."/"Valley concert...") predates this change and is
 * unrelated to it.
 * Expanded again 2026-09-05, after an investigation into a missed "Black
 * Rodeo at WestWorld" candidate found VisitPhoenix.com — long believed to be
 * an active source — was never actually wired into Stage 0 at all (no
 * query anywhere referenced it). Root cause of the *missed event itself*
 * turned out to be different from the "add VisitPhoenix" framing that
 * investigation started with: a direct `"VisitPhoenix" event OR festival`
 * query was tested and kept returning low-volume, irrelevant, or stale
 * results (2 hits total, dated 2017/2025; broader phrasings like
 * `"Visit Phoenix" Arizona event` pulled almost entirely unrelated Trump/
 * TPUSA rally coverage) — visitphoenix.com itself never surfaced under any
 * phrasing tried, consistent with it being a static tourism-board site
 * Google News doesn't meaningfully index, not a publisher. That query was
 * dropped rather than added, per the same "don't keep a dead query just
 * because the source was cleared" precedent as the mouthbysouthwest.com
 * `site:` attempt above. The query that actually would have caught this
 * event is the venue-name query below: `"WestWorld of Scottsdale" event`
 * verified via diagnostic to reliably pull real venue-specific event
 * coverage (Arizona Bike Week, Maricopa County Home & Garden Show, a
 * WestWorld management/revenue story) from local outlets that do cover the
 * venue, even though the venue's own site doesn't surface. Two more
 * name-mention queries were verified alongside it: `"Experience Scottsdale"
 * event OR festival` (10/10 relevant hits — Renaissance Festival, a
 * cowboy-for-a-day feature, Scottsdale arts/culture coverage, no noise) and
 * `"Visit Mesa" event OR "Visit Tempe" event` (10/10 relevant hits — July
 * 4th/America 250 events, World Cup training-site coverage, a real "Visit
 * Mesa" campaign story). All three ran cleanly on Bright Data (2-7s each,
 * nowhere near the 30s timeout that killed the mouthbysouthwest.com `site:`
 * attempt) with no new noise pattern introduced. No change to
 * LIFESTYLE_RESERVED_SLOTS or STAGE1_CANDIDATE_CAP: the reserve is filled
 * by pure recency across the whole class pool (not per-query), and raw
 * lifestyle-az supply was already well above the reserve size before this
 * addition, so more source diversity competing into the same recency-based
 * pick just raises the quality/variety of what fills those 6 slots.
 * `sports-az`: Arizona team sports discovery (Cardinals, Suns, Diamondbacks,
 * ASU Sun Devils, Mercury) — added alongside SPORTS_RESERVED_SLOTS after
 * confirming there was no dedicated sports query lane at all, so real
 * game/team coverage had to compete on bare recency against whatever
 * incidentally surfaced from local-native queries, including low-value
 * schedule-stub pages (see LOW_VALUE_STUB_DOMAINS). Query wording favors
 * "recap"/"news" phrasing to bias toward real articles over raw schedule
 * listings, though the actual stub exclusion is the domain filter below,
 * not the query wording. Expanded 2026-08-26 with 4 queries covering AZ
 * programs that had zero coverage before: Arizona Wildcats (University of
 * Arizona — the single biggest gap, a major D-I program with no query at
 * all previously), Grand Canyon University (GCU), NAU Lumberjacks, and
 * Arizona Rattlers/Phoenix Rising FC (bundled into one query — both are
 * real, currently-active pro teams). Arizona Coyotes deliberately excluded:
 * the NHL franchise relocated to Salt Lake City in 2024 and no longer plays
 * in Arizona, so a "Coyotes" query today would risk pulling in Utah Hockey
 * Club/Utah Mammoth national coverage under an AZ-labeled class. Verified
 * via diagnostic: all four target gaps confirmed covered (~10 items each
 * for Wildcats/GCU/NAU, ~5-6 for Rattlers/Rising via a recurring "Arizona
 * Digest" wire-column format that bundles both teams), zero Coyotes/Utah
 * leakage, no new noise pattern beyond the pre-existing opponent-team names
 * that "recap"-style queries always surface (Cowboys/Thunder/Cubs/Mystics
 * etc. showing up as the other side of an AZ team's game — unrelated to and
 * unaffected by this expansion).
 * `health-wellness-az`: added alongside HEALTH_WELLNESS_RESERVED_SLOTS after
 * confirming zero health-wellness-section topics survived across two
 * consecutive runs; there was no dedicated wellness query lane at all
 * (unlike lifestyle-az, which is 100% food/nightlife/events-worded). Retargeted
 * 2026-08-26 (diagnostic showed ~1/3 of raw results were national travel/spa
 * listicles — Condé Nast Traveler / Islands.com / Sunset Magazine "best
 * wellness retreats" content that happens to contain the word "wellness" but
 * is never publishable) into two deliberate sub-types, each half the query
 * set: local AZ health/wellness/fitness (mental health, hospitals, food
 * recalls, gym/studio openings, local runs/charity events) and evergreen
 * national health/nutrition/medical content that needs no AZ angle
 * (nutrition/supplement/exercise/sleep research). Deliberately avoids
 * "spa"/"retreat"/"travel"/"resort"/"luxury"/"hotel" wording, which is the
 * specific pattern that was pulling in listicle bait. Feeds the same
 * pool/dedupe/cap pipeline as the other classes, no special-casing (see
 * runStage0Discovery, unchanged).
 */
const STAGE0_QUERIES: Stage0Query[] = [
  { query: 'Phoenix news today', queryClass: 'local-native' },
  { query: 'Arizona news today', queryClass: 'local-native' },
  { query: 'Scottsdale Tempe Mesa news today', queryClass: 'local-native' },
  { query: 'Phoenix metro community events this week', queryClass: 'local-native' },
  { query: 'Arizona local business opening today', queryClass: 'local-native' },
  { query: 'metro Phoenix restaurants bars new', queryClass: 'local-native' },
  { query: 'Arizona weather alert today', queryClass: 'national-with-potential-local-angle' },
  { query: 'Arizona outdoor recreation new trail opening', queryClass: 'national-with-potential-local-angle' },
  { query: 'new business opening Arizona this month', queryClass: 'national-with-potential-local-angle' },
  { query: 'Arizona news this weekend', queryClass: 'national-with-potential-local-angle' },
  { query: 'Arizona new attraction opening', queryClass: 'national-with-potential-local-angle' },
  { query: 'national trend story Phoenix Arizona angle', queryClass: 'national-with-potential-local-angle' },
  { query: 'Arizona dispensary deals and discounts', queryClass: 'cannabis-az' },
  { query: 'Phoenix Valley cannabis business news', queryClass: 'cannabis-az' },
  { query: 'Arizona marijuana law regulation update', queryClass: 'cannabis-az' },
  { query: 'Scottsdale Tempe Mesa dispensary', queryClass: 'cannabis-az' },
  { query: 'Arizona cannabis industry growth', queryClass: 'cannabis-az' },
  { query: 'Arizona recreational marijuana news', queryClass: 'cannabis-az' },
  { query: 'Phoenix new restaurant opening', queryClass: 'lifestyle-az' },
  { query: 'Metro Phoenix nightlife bars clubs new', queryClass: 'lifestyle-az' },
  { query: 'Phoenix Scottsdale events this weekend', queryClass: 'lifestyle-az' },
  { query: 'Arizona food festival event', queryClass: 'lifestyle-az' },
  { query: 'Metro Phoenix nightlife news this week', queryClass: 'lifestyle-az' },
  { query: 'Phoenix Valley concert festival announcement', queryClass: 'lifestyle-az' },
  { query: 'Phoenix restaurant openings and closings', queryClass: 'lifestyle-az' },
  { query: 'Phoenix new bar opening this month', queryClass: 'lifestyle-az' },
  { query: 'Scottsdale restaurant dining new', queryClass: 'lifestyle-az' },
  { query: 'Scottsdale events this month', queryClass: 'lifestyle-az' },
  { query: 'Arizona pop-up event new', queryClass: 'lifestyle-az' },
  { query: 'Mesa Tempe events this weekend', queryClass: 'lifestyle-az' },
  { query: 'Arizona Cardinals game recap', queryClass: 'sports-az' },
  { query: 'Phoenix Suns game recap', queryClass: 'sports-az' },
  { query: 'Arizona Diamondbacks news', queryClass: 'sports-az' },
  { query: 'ASU Sun Devils sports news', queryClass: 'sports-az' },
  { query: 'Phoenix Mercury news', queryClass: 'sports-az' },
  { query: 'Arizona sports news today', queryClass: 'sports-az' },
  { query: 'Arizona Wildcats sports news', queryClass: 'sports-az' },
  { query: 'Grand Canyon University GCU sports news', queryClass: 'sports-az' },
  { query: 'NAU Lumberjacks sports news', queryClass: 'sports-az' },
  { query: 'Arizona Rattlers Phoenix Rising sports news', queryClass: 'sports-az' },
  { query: 'Arizona mental health news', queryClass: 'health-wellness-az' },
  { query: 'Phoenix hospital medical news', queryClass: 'health-wellness-az' },
  { query: 'Arizona food safety recall alert', queryClass: 'health-wellness-az' },
  { query: 'Phoenix gym fitness studio opening', queryClass: 'health-wellness-az' },
  { query: 'Arizona 5k run charity walk event', queryClass: 'health-wellness-az' },
  { query: 'new nutrition research study', queryClass: 'health-wellness-az' },
  { query: 'supplement study health benefits research', queryClass: 'health-wellness-az' },
  { query: 'exercise study weight loss research', queryClass: 'health-wellness-az' },
  { query: 'high fiber foods list health benefits', queryClass: 'health-wellness-az' },
  { query: 'sleep health study research findings', queryClass: 'health-wellness-az' },
];

/** Exported so callers (e.g. orchestratorV2.ts's discoverAndPersistTopics, for its durable syncRun record) can report query volume without duplicating the list. */
export const STAGE0_QUERY_COUNT = STAGE0_QUERIES.length;

export type RawNewsItem = {
  title: string;
  link: string;
  snippet?: string;
  sourceOutlet?: string;
  publishedDate?: Date;
  queryClass: QueryClass;
  matchedQuery: string;
  /**
   * OBSERVE-ONLY near-dedupe signal (see nearDedupeStage0Pool's second pass):
   * true when this item shares a distinguishing title phrase + publish-time
   * proximity with another surviving item, but the pair fell under
   * NEAR_DUP_JACCARD_THRESHOLD so neither was actually merged. Never affects
   * what reaches Stage 1 or gets persisted as a topicCandidate — purely
   * visibility into the debug log data for manually reviewing whether this
   * signal should later be promoted to a real auto-merge path.
   */
  possibleNearDupe?: boolean;
  /** Set alongside possibleNearDupe — the matched phrase and which other item it matched. */
  possibleNearDupeReason?: string;
};

/** Per-provider Stage 0 call accounting — calls attempted, unrecoverable errors, and queries this provider's result was actually used for. */
export type Stage0ProviderUsage = { calls: number; errors: number; served: number };

/** Counts Stage 0 provider HTTP calls made during this run, and fetch failures distinctly from a normal query with no results. */
export type Stage0Usage = {
  /** Total provider call attempts across both providers (Bright Data + SerpAPI fallback attempts combined). */
  apiCalls: number;
  /** Queries where BOTH Bright Data and the SerpAPI fallback failed — a query with no usable result at all. */
  errors: number;
  /** A few example error messages from unrecoverable (both-providers-failed) queries this run, capped — not every failure. */
  errorSample: string[];
  brightData: Stage0ProviderUsage;
  serpApi: Stage0ProviderUsage;
  /** Bright Data responses that were Google CAPTCHA rejections (each attempt, including retries). Unbilled by Bright Data; log-only, not persisted to syncRun. */
  brightDataCaptchas: number;
  /** Queries whose CAPTCHA was cleared by the single delayed Bright Data retry (so no SerpAPI fallback was needed). */
  brightDataCaptchaRetrySuccesses: number;
};

const STAGE0_ERROR_SAMPLE_MAX = 5;

function parseRelativeNewsDate(s: string): Date | undefined {
  const t = Date.now();
  const m = s.match(/(\d+)\s*(minute|hour|day|week|month)s?\s+ago/i);
  if (!m) return undefined;
  const n = parseInt(m[1]!, 10);
  const u = m[2]!.toLowerCase();
  const ms = u.startsWith('minute')
    ? n * 60_000
    : u.startsWith('hour')
      ? n * 3_600_000
      : u.startsWith('day')
        ? n * 86_400_000
        : u.startsWith('week')
          ? n * 7 * 86_400_000
          : n * 30 * 86_400_000;
  return new Date(t - ms);
}

/**
 * Parses a date string that may be RELATIVE ("3 weeks ago") or ABSOLUTE
 * ("Feb 28, 2026", ISO-8601, etc) — relative is tried first via
 * parseRelativeNewsDate (unambiguous once matched), absolute via native
 * `Date` parsing as the fallback, validated against Invalid Date so a
 * genuinely unparseable string still resolves to `undefined` rather than a
 * garbage date. Shared by parsePublishedDate (SerpAPI) and
 * flattenBrightDataNewsResults (Bright Data) — investigation 2026-09-05
 * found Bright Data returns absolute dates often enough (smaller/regional
 * outlets, not just the "X hours ago" shape originally observed) that
 * skipping this fallback there was leaving the majority of lifestyle-az
 * candidates (76/103 in one real run) with publishedDate=undefined, which
 * capStage0PoolByRecency sorts last — silently starving genuinely fresh
 * candidates out of every reserved-slot/cap recency race regardless of
 * actual freshness.
 */
function parseDateStringWithFallback(s: string): Date | undefined {
  const rel = parseRelativeNewsDate(s);
  if (rel) return rel;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function parsePublishedDate(src: Record<string, unknown>): Date | undefined {
  const iso = src.iso_date;
  if (typeof iso === 'string') {
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime())) return d;
  }
  const dStr = src.date;
  if (typeof dStr === 'string') {
    const parsed = parseDateStringWithFallback(dStr);
    if (parsed) return parsed;
  }
  return undefined;
}

/** SerpAPI `source` can be a plain string or `{name, icon}` depending on result shape. */
function extractSourceOutlet(e: Record<string, unknown>): string | undefined {
  const src = e.source;
  if (typeof src === 'string' && src.trim()) return src.trim();
  if (src && typeof src === 'object') {
    const name = (src as Record<string, unknown>).name;
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return undefined;
}

function flattenStage0Results(
  raw: unknown[] | undefined,
  queryClass: QueryClass,
  query: string
): RawNewsItem[] {
  const out: RawNewsItem[] = [];

  const push = (
    title: unknown,
    link: unknown,
    snippet: unknown,
    sourceOutlet: string | undefined,
    dateSrc?: Record<string, unknown>
  ) => {
    if (typeof title !== 'string' || typeof link !== 'string' || !link.startsWith('http')) return;
    out.push({
      title,
      link,
      snippet: typeof snippet === 'string' ? snippet : undefined,
      sourceOutlet,
      publishedDate: dateSrc ? parsePublishedDate(dateSrc) : undefined,
      queryClass,
      matchedQuery: query,
    });
  };

  for (const entry of raw || []) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;

    if (e.highlight && typeof e.highlight === 'object') {
      const h = e.highlight as Record<string, unknown>;
      push(h.title, h.link, h.snippet, extractSourceOutlet(h), h);
    }

    if (Array.isArray(e.stories)) {
      for (const st of e.stories) {
        if (st && typeof st === 'object') {
          const s = st as Record<string, unknown>;
          const merged: Record<string, unknown> = { ...s };
          if (merged.iso_date == null && typeof e.iso_date === 'string') merged.iso_date = e.iso_date;
          if (merged.date == null && typeof e.date === 'string') merged.date = e.date;
          push(s.title, s.link, s.snippet, extractSourceOutlet(s), merged);
        }
      }
    }

    if (!Array.isArray(e.stories) && e.title && e.link) {
      push(e.title, e.link, e.snippet, extractSourceOutlet(e), e);
    }
  }

  return out;
}

async function fetchSerpNewsForQuery(
  q: Stage0Query,
  usage: Stage0Usage
): Promise<RawNewsItem[]> {
  usage.apiCalls += 1;
  usage.serpApi.calls += 1;
  console.log(`[topic-discovery] Stage 0: calling SerpAPI for "${q.query}" (class=${q.queryClass})`);

  const { data, status } = await axios.get<{
    error?: string;
    news_results?: unknown[];
  }>(SERPAPI_SEARCH, {
    params: {
      engine: 'google_news',
      api_key: config.serpApi.apiKey,
      q: q.query,
      gl: 'us',
      hl: 'en',
      num: 20,
    },
    validateStatus: () => true,
  });

  // Detection parity with agents/serpApiEventsSync.ts's fetchEventsForCity
  // (and agents/newsApiSync.ts's fetchSerpGoogleNews, fixed alongside this):
  // a non-200 or an `error` field is a thrown exception, caught per-query in
  // runStage0Discovery below, which counts it distinctly from a query that
  // genuinely just returned zero results.
  if (status !== 200) {
    throw new Error(`SerpApi HTTP ${status}: ${data.error || 'request failed'}`);
  }
  if (data.error) {
    throw new Error(data.error);
  }

  const items = flattenStage0Results(data.news_results, q.queryClass, q.query);
  console.log(`[topic-discovery] Stage 0: "${q.query}" → ${items.length} result(s)`);
  return items;
}

// ---- Bright Data SERP API — Stage 0 primary provider -----------------------
//
// Bright Data is tried first; fetchStage0NewsForQuery below falls back to the
// SerpAPI implementation above on error, timeout, non-200, or a genuinely
// empty result set. Confirmed via a live test call (2026-08-19, query
// "Phoenix news today" from STAGE0_QUERIES, url param tbm=nws&gl=us&hl=en):
// Bright Data's `general.search_type` came back "news" with a flat `news[]`
// array — a materially different, flatter shape than SerpAPI's
// highlight/stories-wrapped news_results, not just renamed fields.

function buildGoogleNewsSearchUrl(query: string): string {
  return `https://www.google.com/search?q=${encodeURIComponent(query)}&tbm=nws&gl=us&hl=en`;
}

/**
 * Google's news SERP (as unblocked by Bright Data) started returning every
 * item's `link` as an opaque click-tracking redirect path — e.g.
 * `/goto?url=CAESewH...` — instead of the flat absolute URL the live test
 * on 2026-08-19 observed. Investigated 2026-08-26: (1) no other field in the
 * news item carries the real destination (only title/source/date/image/rank);
 * (2) the `url=` token is NOT the real URL base64-encoded — decoding it
 * yields raw protobuf-tag bytes, an opaque Google-internal payload, not a
 * recoverable string; (3) issuing a plain, unauthenticated GET to
 * `https://www.google.com` + that relative path DOES work — Google responds
 * with a stateless 302 whose `Location` header is the real article URL, no
 * session/cookies required (confirmed on live samples, ~50ms each). This
 * resolves relative links via that redirect; already-absolute links (the
 * pre-2026-08-26 shape, or any other provider) pass through untouched.
 */
const GOOGLE_REDIRECT_RESOLVE_TIMEOUT_MS = 8_000;

async function resolveGoogleRedirectLink(link: string): Promise<string | undefined> {
  if (link.startsWith('http')) return link;
  if (!link.startsWith('/')) return undefined;

  try {
    const res = await axios.get(`https://www.google.com${link}`, {
      maxRedirects: 0,
      validateStatus: () => true,
      timeout: GOOGLE_REDIRECT_RESOLVE_TIMEOUT_MS,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    const location = res.headers.location;
    return res.status >= 300 && res.status < 400 && typeof location === 'string' && location.startsWith('http')
      ? location
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Adapter: Bright Data's flat news[] item shape → RawNewsItem, the same
 * internal shape flattenStage0Results produces from SerpAPI, so nothing
 * downstream of Stage 0 needs to change. Per the live test: `source` is
 * always a plain string (no {name,icon} object form SerpAPI sometimes uses,
 * so no extractSourceOutlet-style branching is needed); `description` (→
 * snippet) was present on only ~35% of items in the sample — left undefined
 * otherwise, which flattenStage0Results's own RawNewsItem shape already
 * tolerates (snippet is optional); `date` was a relative string ("7 hours
 * ago") on every item in the original sample, but a follow-up investigation
 * (2026-09-05) found Bright Data also returns absolute dates ("Feb 28,
 * 2026") often enough for smaller/regional outlets that this now goes
 * through parseDateStringWithFallback() (relative first, absolute `Date`
 * parse as fallback) instead of parseRelativeNewsDate() alone — there's
 * still no iso_date-equivalent field, so parsePublishedDate()'s iso_date
 * branch doesn't apply here.
 * image/image_base64/source_logo/rank/global_rank are dropped — unused by
 * anything downstream of Stage 0.
 *
 * Async (unlike its SerpAPI counterpart) because `link` resolution may need
 * a redirect round-trip per item — see resolveGoogleRedirectLink. Resolved
 * in parallel across the batch; items whose link can't be resolved to an
 * absolute URL are dropped and counted, not silently passed through with a
 * relative/unusable link.
 */
async function flattenBrightDataNewsResults(
  raw: unknown[] | undefined,
  queryClass: QueryClass,
  query: string
): Promise<{ items: RawNewsItem[]; unresolvedLinkCount: number }> {
  const candidates: { title: string; e: Record<string, unknown> }[] = [];
  for (const entry of raw || []) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const title = e.title;
    const link = e.link;
    if (typeof title !== 'string' || typeof link !== 'string') continue;
    candidates.push({ title, e });
  }

  const resolvedLinks = await Promise.all(
    candidates.map((c) => resolveGoogleRedirectLink(c.e.link as string))
  );

  const out: RawNewsItem[] = [];
  let unresolvedLinkCount = 0;
  candidates.forEach((c, i) => {
    const link = resolvedLinks[i];
    if (!link) {
      unresolvedLinkCount += 1;
      return;
    }
    out.push({
      title: c.title,
      link,
      snippet: typeof c.e.description === 'string' ? c.e.description : undefined,
      sourceOutlet: typeof c.e.source === 'string' && c.e.source.trim() ? c.e.source.trim() : undefined,
      publishedDate: typeof c.e.date === 'string' ? parseDateStringWithFallback(c.e.date) : undefined,
      queryClass,
      matchedQuery: query,
    });
  });
  return { items: out, unresolvedLinkCount };
}

/**
 * Google intermittently serves Bright Data's shared SERP pool a CAPTCHA
 * ("/sorry" redirect), which Bright Data rejects. It arrives as an outer
 * HTTP 200 whose envelope carries `status_code: 502`, an empty `body`, and
 * `headers['x-brd-error-code'] === 'captcha'` (confirmed via a raw-response
 * probe, 2026-10-06 — 8/24 calls). Before this was detected it surfaced as a
 * misleading `JSON.parse` "Unexpected end of JSON input" on the empty body.
 * Bright Data documents these as unbilled and recommends waiting at least
 * 15s before retrying; in the probe every retried query succeeded.
 */
class BrightDataCaptchaError extends Error {
  constructor(query: string) {
    super(`Bright Data CAPTCHA for "${query}" (x-brd-error-code=captcha)`);
    this.name = 'BrightDataCaptchaError';
  }
}

/**
 * CAPTCHA retry schedule. Bright Data recommends waiting at least 15s; a single
 * retry only cleared ~40% of CAPTCHAs in practice (2026-11-30: 8 of 20), so
 * retry up to 3 times with growing waits plus a little jitter so retries don't
 * land in lockstep. CAPTCHA responses are unbilled, so extra attempts cost
 * time, not money.
 */
const BRIGHTDATA_CAPTCHA_RETRY_DELAYS_MS = [15_000, 25_000, 40_000];
const BRIGHTDATA_CAPTCHA_RETRY_JITTER_MS = 5_000;

async function fetchBrightDataNewsForQuery(
  q: Stage0Query,
  usage: Stage0Usage
): Promise<RawNewsItem[]> {
  if (!config.brightData.apiKey) {
    throw new Error('BRIGHTDATA_API_KEY is not set');
  }

  usage.apiCalls += 1;
  usage.brightData.calls += 1;
  console.log(`[topic-discovery] Stage 0: calling Bright Data for "${q.query}" (class=${q.queryClass})`);

  const { data, status } = await axios.post<{
    body?: unknown;
    status_code?: number;
    headers?: Record<string, string>;
  }>(
    BRIGHTDATA_REQUEST_URL,
    {
      zone: config.brightData.zone,
      url: buildGoogleNewsSearchUrl(q.query),
      format: 'json',
    },
    {
      headers: {
        Authorization: `Bearer ${config.brightData.apiKey}`,
        'Content-Type': 'application/json',
      },
      timeout: 30_000,
      validateStatus: () => true,
    }
  );

  if (status !== 200) {
    throw new Error(`Bright Data HTTP ${status}`);
  }

  // The outer 200 only means Bright Data answered — the target's own result is
  // in the envelope's status_code / headers, so check those before parsing.
  if (data.headers?.['x-brd-error-code'] === 'captcha') {
    throw new BrightDataCaptchaError(q.query);
  }
  if (typeof data.status_code === 'number' && data.status_code !== 200) {
    const brdError = data.headers?.['x-brd-error'];
    // A second CAPTCHA shape (2026-11-30): inner 502 with
    // x-brd-error "captcha or protection page found" and NO
    // x-brd-error-code=captcha header. It used to fall through as a generic
    // error, skipping the CAPTCHA retry entirely and going straight to the
    // fallback provider (5 queries lost this way in one run, incl. the only
    // Cardinals query). Same cause, same unbilled/retryable treatment.
    if (typeof brdError === 'string' && /captcha|protection page/i.test(brdError)) {
      throw new BrightDataCaptchaError(q.query);
    }
    throw new Error(`Bright Data inner status ${data.status_code}${brdError ? `: ${brdError}` : ''}`);
  }

  // Bright Data double-wraps the response: the outer envelope's `body` field
  // is itself a JSON STRING (Google's parsed SERP JSON), not a nested object
  // — it must be JSON.parse'd a second time. Confirmed via the live test call.
  if (typeof data.body !== 'string') {
    throw new Error('Bright Data response missing string `body` field');
  }

  let parsedBody: { news?: unknown[] };
  try {
    parsedBody = JSON.parse(data.body) as { news?: unknown[] };
  } catch (e) {
    throw new Error(`Bright Data body JSON.parse failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  const { items, unresolvedLinkCount } = await flattenBrightDataNewsResults(parsedBody.news, q.queryClass, q.query);
  if (unresolvedLinkCount > 0) {
    console.log(
      `[topic-discovery] Stage 0: Bright Data "${q.query}" — ${unresolvedLinkCount} item(s) dropped (redirect link didn't resolve to an absolute URL)`
    );
  }
  console.log(`[topic-discovery] Stage 0: Bright Data "${q.query}" → ${items.length} result(s)`);
  return items;
}

/**
 * Stage 0 provider layer: Bright Data tried first, SerpAPI as fallback on
 * error, timeout, non-200, OR a genuinely empty result set (not just a
 * thrown exception) — per query, not per run, so one query's Bright Data
 * hiccup doesn't force every other query onto SerpAPI. Logs which provider
 * actually served each query for later cost/quota tracking (usage.brightData
 * / usage.serpApi).
 */
async function fetchStage0NewsForQuery(
  q: Stage0Query,
  usage: Stage0Usage
): Promise<RawNewsItem[]> {
  const t0 = Date.now();
  try {
    let items: RawNewsItem[];
    try {
      items = await fetchBrightDataNewsForQuery(q, usage);
    } catch (e) {
      if (!(e instanceof BrightDataCaptchaError)) throw e;
      usage.brightDataCaptchas += 1;
      let cleared: RawNewsItem[] | undefined;
      let lastErr: unknown = e;
      for (let attempt = 0; attempt < BRIGHTDATA_CAPTCHA_RETRY_DELAYS_MS.length; attempt++) {
        const delayMs =
          BRIGHTDATA_CAPTCHA_RETRY_DELAYS_MS[attempt] + Math.floor(Math.random() * BRIGHTDATA_CAPTCHA_RETRY_JITTER_MS);
        console.warn(
          `[topic-discovery] Bright Data CAPTCHA for "${q.query}" — retry ${attempt + 1}/${BRIGHTDATA_CAPTCHA_RETRY_DELAYS_MS.length} in ${Math.round(delayMs / 1000)}s`
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        try {
          cleared = await fetchBrightDataNewsForQuery(q, usage);
          break;
        } catch (retryErr) {
          lastErr = retryErr;
          if (retryErr instanceof BrightDataCaptchaError) {
            usage.brightDataCaptchas += 1;
            continue; // still CAPTCHA'd — try again if attempts remain
          }
          // A different (non-CAPTCHA) failure: retrying won't help, stop here.
          break;
        }
      }
      if (!cleared) {
        console.warn(
          `[topic-discovery] Bright Data CAPTCHA retries exhausted for "${q.query}": ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
        );
        throw lastErr;
      }
      items = cleared;
      usage.brightDataCaptchaRetrySuccesses += 1;
      console.log(`[topic-discovery] Bright Data CAPTCHA retry succeeded for "${q.query}" (${items.length} result(s))`);
    }
    const elapsed = Date.now() - t0;
    if (items.length > 0) {
      usage.brightData.served += 1;
      console.log(`[topic-discovery] Stage 0: "${q.query}" served by Bright Data (${items.length} result(s)) in ${elapsed}ms`);
      return items;
    }
    console.warn(
      `[topic-discovery] Stage 0: Bright Data returned 0 results for "${q.query}" in ${elapsed}ms — falling back to SerpAPI`
    );
  } catch (e) {
    const elapsed = Date.now() - t0;
    usage.brightData.errors += 1;
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(
      `[topic-discovery] Stage 0: Bright Data errored for "${q.query}" after ${elapsed}ms: ${msg} — falling back to SerpAPI`
    );
  }

  const items = await fetchSerpNewsForQuery(q, usage);
  usage.serpApi.served += 1;
  console.log(`[topic-discovery] Stage 0: "${q.query}" served by SerpAPI (fallback, ${items.length} result(s))`);
  return items;
}

// ---- Low-value auto-generated stub source exclusion -----------------------
//
// Investigation (2026-08-17): sportsdata.usatoday.com surfaces as
// "Team at Team - NBA News - <date>" pages via SerpAPI's Google News index
// with a fresh crawl date regardless of how far in the future the game is —
// every instance observed had an empty snippet and zero article content, it's
// a raw schedule/stat widget, not journalism. Because near-dedupe correctly
// treats each game as a distinct event (different opponent/date = genuinely
// different story), these pages don't get merged away — they can legitimately
// consume 5 of 20 capped slots on pure recency, crowding out real coverage
// (confirmed: zero MLB/Cardinals topics reached the capped pool that run).
// Excluded by exact hostname, not a broader usatoday.com block, so real USA
// Today sports journalism (e.g. www.usatoday.com/story/sports/...) is
// unaffected — sportsdata.usatoday.com is a distinct subdomain that only
// ever serves this schedule-widget content, never bylined articles.
const LOW_VALUE_STUB_DOMAINS = new Set(['sportsdata.usatoday.com']);

function isLowValueScheduleStub(item: RawNewsItem): boolean {
  try {
    return LOW_VALUE_STUB_DOMAINS.has(new URL(item.link).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Gannett (azcentral.com) and TEGNA (12news.com) both run their local-TV/
 * newspaper "things to do" events listings through the same third-party
 * events-widget platform (confirmed by both sharing the distinctive
 * `_evDiscoveryPath=/event/...` query param) — a client-side-rendered
 * widget with essentially no server-rendered content. Confirmed via live
 * investigation (2026-09-02/03): two real health-wellness-az candidates
 * that resolved to these exact paths both failed Stage 3 extraction even
 * after a full 45s Playwright wait — azcentral yielded 772 chars, 12news
 * only 324, both well under the 800-char Stage 3 sufficiency floor — and
 * both had already appeared repeatedly in prior lifestyle-az/health-
 * wellness-az diagnostic pulls, so this is a structural, recurring
 * pattern, not a one-off page. Scoped to this specific path prefix, NOT
 * the whole domain — azcentral.com/12news.com regular articles
 * (/story/..., /article/..., /picture-gallery/...) are real, frequently-
 * published sources for News/Sports/Food and are completely unaffected.
 * Checked here (path, not just hostname) rather than folded into
 * LOW_VALUE_STUB_DOMAINS above, which only ever does a hostname match.
 */
const LOW_VALUE_EVENT_WIDGET_PATH_PREFIXES: Record<string, string[]> = {
  'www.azcentral.com': ['/things-to-do/events'],
  'azcentral.com': ['/things-to-do/events'],
  'www.12news.com': ['/events-calendar'],
  '12news.com': ['/events-calendar'],
};

function isLowValueEventWidgetPage(item: RawNewsItem): boolean {
  try {
    const url = new URL(item.link);
    const prefixes = LOW_VALUE_EVENT_WIDGET_PATH_PREFIXES[url.hostname.toLowerCase()];
    if (!prefixes) return false;
    return prefixes.some((p) => url.pathname.toLowerCase().startsWith(p));
  } catch {
    return false;
  }
}

/** Unique by link (exact), then by normalized title (case/whitespace-insensitive) to catch wire-copy dupes under different URLs. */
function dedupeStage0Pool(items: RawNewsItem[]): RawNewsItem[] {
  const seenLinks = new Set<string>();
  const seenTitles = new Set<string>();
  const out: RawNewsItem[] = [];
  for (const it of items) {
    if (seenLinks.has(it.link)) continue;
    const normTitle = it.title.trim().toLowerCase().replace(/\s+/g, ' ');
    if (seenTitles.has(normTitle)) continue;
    seenLinks.add(it.link);
    seenTitles.add(normTitle);
    out.push(it);
  }
  return out;
}

// ---- Near-duplicate detection --------------------------------------------
//
// Exact link/title dedupe (above) misses multiple outlets covering the same
// event under different URLs and slightly different headline wording (e.g.
// a regional storm story). Full semantic clustering is a bigger investment
// than this stage needs; instead this uses Jaccard token-overlap similarity
// on normalized titles — a standard, well-tested measure for near-duplicate
// text detection (not a bespoke string-distance algorithm). It's implemented
// locally rather than via a new npm dependency since this build is scoped to
// modifying only this file. Runs after exact dedupe, before the
// STAGE1_CANDIDATE_CAP recency cap, so near-dupes don't consume cap slots.

/** Token-overlap ratio (intersection / union) required to treat two titles as the same event. Tunable. */
const NEAR_DUP_JACCARD_THRESHOLD = 0.6;

/** Small generic + news-filler stopword list — enough to stop word reordering and filler ("today", "update") from diluting the overlap signal. Not exhaustive. */
const TITLE_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'from', 'by',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'as', 'it', 'its', 'this', 'that', 'these', 'those',
  'today', 'tonight', 'tomorrow', 'yesterday', 'week', 'news', 'update', 'updates', 'report', 'reports',
  'says', 'say', 'said', 'after', 'before', 'over', 'into', 'about', 'amid', 'due',
]);

/**
 * Numeric tokens (article counts, years, day-of-month fragments, etc.) are
 * exempted from the length>2 stopword strip below — a bare "8" or "17" is a
 * strong distinguishing signal between two otherwise near-identical headlines
 * ("These 8 ... are now closed" vs "These 17 ... are now closed") and must
 * not be silently dropped just because it's short.
 */
/** Ordered (not deduped) version of normalizeTitleTokens — needed for phrase/n-gram extraction, where word order matters and normalizeTitleTokens' Set discards it. */
function normalizeTitleTokenList(title: string): string[] {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => {
      if (!w) return false;
      if (/^\d+$/.test(w)) return true;
      return w.length > 2 && !TITLE_STOPWORDS.has(w);
    });
}

function normalizeTitleTokens(title: string): Set<string> {
  return new Set(normalizeTitleTokenList(title));
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const t of a) {
    if (b.has(t)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Matches M/D, M/D/YY, or M/D/YYYY date-like fragments (slash or dash
 * separator) directly in the raw title — distinct from normalizeTitleTokens'
 * bag-of-words set, since date structure (the separators) is exactly what
 * that set discards.
 */
const DATE_TOKEN_RE = /\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g;

function extractDateTokens(title: string): string[] {
  return Array.from(title.match(DATE_TOKEN_RE) || []);
}

/**
 * True if both titles contain at least one date-like token and none of
 * title A's date tokens match any of title B's. A strong "these are
 * different events" signal that overrides an otherwise-high similarity
 * score — e.g. "Evening Weather Forecast - 5/11/26" vs "...5/12/26" share
 * every other word but are different days and must never merge.
 */
function hasConflictingDateTokens(titleA: string, titleB: string): boolean {
  const datesA = extractDateTokens(titleA);
  const datesB = extractDateTokens(titleB);
  if (datesA.length === 0 || datesB.length === 0) return false;
  const setB = new Set(datesB);
  return !datesA.some((d) => setB.has(d));
}

/**
 * Common function words that end in "s" but are not plural nouns — excluded
 * so the listicle-count detector below doesn't false-match on them.
 */
const NON_PLURAL_S_WORDS = new Set([
  'this', 'was', 'is', 'has', 'across', 'always', 'unless', 'plus', 'minus', 'less', 'his', 'its', 'as',
]);

/** How many words after a leading number to scan for a qualifying plural noun. */
const LISTICLE_LOOKAHEAD = 3;
/** How many leading words of the title count as "near the start". */
const LISTICLE_LEADING_WINDOW = 6;

/**
 * Detects a "leading listicle count" — a number near the start of the title
 * followed within a couple words by what looks like a plural noun, e.g.
 * "These 17 Phoenix restaurants...", "Top 10 places to...", "8 events this
 * weekend". Deliberately narrow and shape-based, not a vocabulary list: it
 * only requires a generic "ends in s, length >= 4" word within a small
 * lookahead window, so an incidental count describing an incident — "3
 * injured in a fire" — does NOT match, since "injured" isn't a plural noun
 * of a listed item and nothing in the lookahead window qualifies.
 */
function extractLeadingListicleCount(title: string): number | null {
  const words = title
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  for (let i = 0; i < Math.min(words.length, LISTICLE_LEADING_WINDOW); i++) {
    const w = words[i]!;
    if (!/^\d+$/.test(w)) continue;

    for (let j = i + 1; j <= Math.min(i + LISTICLE_LOOKAHEAD, words.length - 1); j++) {
      const candidate = words[j]!;
      if (candidate.length >= 4 && candidate.endsWith('s') && !NON_PLURAL_S_WORDS.has(candidate)) {
        return parseInt(w, 10);
      }
    }
  }
  return null;
}

/**
 * True (with both counts) if both titles have a leading listicle count and
 * the numbers differ — same short-circuit mechanism as
 * hasConflictingDateTokens, deliberately narrower: it only blocks when the
 * number is the thing being counted in a list, not an incidental count
 * elsewhere in a story (e.g. differing casualty counts in early vs. updated
 * coverage of the same breaking event should still merge).
 */
function hasConflictingListicleCounts(
  titleA: string,
  titleB: string
): { conflict: boolean; countA: number | null; countB: number | null } {
  const countA = extractLeadingListicleCount(titleA);
  const countB = extractLeadingListicleCount(titleB);
  if (countA == null || countB == null) return { conflict: false, countA, countB };
  return { conflict: countA !== countB, countA, countB };
}

/**
 * Arizona city/place names for the location-conflict dedupe short-circuit.
 * Mirrors (copied, not imported — it's private there) agents/serpApiEventsSync.ts's
 * TARGET_CITIES list, extended with Bisbee and Maricopa (needed to catch the
 * confirmed false merge: three distinct Trulieve dispensary openings in
 * Bisbee/Maricopa/Sierra Vista collapsing into one).
 */
const AZ_PLACE_NAMES = [
  'Phoenix', 'Scottsdale', 'Tempe', 'Mesa', 'Chandler', 'Gilbert', 'Glendale', 'Peoria', 'Surprise',
  'Flagstaff', 'Sedona', 'Prescott', 'Kingman', 'Tucson', 'Sierra Vista', 'Yuma', 'Lake Havasu City',
  'Show Low', 'Safford', 'Bisbee', 'Maricopa',
] as const;

const AZ_PLACE_NAME_RE = new RegExp(
  '\\b(' +
    [...AZ_PLACE_NAMES]
      .sort((a, b) => b.length - a.length)
      .map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|') +
    ')\\b',
  'gi'
);

function extractAzPlaceNames(title: string): string[] {
  const matches = title.match(AZ_PLACE_NAME_RE) || [];
  return Array.from(new Set(matches.map((m) => m.toLowerCase())));
}

/**
 * True (with both place lists) if both titles mention at least one AZ place
 * name and none match — same short-circuit mechanism as the date and
 * listicle-count checks. E.g. "...Dispensary in Bisbee, Arizona" vs
 * "...Dispensary in Maricopa, Arizona" share every other word but are
 * different store openings in different cities and must never merge.
 */
function hasConflictingPlaceNames(
  titleA: string,
  titleB: string
): { conflict: boolean; placesA: string[]; placesB: string[] } {
  const placesA = extractAzPlaceNames(titleA);
  const placesB = extractAzPlaceNames(titleB);
  if (placesA.length === 0 || placesB.length === 0) return { conflict: false, placesA, placesB };
  const setB = new Set(placesB);
  return { conflict: !placesA.some((p) => setB.has(p)), placesA, placesB };
}

export type NearDuplicateMerge = {
  droppedTitle: string;
  droppedLink: string;
  keptTitle: string;
  keptLink: string;
  similarity: number;
};

// ---- OBSERVE-ONLY possible-near-dupe signal ------------------------------
//
// 2026-09 investigation (full nearDedupedPool review) found several
// confirmed-same-event clusters that the Jaccard threshold above misses
// entirely — "Arizona gets low score in maternal mental health" vs "Arizona
// scores a 'C' on maternal mental health report card" (0.44), a 3-outlet
// "toddler found alive in hospital morgue" story (0.46-0.56), and a 5-outlet
// Arizona Boardwalk Ferris wheel opening (0.12-0.39) — all below
// NEAR_DUP_JACCARD_THRESHOLD (0.6), and low enough that lowering the global
// threshold to catch them would merge unrelated stories sharing a couple of
// generic nouns. Title-bag-of-words Jaccard structurally under-scores these:
// either the same fact is reworded with different verbs/nouns (only the
// entity words overlap), or a short teaser headline's tokens get diluted by
// a much longer detailed headline's extra tokens in the union denominator.
//
// Rather than changing what merges, this adds a SEPARATE signal — a shared
// bigram/trigram of non-stopword tokens (in original order) plus publish-time
// proximity — that only TAGS surviving (already not-merged) pool items with
// possibleNearDupe/possibleNearDupeReason for manual review in the debug log
// (see runTopicDiscoveryShadow's writeShadowLog and
// syncRunLogger.ts's recordTopicDiscoveryDebugLog). It never merges, never
// changes cluster membership, and never touches what reaches Stage 1 —
// purely additive metadata on RawNewsItem, read nowhere else. Once reviewed
// across a few real runs and confirmed not to flag genuinely distinct
// stories, this can be promoted to an actual merge path.

/** Corroborating publish-time window for the phrase-match signal — same order of magnitude as how long one local story runs across outlets. */
const NEAR_DUP_PHRASE_DATE_WINDOW_MS = 5 * 24 * 60 * 60 * 1000;

/** Bigrams and trigrams of consecutive non-stopword tokens, in original order — a much stronger "same specific thing" signal than raw bag-of-words overlap. */
function extractPhraseNGrams(tokens: string[]): Set<string> {
  const grams = new Set<string>();
  for (let n = 2; n <= 3; n++) {
    for (let i = 0; i + n <= tokens.length; i++) {
      grams.add(tokens.slice(i, i + n).join(' '));
    }
  }
  return grams;
}

/** Longest n-gram present in both sets, or undefined if none — prefers a trigram match over a bigram one (a longer joined string implies a longer phrase here). */
function longestSharedNGram(gramsA: Set<string>, gramsB: Set<string>): string | undefined {
  let best: string | undefined;
  for (const g of gramsA) {
    if (!gramsB.has(g)) continue;
    if (!best || g.length > best.length) best = g;
  }
  return best;
}

/** True if both publish times are within the corroboration window, OR either is unknown — a missing date can't corroborate, but shouldn't suppress the flag either, since this is observe-only and erring toward more visibility (not more merging) is the safe direction. */
function isWithinNearDupeDateWindow(a: Date | undefined, b: Date | undefined): boolean {
  if (!a || !b) return true;
  return Math.abs(a.getTime() - b.getTime()) <= NEAR_DUP_PHRASE_DATE_WINDOW_MS;
}

/**
 * Second pass over the already-deduped pool (real merges from
 * nearDedupeStage0Pool's Jaccard clustering are unaffected and excluded —
 * this only ever compares items that are NOT in the same cluster). Tags
 * items in place; does not reorder, merge, or drop anything. Reuses the same
 * three conflict short-circuits as the real merge path (differing dates,
 * differing listicle counts, differing AZ place names) so this observe-only
 * signal doesn't flag pairs already known to be genuinely different — e.g.
 * two distinct dispensary openings in different cities sharing "opens
 * dispensary" would otherwise be a false flag.
 */
function flagPossibleNearDupes(deduped: RawNewsItem[]): void {
  const n = deduped.length;
  const gramSets = deduped.map((it) => extractPhraseNGrams(normalizeTitleTokenList(it.title)));

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = deduped[i]!;
      const b = deduped[j]!;

      const sharedPhrase = longestSharedNGram(gramSets[i]!, gramSets[j]!);
      if (!sharedPhrase) continue;
      if (!isWithinNearDupeDateWindow(a.publishedDate, b.publishedDate)) continue;
      if (hasConflictingDateTokens(a.title, b.title)) continue;
      if (hasConflictingListicleCounts(a.title, b.title).conflict) continue;
      if (hasConflictingPlaceNames(a.title, b.title).conflict) continue;

      if (!a.possibleNearDupe) {
        a.possibleNearDupe = true;
        a.possibleNearDupeReason = `shared phrase "${sharedPhrase}" with: "${b.title.slice(0, 90)}"`;
        console.log(
          `[topic-discovery] POSSIBLE near-dupe (observe-only, not merged) — shared phrase "${sharedPhrase}": "${a.title.slice(0, 80)}" ~ "${b.title.slice(0, 80)}"`
        );
      }
      if (!b.possibleNearDupe) {
        b.possibleNearDupe = true;
        b.possibleNearDupeReason = `shared phrase "${sharedPhrase}" with: "${a.title.slice(0, 90)}"`;
      }
    }
  }
}

/** Preference order when picking the cluster representative: has a snippet > most recent publish time > stable original order. */
function isMoreCompleteRepresentative(candidate: RawNewsItem, current: RawNewsItem): boolean {
  const candHasSnippet = Boolean(candidate.snippet && candidate.snippet.trim());
  const currHasSnippet = Boolean(current.snippet && current.snippet.trim());
  if (candHasSnippet !== currHasSnippet) return candHasSnippet;

  const candTime = candidate.publishedDate?.getTime();
  const currTime = current.publishedDate?.getTime();
  if (candTime != null && currTime != null && candTime !== currTime) return candTime > currTime;
  if (candTime != null && currTime == null) return true;
  if (candTime == null && currTime != null) return false;

  return false;
}

/**
 * Pairwise Jaccard similarity over normalized titles + union-find clustering
 * (so transitively-linked near-dupes — A~B, B~C — merge into one cluster even
 * if A and C alone fall under the threshold). Keeps the most complete member
 * per cluster, logs the rest as "merged as duplicate of X".
 */
function nearDedupeStage0Pool(
  items: RawNewsItem[]
): { deduped: RawNewsItem[]; merges: NearDuplicateMerge[] } {
  const n = items.length;
  if (n <= 1) return { deduped: items, merges: [] };

  const tokenSets = items.map((it) => normalizeTitleTokens(it.title));

  const parent = Array.from({ length: n }, (_, i) => i);
  function find(x: number): number {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  }
  function union(a: number, b: number): void {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  }

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const sim = jaccardSimilarity(tokenSets[i]!, tokenSets[j]!);
      if (sim < NEAR_DUP_JACCARD_THRESHOLD) continue;

      if (hasConflictingDateTokens(items[i]!.title, items[j]!.title)) {
        console.log(
          `[topic-discovery] NOT merged (conflicting date tokens override sim=${sim.toFixed(2)}): "${items[i]!.title.slice(0, 80)}" vs "${items[j]!.title.slice(0, 80)}"`
        );
        continue;
      }

      const listicle = hasConflictingListicleCounts(items[i]!.title, items[j]!.title);
      if (listicle.conflict) {
        console.log(
          `[topic-discovery] NOT merged: conflicting listicle counts (${listicle.countA} vs ${listicle.countB}) overrides sim=${sim.toFixed(2)}: "${items[i]!.title.slice(0, 80)}" vs "${items[j]!.title.slice(0, 80)}"`
        );
        continue;
      }

      const place = hasConflictingPlaceNames(items[i]!.title, items[j]!.title);
      if (place.conflict) {
        console.log(
          `[topic-discovery] NOT merged: conflicting AZ place names (${place.placesA.join('/')} vs ${place.placesB.join('/')}) overrides sim=${sim.toFixed(2)}: "${items[i]!.title.slice(0, 80)}" vs "${items[j]!.title.slice(0, 80)}"`
        );
        continue;
      }

      union(i, j);
    }
  }

  const clusters = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const list = clusters.get(root);
    if (list) list.push(i);
    else clusters.set(root, [i]);
  }

  const deduped: RawNewsItem[] = [];
  const merges: NearDuplicateMerge[] = [];

  for (const members of clusters.values()) {
    if (members.length === 1) {
      deduped.push(items[members[0]!]!);
      continue;
    }
    let winnerIdx = members[0]!;
    for (const idx of members.slice(1)) {
      if (isMoreCompleteRepresentative(items[idx]!, items[winnerIdx]!)) {
        winnerIdx = idx;
      }
    }
    const winner = items[winnerIdx]!;
    deduped.push(winner);
    for (const idx of members) {
      if (idx === winnerIdx) continue;
      const dropped = items[idx]!;
      const similarity = jaccardSimilarity(tokenSets[idx]!, tokenSets[winnerIdx]!);
      merges.push({
        droppedTitle: dropped.title,
        droppedLink: dropped.link,
        keptTitle: winner.title,
        keptLink: winner.link,
        similarity,
      });
      console.log(
        `[topic-discovery] MERGED as duplicate of "${winner.title.slice(0, 80)}" (similarity=${similarity.toFixed(2)}): "${dropped.title.slice(0, 80)}"`
      );
    }
  }

  // Observe-only: tags surviving items that share a distinguishing phrase +
  // publish-time proximity but weren't merged above. Never changes `deduped`
  // membership/order/count, so this has zero effect on Stage 1 or anything
  // downstream — see flagPossibleNearDupes' header comment.
  flagPossibleNearDupes(deduped);

  return { deduped, merges };
}

/** Max age (days) for a dated Stage 0 candidate. Older items are dropped before dedupe/cap so they can't fill reserved-section slots. Override with STAGE0_MAX_AGE_DAYS. */
const STAGE0_MAX_AGE_DAYS = Number(process.env.STAGE0_MAX_AGE_DAYS) > 0 ? Number(process.env.STAGE0_MAX_AGE_DAYS) : 7;

const MONTH_NAMES = ['january','february','march','april','may','june','july','august','september','october','november','december'];
const MONTH_RE = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?(?:\s+(\d{1,2})(?!\d)(?:\s*[-–]\s*\d{1,2}(?!\d))?)?(?:,?\s+(20\d{2}))?/gi;

/**
 * Staleness for Stage 0 candidates (pure; `now` injectable for tests).
 *  - Dated item: stale if older than STAGE0_MAX_AGE_DAYS.
 *  - Undated item: kept, UNLESS its title names a past month (e.g. "October 6-11",
 *    "Openings and Closings September 2026") or its snippet has a past
 *    "Month D" date. Bare "may" is only treated as a month when followed by a day number.
 */
export function isStaleStage0Item(
  it: Pick<RawNewsItem, 'title' | 'snippet' | 'publishedDate'>,
  now: Date = new Date()
): boolean {
  if (it.publishedDate) {
    return now.getTime() - it.publishedDate.getTime() > STAGE0_MAX_AGE_DAYS * 86_400_000;
  }
  // Arizona local calendar (UTC-7, no DST) so an evening run isn't pushed into next month by UTC.
  const az = new Date(now.getTime() - 7 * 3_600_000);
  const curYear = az.getUTCFullYear();
  const curMonth = az.getUTCMonth(); // 0-11
  const pastMonthIn = (text: string, requireDay: boolean): boolean => {
    for (const m of text.matchAll(MONTH_RE)) {
      const name = m[1].toLowerCase();
      const day = m[2];
      if (name === 'may' && !day) continue;
      if (requireDay && !day) continue;
      const mi = MONTH_NAMES.findIndex((n) => n.startsWith(name.slice(0, 3)));
      if (mi < 0) continue;
      const year = m[3] ? Number(m[3]) : curYear;
      if (year < curYear || (year === curYear && mi < curMonth)) return true;
    }
    return false;
  };
  return pastMonthIn(it.title ?? '', false) || pastMonthIn(it.snippet ?? '', true);
}

/** Keep newest `max` items by `publishedDate`; undated items sort last. Mirrors capSlotPoolByRecency in newsApiSync.ts. */
function capStage0PoolByRecency(items: RawNewsItem[], max: number): RawNewsItem[] {
  if (items.length <= max) return items;
  const tagged = items.map((it, idx) => ({ it, idx }));
  tagged.sort((a, b) => {
    const ta = a.it.publishedDate?.getTime();
    const tb = b.it.publishedDate?.getTime();
    if (ta != null && tb != null && tb !== ta) return tb - ta;
    if (ta != null && tb == null) return -1;
    if (ta == null && tb != null) return 1;
    return a.idx - b.idx;
  });
  return tagged.slice(0, max).map((x) => x.it);
}

/** How many near-deduped-pool items to log/persist as a readable sample, per class — the full pool (~260 items) is logged as counts + this sample, not dumped line-by-line into the console, but the FULL list is still returned/persisted to the shadow JSON so a future investigation can search it. */
const NEAR_DEDUPED_SAMPLE_PER_CLASS = 5;

/**
 * Fills the 4 reserved quotas (cannabis-az/lifestyle-az/sports-az/
 * health-wellness-az) and the general pool from an already near-deduped
 * candidate list — pure function, no network I/O, extracted out of
 * runStage0Discovery specifically so this pool-selection logic (including
 * the sports-az per-team cap and general-pool double-dip exclusion added
 * in this build) can be exercised directly against synthetic data in a
 * test script, the same "pure logic separated from the network-calling
 * stage" pattern already used by sufficiencyGate.ts and articleWriter.ts.
 */
export function buildCappedStage0Pool(nearDeduped: RawNewsItem[]): {
  capped: RawNewsItem[];
  reservedCannabisItems: RawNewsItem[];
  reservedLifestyleItems: RawNewsItem[];
  reservedSportsItems: RawNewsItem[];
  reservedHealthWellnessItems: RawNewsItem[];
  sportsEntityCapOverflow: RawNewsItem[];
  sportsQuotaFull: boolean;
  generalCapped: RawNewsItem[];
} {
  // Reserved cannabis-az quota: filled by recency WITHIN cannabis-az only
  // (no other pre-Stage-1 quality signal exists yet), so it doesn't have to
  // win a combined-recency race against same-day breaking local/national news.
  const cannabisCandidates = nearDeduped.filter((it) => it.queryClass === 'cannabis-az');
  const reservedCannabisItems = capStage0PoolByRecency(cannabisCandidates, CANNABIS_RESERVED_SLOTS);
  console.log(
    `[topic-discovery] Cannabis reserved quota: ${reservedCannabisItems.length}/${CANNABIS_RESERVED_SLOTS} slot(s) filled from ${cannabisCandidates.length} cannabis-az candidate(s) (recency within class).`
  );
  reservedCannabisItems.forEach((it, idx) => {
    console.log(`[topic-discovery]   reserved-cannabis-slot #${idx + 1}: "${it.title.slice(0, 90)}"`);
  });

  // Reserved lifestyle-az quota — identical mechanism, mirrored exactly.
  const lifestyleCandidates = nearDeduped.filter((it) => it.queryClass === 'lifestyle-az');
  const reservedLifestyleItems = capStage0PoolByRecency(lifestyleCandidates, LIFESTYLE_RESERVED_SLOTS);
  console.log(
    `[topic-discovery] Lifestyle reserved quota: ${reservedLifestyleItems.length}/${LIFESTYLE_RESERVED_SLOTS} slot(s) filled from ${lifestyleCandidates.length} lifestyle-az candidate(s) (recency within class).`
  );
  reservedLifestyleItems.forEach((it, idx) => {
    console.log(`[topic-discovery]   reserved-lifestyle-slot #${idx + 1}: "${it.title.slice(0, 90)}"`);
  });

  // Reserved sports-az quota — same recency-within-class mechanism as the
  // other three reserves, PLUS a per-team/entity cap (SPORTS_ENTITY_MAX_PER_SLOT)
  // so one hot team (e.g. Diamondbacks on a game day) can't sweep the whole
  // reserve on recency alone; see capSportsReservedSlotsByEntity's own header
  // comment. Runs against `nearDeduped`, which already excludes the
  // schedule-stub domain (filtered out of `all` before dedupe), so this
  // quota can only be filled by real sports coverage, not stub pages.
  const sportsCandidates = nearDeduped.filter((it) => it.queryClass === 'sports-az');
  const { reserved: reservedSportsItems, overflow: sportsEntityCapOverflow } = capSportsReservedSlotsByEntity(
    sportsCandidates,
    SPORTS_RESERVED_SLOTS,
    SPORTS_ENTITY_MAX_PER_SLOT
  );
  console.log(
    `[topic-discovery] Sports reserved quota: ${reservedSportsItems.length}/${SPORTS_RESERVED_SLOTS} slot(s) filled from ${sportsCandidates.length} sports-az candidate(s) (recency within class, max ${SPORTS_ENTITY_MAX_PER_SLOT} per team/entity).`
  );
  reservedSportsItems.forEach((it, idx) => {
    console.log(
      `[topic-discovery]   reserved-sports-slot #${idx + 1}: "${it.title.slice(0, 90)}" [${extractSportsEntity(it)}]`
    );
  });
  if (sportsEntityCapOverflow.length > 0) {
    console.log(
      `[topic-discovery]   ${sportsEntityCapOverflow.length} sports-az candidate(s) did not win a reserved slot (cap full or per-team limit reached) — sample: ` +
        sportsEntityCapOverflow
          .slice(0, NEAR_DEDUPED_SAMPLE_PER_CLASS)
          .map((it) => `"${it.title.slice(0, 60)}" [${extractSportsEntity(it)}]`)
          .join(', ')
    );
  }
  // Part B: whether sports-az's reserved quota is genuinely full (enough
  // real candidates existed to fill all SPORTS_RESERVED_SLOTS slots). Only
  // when full is the rest of sports-az's pool (both entity-cap overflow AND, degenerately,
  // any reserved winners) excluded from the general pool below — an
  // under-filled sports-az (fewer than SPORTS_RESERVED_SLOTS real
  // candidates that day) still needs its leftover to be eligible for
  // general-pool backfill, exactly like every other reserved class, so the
  // total pool doesn't shrink on a genuinely slow sports day.
  const sportsQuotaFull = reservedSportsItems.length >= SPORTS_RESERVED_SLOTS;

  // Reserved health-wellness-az quota — identical mechanism, mirrored exactly.
  const healthWellnessCandidates = nearDeduped.filter((it) => it.queryClass === 'health-wellness-az');
  const reservedHealthWellnessItems = capStage0PoolByRecency(
    healthWellnessCandidates,
    HEALTH_WELLNESS_RESERVED_SLOTS
  );
  console.log(
    `[topic-discovery] Health-wellness reserved quota: ${reservedHealthWellnessItems.length}/${HEALTH_WELLNESS_RESERVED_SLOTS} slot(s) filled from ${healthWellnessCandidates.length} health-wellness-az candidate(s) (recency within class).`
  );
  reservedHealthWellnessItems.forEach((it, idx) => {
    console.log(`[topic-discovery]   reserved-health-wellness-slot #${idx + 1}: "${it.title.slice(0, 90)}"`);
  });

  // Remaining slots (16, or more if any reserve didn't fill — backfill, not
  // left empty) fill from the combined pool of all six classes by recency,
  // same as before. Reserved items are excluded from re-selection here so
  // they aren't double-counted, and non-reserved cannabis-az/lifestyle-az/
  // health-wellness-az items remain eligible to also win a general slot on
  // merit — unchanged from before this build.
  //
  // sports-az is the one exception (Part B): confirmed real problem
  // (2026-09 investigation) was that an OVER-supplied sports-az could sweep
  // its own (then 6) reserved slots via SPORTS_ENTITY_MAX_PER_SLOT diversity AND
  // still have its leftover (entity-cap overflow) candidates win several of
  // the (then 12) general slots too, on the strength of same-day recency alone —
  // directly crowding out cannabis-az/lifestyle-az, which have no
  // comparable daily supply. Once sports-az's reserved quota is genuinely
  // full (sportsQuotaFull), its ENTIRE candidate pool — reserved winners
  // and entity-cap overflow alike — is excluded from the general pool, so
  // that headroom goes to other verticals instead. When sports-az's quota
  // is NOT full (a genuinely slow sports day, fewer than
  // SPORTS_RESERVED_SLOTS real candidates existed), there's nothing to
  // double-dip from — sports-az's leftover remains eligible for general-pool
  // backfill exactly as before, so total pool size never shrinks because of
  // this change.
  const reservedLinks = new Set(
    [...reservedCannabisItems, ...reservedLifestyleItems, ...reservedSportsItems, ...reservedHealthWellnessItems].map(
      (it) => it.link
    )
  );
  const sportsExclusionLinks = new Set(
    (sportsQuotaFull ? sportsCandidates : reservedSportsItems).map((it) => it.link)
  );
  const remainingSlots =
    STAGE1_CANDIDATE_CAP -
    reservedCannabisItems.length -
    reservedLifestyleItems.length -
    reservedSportsItems.length -
    reservedHealthWellnessItems.length;
  const remainingPool = nearDeduped.filter(
    (it) => !reservedLinks.has(it.link) && !sportsExclusionLinks.has(it.link)
  );
  const generalCapped = capStage0PoolByRecency(remainingPool, remainingSlots);
  console.log(
    `[topic-discovery] General pool: ${generalCapped.length}/${remainingSlots} slot(s) filled by combined recency across all 6 classes` +
      `${sportsQuotaFull ? ` (sports-az fully quota'd — its ${sportsCandidates.length - reservedSportsItems.length} leftover candidate(s) excluded from general-pool eligibility)` : ' (sports-az under quota — its leftover remains eligible, same as every other reserved class)'}.`
  );

  const capped = [
    ...reservedCannabisItems,
    ...reservedLifestyleItems,
    ...reservedSportsItems,
    ...reservedHealthWellnessItems,
    ...generalCapped,
  ];

  return {
    capped,
    reservedCannabisItems,
    reservedLifestyleItems,
    reservedSportsItems,
    reservedHealthWellnessItems,
    sportsEntityCapOverflow,
    sportsQuotaFull,
    generalCapped,
  };
}

/** Exported for provider-swap verification (scripts/*) — not used by any other module. */
export async function runStage0Discovery(): Promise<{
  pool: RawNewsItem[];
  rawCount: number;
  exactDedupedCount: number;
  nearDedupedCount: number;
  nearDedupedPool: RawNewsItem[];
  nearDuplicateMerges: NearDuplicateMerge[];
  lowValueStubExcludedCount: number;
  reservedCannabisItems: RawNewsItem[];
  reservedLifestyleItems: RawNewsItem[];
  reservedSportsItems: RawNewsItem[];
  reservedHealthWellnessItems: RawNewsItem[];
  usage: Stage0Usage;
}> {
  const usage: Stage0Usage = {
    apiCalls: 0,
    errors: 0,
    errorSample: [],
    brightData: { calls: 0, errors: 0, served: 0 },
    serpApi: { calls: 0, errors: 0, served: 0 },
    brightDataCaptchas: 0,
    brightDataCaptchaRetrySuccesses: 0,
  };
  const rawAll: RawNewsItem[] = [];

  for (const q of STAGE0_QUERIES) {
    try {
      const items = await fetchStage0NewsForQuery(q, usage);
      rawAll.push(...items);
    } catch (e) {
      usage.serpApi.errors++;
      const msg = e instanceof Error ? e.message : String(e);
      usage.errors++;
      if (usage.errorSample.length < STAGE0_ERROR_SAMPLE_MAX) {
        usage.errorSample.push(`"${q.query}": ${msg}`);
      }
      console.warn(`[topic-discovery] Stage 0 query "${q.query}" errored:`, msg);
    }
  }

  // Low-value auto-generated stub sources AND known-unscrapeable events-
  // widget pages are dropped before dedupe — they shouldn't consume a
  // dedupe "slot" (near-identical pairs sorting into the same cluster) any
  // more than they should consume a cap/reserved-quota slot. Cutting these
  // here (Stage 0, before the reserved-quota fill) rather than at Stage 3
  // means a doomed candidate never occupies one of health-wellness-az's
  // only 4 reserved slots in the first place — a different, real candidate
  // fills it instead. Logged distinctly so a future investigation can see
  // exactly how many were cut and why.
  const notStub = rawAll.filter((it) => !isLowValueScheduleStub(it) && !isLowValueEventWidgetPage(it));
  const lowValueStubExcludedCount = rawAll.length - notStub.length;
  const stageNow = new Date();
  const staleItems = notStub.filter((it) => isStaleStage0Item(it, stageNow));
  const staleExcludedCount = staleItems.length;
  const all = notStub.filter((it) => !isStaleStage0Item(it, stageNow));
  if (staleExcludedCount > 0) {
    console.log(
      `[topic-discovery] Excluded ${staleExcludedCount} stale item(s) (dated > ${STAGE0_MAX_AGE_DAYS}d old, or undated with a past-month title/date): ` +
        staleItems.slice(0, 15).map((it) => `"${it.title.slice(0, 70)}"`).join(' | ')
    );
  }
  if (lowValueStubExcludedCount > 0) {
    console.log(
      `[topic-discovery] Excluded ${lowValueStubExcludedCount} low-value item(s) before dedupe — schedule-stub domain match: ${[...LOW_VALUE_STUB_DOMAINS].join(', ')}; events-widget path match: ${Object.entries(LOW_VALUE_EVENT_WIDGET_PATH_PREFIXES).map(([h, ps]) => `${h}${ps.join('|')}`).join(', ')}.`
    );
  }

  const exactDeduped = dedupeStage0Pool(all);
  const { deduped: nearDeduped, merges: nearDuplicateMerges } = nearDedupeStage0Pool(exactDeduped);

  // Pre-cap pool logging: the near-deduped pool is the full candidate set
  // BEFORE the STAGE1_CANDIDATE_CAP recency cut — this is what a future
  // investigation needs to tell "crowded out by the cap" apart from "never
  // surfaced at all." Logged as per-class counts + a small sample here (the
  // full list is still returned/persisted to the shadow JSON, see
  // runTopicDiscoveryShadow's writeShadowLog call).
  const nearDedupedByClass = new Map<QueryClass, RawNewsItem[]>();
  for (const it of nearDeduped) {
    const list = nearDedupedByClass.get(it.queryClass);
    if (list) list.push(it);
    else nearDedupedByClass.set(it.queryClass, [it]);
  }
  console.log(
    `[topic-discovery] Pre-cap near-deduped pool: ${nearDeduped.length} total — ` +
      [...nearDedupedByClass.entries()].map(([cls, items]) => `${cls}=${items.length}`).join(', ')
  );
  for (const [cls, items] of nearDedupedByClass.entries()) {
    const sample = items.slice(0, NEAR_DEDUPED_SAMPLE_PER_CLASS);
    console.log(
      `[topic-discovery]   ${cls} sample (${sample.length}/${items.length}): ` +
        sample.map((it) => `"${it.title.slice(0, 70)}"`).join(' | ')
    );
  }

  const {
    capped,
    reservedCannabisItems,
    reservedLifestyleItems,
    reservedSportsItems,
    reservedHealthWellnessItems,
    generalCapped,
  } = buildCappedStage0Pool(nearDeduped);

  console.log(
    `[topic-discovery] Stage 0 done: ${STAGE0_QUERIES.length} queries, ${usage.apiCalls} total provider calls ` +
      `(Bright Data: ${usage.brightData.calls} calls/${usage.brightData.served} served/${usage.brightData.errors} errors, ` +
      `${usage.brightDataCaptchas} CAPTCHA response(s)/${usage.brightDataCaptchaRetrySuccesses} cleared on retry, ` +
      `SerpAPI fallback: ${usage.serpApi.calls} calls/${usage.serpApi.served} served/${usage.serpApi.errors} errors), ` +
      `${usage.errors} unrecoverable query error(s) (both providers failed), ` +
      `${rawAll.length} raw → ${lowValueStubExcludedCount} stub-excluded → ${staleExcludedCount} stale-excluded → ${all.length} eligible → ${exactDeduped.length} exact-deduped → ${nearDeduped.length} near-deduped (${nearDuplicateMerges.length} merged) → ${capped.length} capped (max ${STAGE1_CANDIDATE_CAP}, reserved-cannabis=${reservedCannabisItems.length}, reserved-lifestyle=${reservedLifestyleItems.length}, reserved-sports=${reservedSportsItems.length}, reserved-health-wellness=${reservedHealthWellnessItems.length}, general=${generalCapped.length})`
  );
  if (usage.errors > 0 && usage.errors === STAGE0_QUERIES.length) {
    console.warn(
      `[topic-discovery] STAGE 0 WARNING: every query errored this run on BOTH providers (${usage.errors}/${STAGE0_QUERIES.length}) — likely an account/network-level issue, not query-specific. Sample: ${usage.errorSample.join(' | ')}`
    );
  }

  return {
    pool: capped,
    rawCount: rawAll.length,
    exactDedupedCount: exactDeduped.length,
    nearDedupedCount: nearDeduped.length,
    nearDedupedPool: nearDeduped,
    nearDuplicateMerges,
    lowValueStubExcludedCount,
    reservedCannabisItems,
    reservedLifestyleItems,
    reservedSportsItems,
    reservedHealthWellnessItems,
    usage,
  };
}

// ---------------------------------------------------------------------------
// Stage 1 — Locality & Relevance Verdict (+ Stage 2 section, same call)
// ---------------------------------------------------------------------------
//
// Stage 2 (section routing) is folded into the same OpenAI call(s) as
// Stage 1 rather than issued as a second call per candidate. The build spec asks
// for "ONE call" per topic for Stage 1 and scopes the usage governor to
// that one-call-per-topic budget; a separate Stage-2 call per topic would
// double real API cost against the exact bound the governor exists to
// enforce. Section is still assigned "from topic content + the Stage 1
// search summaries, not from which query found it" — the model sees only
// the story content and its own search evidence, never queryClass.

const SECTION_VALUES = ['food', 'nightlife', 'cannabis', 'health-wellness', 'sports', 'news'] as const;
export type SectionSlug = (typeof SECTION_VALUES)[number];

export type Stage1Verdict =
  | 'direct-local'
  | 'national-reframe'
  | 'national-verify-local'
  | 'national-skip';

export type SearchSummary = { title: string; url: string; summary: string };

type Stage1VerdictResult = {
  verdict: Stage1Verdict;
  section: SectionSlug;
  relevanceScore: number;
  subjectTag: string;
  specificSubject: string;
  skipReason?: string;
  excludeAsCrimeTragedy: boolean;
  crimeTragedyReason?: string;
  /** Tone/brand fit — separate dimension from locality and crime/tragedy. A topic can be locally real, non-tragic, and still fail this (dry policy, generic incident report, no lifestyle angle). */
  editorialFit: boolean;
  editorialFitReason?: string;
  sources: SearchSummary[];
};

/** Ported from src/agents/researchAgent.ts (private there); generic URL cleanup, no Dig & Write coupling. */
function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw.trim());
    u.hash = '';
    let path = u.pathname || '/';
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
    u.pathname = path;
    return u.toString();
  } catch {
    return raw.trim().toLowerCase();
  }
}

/** Ported + adapted from researchAgent.ts's normalizeSourceRow — same validation shape, no relevanceScore field (not needed per-source here). */
function normalizeSearchSummaryRow(raw: unknown): SearchSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const title = typeof o.title === 'string' ? o.title.trim() : '';
  const url = typeof o.url === 'string' ? o.url.trim() : '';
  const summary = typeof o.summary === 'string' ? o.summary.trim() : '';
  if (!title || !url || !summary) return null;
  if (!/^https?:\/\//i.test(url)) return null;
  return { title, url, summary };
}

/** Ported + adapted from researchAgent.ts's mergeSourcesByUrl — dedupe by normalized URL, keep first (no per-source score to break ties on here). */
function mergeSearchSummariesByUrl(rows: SearchSummary[]): SearchSummary[] {
  const map = new Map<string, SearchSummary>();
  for (const s of rows) {
    const key = normalizeUrl(s.url);
    if (!map.has(key)) map.set(key, { ...s, url: key });
  }
  return [...map.values()];
}

function clampScore(n: number): number {
  if (!Number.isFinite(n)) return 5;
  return Math.min(10, Math.max(1, Math.round(n)));
}

/** Minimal copy of researchAgent.ts's private openaiResponses — generic Responses API HTTP call, zero Dig & Write coupling. Not imported (private there); reimplemented so this module has no dependency on researchAgent.ts. No retry/backoff: OpenAI's Responses API has not shown the volatile 503 rate Gemini did, so this stays simple. */
/**
 * Cumulative token-usage tracker across OpenAI calls in this process,
 * split into the cheap no-tools quick pass vs. the expensive
 * web_search-tool full pass — real cost visibility for the two-tier
 * design, not an estimate. Read via getOpenAiUsageTotals(); reset via
 * resetOpenAiUsageTotals() at the start of a run/test if you want
 * per-run numbers instead of process-lifetime totals.
 */
export type OpenAiUsageBucket = { calls: number; inputTokens: number; outputTokens: number };
export type OpenAiUsageTotals = { quickPass: OpenAiUsageBucket; fullPass: OpenAiUsageBucket };

let openAiUsageTotals: OpenAiUsageTotals = {
  quickPass: { calls: 0, inputTokens: 0, outputTokens: 0 },
  fullPass: { calls: 0, inputTokens: 0, outputTokens: 0 },
};

export function resetOpenAiUsageTotals(): void {
  openAiUsageTotals = {
    quickPass: { calls: 0, inputTokens: 0, outputTokens: 0 },
    fullPass: { calls: 0, inputTokens: 0, outputTokens: 0 },
  };
}

export function getOpenAiUsageTotals(): OpenAiUsageTotals {
  return openAiUsageTotals;
}

async function openaiResponsesCall(
  params: {
    instructions?: string;
    input: string | unknown[];
    tools?: unknown[];
    max_output_tokens?: number;
    temperature?: number;
  },
  timeoutMs = 180_000
): Promise<unknown> {
  const key = config.openai.apiKey;
  if (!key) {
    throw new Error('OPENAI_API_KEY is not set (required for topicDiscovery Stage 1)');
  }

  const usesTools = !!(params.tools && params.tools.length > 0);

  const body: Record<string, unknown> = {
    model: STAGE1_OPENAI_MODEL,
    input: params.input,
    max_output_tokens: params.max_output_tokens ?? 8192,
  };
  if (params.instructions) body.instructions = params.instructions;
  if (usesTools) {
    body.tools = params.tools;
    body.tool_choice = 'auto';
  }
  if (typeof params.temperature === 'number') body.temperature = params.temperature;

  const res = await axios.post(OPENAI_RESPONSES_URL, body, {
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    timeout: timeoutMs,
    validateStatus: () => true,
  });

  if (res.status >= 400) {
    const data = res.data;
    const msg =
      typeof data === 'object' && data && 'error' in (data as object)
        ? JSON.stringify((data as { error?: unknown }).error)
        : res.statusText || String(res.status);
    throw new Error(`OpenAI Responses API HTTP ${res.status}: ${msg}`);
  }

  const bucket = usesTools ? openAiUsageTotals.fullPass : openAiUsageTotals.quickPass;
  bucket.calls += 1;
  const usage =
    res.data && typeof res.data === 'object' ? (res.data as Record<string, unknown>).usage : undefined;
  if (usage && typeof usage === 'object') {
    const u = usage as Record<string, unknown>;
    if (typeof u.input_tokens === 'number') bucket.inputTokens += u.input_tokens;
    if (typeof u.output_tokens === 'number') bucket.outputTokens += u.output_tokens;
  }

  return res.data;
}

/** Copy of researchAgent.ts's private extractOutputTextFromResponse — generic Responses API envelope parsing. */
function extractOutputTextFromResponse(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const d = data as Record<string, unknown>;
  if (typeof d.output_text === 'string' && d.output_text.trim()) {
    return d.output_text.trim();
  }
  const output = d.output;
  if (!Array.isArray(output)) return '';
  const parts: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (o.type === 'message' && Array.isArray(o.content)) {
      for (const c of o.content as unknown[]) {
        if (!c || typeof c !== 'object') continue;
        const block = c as Record<string, unknown>;
        if (block.type === 'output_text' && typeof block.text === 'string') {
          parts.push(block.text);
        }
      }
    }
  }
  return parts.join('\n').trim();
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  const start = cleaned.indexOf('{');
  if (start === -1) return null;
  const end = cleaned.lastIndexOf('}');
  if (end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Shared classification rubric — identical wording for the cheap no-search
 * quick pass and the expensive web_search-grounded full pass below, so
 * both judge every candidate by the same rules and differ ONLY in whether
 * they have real search evidence to back the call. Extracted once to keep
 * the two prompts from drifting out of sync with each other.
 *
 * `queryClass` is passed through ONLY to inject the health-wellness-az
 * locality exception below — every other query class gets byte-identical
 * wording to before this parameter existed.
 */
function buildStage1ClassificationCriteria(queryClass: QueryClass): string {
  return `Classify this story into exactly one of:
   - "direct-local": the story is inherently, primarily about the greater Phoenix/Arizona metro area (a local event, local business, local government action, local sports team, local person). No uncertainty about whether it's local — it just is.
   - "national-reframe": the story is fundamentally national/global and does NOT occur locally, but there's a genuine, already-known "here's the Arizona angle or alternative" story to tell. Example: a meteor shower peaks tonight but forecasts show it won't be visible from Arizona due to clouds — the AZ story is "here's what you can see instead" or "here's when it's visible here next." The local angle is known and confirmed, just not the primary event itself.
   - "national-verify-local": the story is national/global AND local relevance itself is the open question — whether it's visible, applicable, or occurring in Arizona is NOT yet known from the headline/snippet alone and needs a follow-up check before you could call it direct-local or national-skip. Example: "Can you see the eclipse from Arizona?" (visibility unconfirmed), "does this federal cannabis rule change apply to Arizona dispensaries?" (applicability unconfirmed), "does this retail chain have Valley locations?" (occurrence unconfirmed). This is NOT a subtype of direct-local or national-reframe — it's a distinct editorial motion: the answer to "is this even a local story" hasn't been established yet, so it's flagged for a dedicated fact-check pass rather than decided now.
   - "national-skip": the story is national/global with no meaningful, addable local hook for Phoenix-metro readers, and nothing about local relevance is even in question — it's just not a local angle at all (e.g. a purely out-of-state incident, national politics with no Arizona tie).
${
  queryClass === 'health-wellness-az'
    ? `SCOPED EXCEPTION for this candidate — health-wellness-az query lane ONLY: by editorial decision, health-wellness is treated as a lifestyle-interest category here, not local news, and this query lane is deliberately built to include national evergreen health/wellness content (research studies, general nutrition/fitness/sleep/wellness pieces) that has no Arizona-specific tie. For THIS candidate, do NOT classify as "national-skip" solely because it lacks an Arizona connection — if it is genuinely a health/wellness story (not spam, not off-topic for health/wellness), classify it as "direct-local" instead and assign section="health-wellness". This exception changes ONLY the locality/AZ-connection judgment: the crime/tragedy check and editorialFit check below still apply exactly as normal, and if the story actually IS about Arizona specifically (not evergreen national content), classify it normally like any other verdict would — this exception is about not REQUIRING an Arizona tie, not about ignoring one that's genuinely there.
`
    : ''
}If direct-local, national-reframe, or national-verify-local, assign the single best section for this site based on what the story is actually about (not on how it was found): one of food, nightlife, cannabis, health-wellness, sports, news.
Score overall relevance/value to a Phoenix-metro local lifestyle audience, 1-10.
Assign a short, freeform subjectTag describing what this story is actually about at a glance (e.g. "weather", "sports", "food", "crime", "culture", "policy", "cannabis-law", "astronomy") — your own words, not a fixed list, but keep it to 1-3 words.
Separately, assign a specificSubject: a short phrase naming the actual event/occurrence this specific story is about — WHAT HAPPENED, not just who or what category it falls under. This exists so a duplicate-detection step downstream can tell "this exact story, from any outlet" apart from "any other story with the same broad topic or the same person on a different day." A bare person/place/team name alone is NOT enough (e.g. "Ketel Marte" is too broad — two different stories about that same person, days apart, would wrongly look identical); name the specific occurrence too (e.g. "Ketel Marte casino sighting", "Trulieve Chandler dispensary opening", "ASU football season opener"). Keep it to roughly 3-8 words — specific enough to identify this occurrence, not a full sentence.
Separately from the locality verdict, judge whether this story is crime, an accident, a death, or a tragedy — set excludeAsCrimeTragedy to true if so, with a short excludeReason. This applies no matter what verdict you gave above: a direct-local, national-reframe, or national-verify-local story can still be crime/tragedy content and must still be flagged. Judge the CONTENT and what actually happened, not whether specific trigger words like "fatal," "dead," "killed," or "shooting" literally appear in the title — a headline can describe a fatal incident without using any of those words and must still be flagged. For example, all three of these should be flagged true even though none contains an obvious trigger word:
   - "Man killed in Payson plane crash remembered as 'loving, caring' person" (a fatal accident, described through a tribute framing)
   - "Barricaded suspect in Glendale standoff dead, shelter in place lifted" (a fatal police incident)
   - "Boy dies after jumping off London Bridge in Arizona" (a child's death)
   Ordinary local news that merely mentions public safety in passing (e.g. a road-closure or weather-safety story) is NOT crime/tragedy — only flag stories where the substance of the story IS a crime, accident, death, or tragedy.
Separately from locality AND from the crime/tragedy check above, judge editorialFit: does this story fit an upbeat, "good vibes and wild nights" Phoenix lifestyle brand — food, nightlife, cannabis culture, events, health-wellness, sports? Set editorialFit to true if it fits that tone, false if it's off-brand even though it isn't tragedy (dry policy analysis, generic hard-news process stories, bureaucratic/regulatory coverage with no local color or lifestyle angle). This is a real, separate exclusion — a story can pass the crime/tragedy check (it's not a tragedy) and still fail this one because it's simply tonally wrong for the site.
   Genuinely useful civic/safety content — a NAMED, ISSUED alert such as a heat warning, monsoon alert, or public-safety advisory (see the weather-specific rule below for exactly what qualifies) — should still be marked true; this is about TONE FIT, not whether something counts as real news. Don't over-filter genuine advisories.
   Tiebreaker for advisory-shaped vs. incident-shaped stories: does this change what a reader does today, or is it just "something happened"? Forward-looking advisories that help a reader plan (a construction heads-up, a named heat/monsoon warning) = true. Static, past-tense incident reports with no forward planning value and no lifestyle angle (a standalone crash/traffic-backup story with nothing else to it) = false.
   Weather specifically, applying and sharpening the tiebreaker above: mentioning heat, humidity, storm chances, wind, or monsoon season is NOT by itself enough to earn true, and neither is "this is practical" or "this helps a reader plan" reasoning on its own — that reasoning describes both a real advisory and a routine forecast equally, so it cannot be what decides the call by itself. What decides the call is whether a specific, NAMED, ISSUED alert is the actual substance of the story: an Excessive Heat Warning, Heat Advisory, Monsoon/Dust Storm Warning, Flash Flood Watch/Warning, Red Flag Warning, or an equivalent official advisory actually issued by the National Weather Service, a county, or another authority — where the story reports what that specific alert covers, when it's in effect, and what residents should do. Without that named issued alert as the story's substance, editorialFit is false — a weather story being well-written, forward-looking, or framed as "here's what to expect" does not on its own satisfy this bar. Day-to-day condition reporting, "storm chances build/increase," humidity or heat trending up or down, multi-day forecasts, or any other restating of expected conditions with no named issued alert behind it is filler and false — regardless of how useful or plan-oriented its framing sounds. Default to false for any weather story where the headline/snippet does not name a specific issued alert.
   Give a short editorialFitReason explaining the call either way.`;
}

function buildCandidateStoryBlock(item: RawNewsItem): string {
  return `CANDIDATE STORY
Title: ${item.title}
Snippet: ${item.snippet || '(none)'}
Source outlet: ${item.sourceOutlet || 'unknown'}
Link: ${item.link}`;
}

type Stage1ParsedFields = {
  verdict: Stage1Verdict;
  section: SectionSlug;
  relevanceScore: number;
  subjectTag: string;
  specificSubject: string;
  skipReason?: string;
  excludeAsCrimeTragedy: boolean;
  crimeTragedyReason?: string;
  editorialFit: boolean;
  editorialFitReason?: string;
};

/**
 * Shared parsing/validation for the classification fields common to both
 * passes — extracted so the quick pass and full pass can never drift out
 * of sync on how a field is read from the model's JSON. Throws on a
 * missing/invalid verdict (the one field with no safe default); every
 * other field fails open with a sane default, same behavior as before
 * this was split out.
 */
function parseStage1Fields(obj: Record<string, unknown>): Stage1ParsedFields {
  const verdict = obj.verdict;
  if (
    verdict !== 'direct-local' &&
    verdict !== 'national-reframe' &&
    verdict !== 'national-verify-local' &&
    verdict !== 'national-skip'
  ) {
    throw new Error(`Stage 1: invalid or missing verdict "${String(verdict)}"`);
  }

  const relevanceScore = clampScore(
    typeof obj.relevanceScore === 'number' ? obj.relevanceScore : parseInt(String(obj.relevanceScore ?? ''), 10)
  );

  const sectionRaw = typeof obj.section === 'string' ? obj.section.toLowerCase().trim() : '';
  const section: SectionSlug = (SECTION_VALUES as readonly string[]).includes(sectionRaw)
    ? (sectionRaw as SectionSlug)
    : 'news';

  const subjectTagRaw = typeof obj.subjectTag === 'string' ? obj.subjectTag.trim().replace(/\s+/g, ' ') : '';
  const subjectTag = subjectTagRaw ? subjectTagRaw.slice(0, 40) : 'uncategorized';

  // Fails open to subjectTag (never to a hardcoded default) when the model
  // omits it — a missing specificSubject should degrade dedupe precision
  // back to today's behavior, not produce an empty/misleading key.
  const specificSubjectRaw =
    typeof obj.specificSubject === 'string' ? obj.specificSubject.trim().replace(/\s+/g, ' ') : '';
  const specificSubject = specificSubjectRaw ? specificSubjectRaw.slice(0, 80) : subjectTag;

  const skipReason = typeof obj.skipReason === 'string' && obj.skipReason.trim() ? obj.skipReason.trim() : undefined;

  const excludeAsCrimeTragedy = obj.excludeAsCrimeTragedy === true;
  const crimeTragedyReason =
    typeof obj.excludeReason === 'string' && obj.excludeReason.trim() ? obj.excludeReason.trim() : undefined;

  // Fail-open, same asymmetric-safety philosophy as excludeAsCrimeTragedy
  // above (which only drops on an explicit `true`): only an explicit
  // `false` drops a topic here — missing/malformed data defaults to
  // "fits," not silently dropped by a parsing gap.
  const editorialFit = obj.editorialFit !== false;
  const editorialFitReason =
    typeof obj.editorialFitReason === 'string' && obj.editorialFitReason.trim() ? obj.editorialFitReason.trim() : undefined;

  return {
    verdict,
    section,
    relevanceScore,
    subjectTag,
    specificSubject,
    skipReason,
    excludeAsCrimeTragedy,
    crimeTragedyReason,
    editorialFit,
    editorialFitReason,
  };
}

/**
 * Single OpenAI Responses API call with the hosted `web_search` tool — the
 * expensive, evidence-backed pass. Only reached for candidates the cheap
 * quick pass (below) didn't resolve with high confidence.
 *
 * Gemini fallback (added 2026-09-03): previously this call site had NO
 * fallback at all — the 2026-08-27 Batch 2 pass deliberately excluded it
 * ("the tool-augmented full pass stays excluded per the documented prior
 * 503 incident", see 2026-08-15's 3c947cc, from when Gemini itself was the
 * *primary* Stage 1 provider and its own search-grounded calls hit a real
 * Google-side capacity issue). That's a different failure shape than what's
 * wired in here: geminiChatJson below uses NO search/grounding tool at
 * all — it's the same plain-generation primitive the no-search quick pass
 * already uses successfully as its fallback — so it doesn't reintroduce
 * that specific tool-augmented reliability problem.
 *
 * Confirmed root cause (2026-09-02/03 investigation): this call site's
 * total lack of fallback meant that whenever OpenAI was down and the quick
 * pass fell through here (quick pass resolved via Gemini but only at "low
 * confidence" — a low-confidence result always falls through to this full
 * pass, see runStage1Batched), the candidate hit the same OpenAI outage
 * with nothing to fall back to and was dropped outright as a stage1-error,
 * even though isFallbackWorthyError already correctly recognizes 429/5xx
 * (including OpenAI's credit_balance_exhausted, which is served as HTTP
 * 429) as fallback-worthy — the gap was purely "this site was never
 * wrapped in withGeminiFallback," not a gap in what errors are recognized.
 *
 * Gemini has no equivalent hosted search tool here, so on the fallback
 * path the model judges from title/snippet only — the same information
 * the quick pass already has. `sources` is therefore force-emptied
 * whenever the Gemini path actually ran (see fellBackToGemini below) so a
 * no-search verdict can never carry a fabricated citation — same
 * discipline the no-search quick pass already applies to its own output.
 */
/** Exported for verification scripts (scripts/*) — not used by any other module. */
export async function runStage1VerdictForCandidate(item: RawNewsItem): Promise<Stage1VerdictResult> {
  const instructions = `You output only valid JSON, no markdown fences, no commentary.`;

  const user = `You are a locality/relevance classifier for HappyTimesAZ, a Phoenix AZ metro lifestyle & news site.

${buildCandidateStoryBlock(item)}

TASK
1. Use search to find 2-3 relevant, credible sources about this story. Prefer sources with concrete local Arizona/Phoenix-metro detail if the story could plausibly have one — dates, venues, addresses, named local businesses, official local statements.
2. ${buildStage1ClassificationCriteria(item.queryClass)}

Return ONLY this JSON shape, no markdown fences, no prose before or after:
{"verdict":"direct-local"|"national-reframe"|"national-verify-local"|"national-skip","skipReason":"<short reason, only when verdict is national-skip>","section":"food"|"nightlife"|"cannabis"|"health-wellness"|"sports"|"news"|null,"relevanceScore":<1-10 integer>,"subjectTag":"<short freeform label, 1-3 words>","specificSubject":"<what actually happened, ~3-8 words, e.g. \"Ketel Marte casino sighting\">","excludeAsCrimeTragedy":<true|false>,"excludeReason":"<short reason, only when excludeAsCrimeTragedy is true>","editorialFit":<true|false>,"editorialFitReason":"<short reason>","sources":[{"title":"string","url":"string starting with http","summary":"1-2 sentence summary of what this source adds as evidence for the classification"}]}`;

  let fellBackToGemini = false;
  const text = await withGeminiFallback(
    'topicDiscovery.runStage1VerdictForCandidate',
    async () => {
      const raw = await openaiResponsesCall({
        instructions,
        input: user,
        tools: [{ type: 'web_search' }],
        max_output_tokens: 8192,
        temperature: 0.3,
      });
      return extractOutputTextFromResponse(raw);
    },
    () => {
      fellBackToGemini = true;
      return geminiChatJson(instructions, user, { temperature: 0.3, maxOutputTokens: 8192 });
    }
  );

  const obj = tryParseJsonObject(text);
  if (!obj) throw new Error('Stage 1: model did not return parseable JSON');

  const parsed = parseStage1Fields(obj);

  // See doc comment above — the Gemini fallback path has no search tool,
  // so any "sources" it returned would be fabricated, not evidence.
  const rawSources = fellBackToGemini ? [] : Array.isArray(obj.sources) ? obj.sources : [];
  const sources = mergeSearchSummariesByUrl(
    rawSources
      .map((r) => normalizeSearchSummaryRow(r))
      .filter((s): s is SearchSummary => s !== null)
  ).slice(0, 3);

  return { ...parsed, sources };
}

type Stage1QuickPassResult = Stage1VerdictResult & { confidence: 'high' | 'low' };

/** Verdicts eligible to be accepted straight from the quick pass. national-reframe and national-verify-local are excluded on principle, not just by low confidence: both hinge on a fact (a known local angle, or an unconfirmed applicability/visibility question) the model cannot actually know without searching, so a "confident" quick-pass claim of either is not trustworthy no matter how the model phrases it. */
const QUICK_PASS_ACCEPTABLE_VERDICTS = new Set<Stage1Verdict>(['direct-local', 'national-skip']);

export function quickPassIsHighConfidence(qp: Stage1QuickPassResult): boolean {
  return qp.confidence === 'high' && QUICK_PASS_ACCEPTABLE_VERDICTS.has(qp.verdict);
}

/**
 * Cheap pre-pass: ONE plain OpenAI call, no tools (no web_search — no
 * search cost, far fewer tokens than the grounded call), judging only from
 * the headline/snippet SerpAPI already gathered. Asks for the same
 * classification as the full pass PLUS a self-reported confidence. Returns
 * null (never throws) on any failure to parse a usable result — a quick-
 * pass miss just means "fall through to the expensive pass," never a
 * dropped candidate.
 */
/** Exported for verification scripts (scripts/*) — not used by any other module. */
export async function runStage1QuickPassForCandidate(item: RawNewsItem): Promise<Stage1QuickPassResult | null> {
  const instructions = `You output only valid JSON, no markdown fences, no commentary.`;

  const user = `You are a FAST, no-search pre-screen for HappyTimesAZ's locality/relevance classifier (a Phoenix AZ metro lifestyle & news site). You have NO web search access for this pass — judge using ONLY the title/snippet/source outlet below, nothing else. Your job is to catch the obvious, high-confidence cases so the expensive verified-search pass can be skipped for them; anything even slightly unclear must be marked low confidence, not guessed.

${buildCandidateStoryBlock(item)}

TASK
1. First decide your confidence: set "confidence" to "high" ONLY when BOTH of these hold:
   - You are CERTAIN of the verdict, AND that verdict is either "direct-local" (unambiguously about the Phoenix/Arizona metro — names a local team, venue, city, government body, or business with zero room for doubt) or "national-skip" (unambiguously national/global with no plausible Arizona angle at all — no local names, no "could this apply/be visible/be relevant here" question).
   - You are also CERTAIN of the crime/tragedy call and the editorial-fit call below — no doubt on either.
   "national-reframe" and "national-verify-local" can NEVER be marked high confidence in this pass, even if you're sure that's the right verdict category — both inherently depend on a fact (a confirmed local angle, or an unconfirmed applicability/visibility question) that only a search could verify. If you land on either of those, mark confidence "low" and give your best-guess answer anyway; it will be re-verified with search.
   When in doubt at all, choose "low" — a wrong "high" skips real verification, a wrong "low" just costs one extra (already-budgeted) search call.
2. ${buildStage1ClassificationCriteria(item.queryClass)}

Return ONLY this JSON shape, no markdown fences, no prose before or after, and no "sources" field (you have no search access, so don't fabricate one):
{"confidence":"high"|"low","verdict":"direct-local"|"national-reframe"|"national-verify-local"|"national-skip","skipReason":"<short reason, only when verdict is national-skip>","section":"food"|"nightlife"|"cannabis"|"health-wellness"|"sports"|"news"|null,"relevanceScore":<1-10 integer>,"subjectTag":"<short freeform label, 1-3 words>","specificSubject":"<what actually happened, ~3-8 words, e.g. \"Ketel Marte casino sighting\">","excludeAsCrimeTragedy":<true|false>,"excludeReason":"<short reason, only when excludeAsCrimeTragedy is true>","editorialFit":<true|false>,"editorialFitReason":"<short reason>"}`;

  const text = await withGeminiFallback(
    'topicDiscovery.runStage1QuickPassForCandidate',
    async () => {
      const raw = await openaiResponsesCall({
        instructions,
        input: user,
        // Deliberately no `tools` — this is the entire point of the cheap pass.
        max_output_tokens: 1024,
        temperature: 0.2,
      });
      return extractOutputTextFromResponse(raw);
    },
    () => geminiChatJson(instructions, user, { temperature: 0.2, maxOutputTokens: 1024 })
  );

  const obj = tryParseJsonObject(text);
  if (!obj) return null;

  let parsed: Stage1ParsedFields;
  try {
    parsed = parseStage1Fields(obj);
  } catch {
    return null;
  }

  const confidence = obj.confidence === 'high' ? 'high' : 'low';

  // sources is always empty here regardless of what the model returned —
  // this pass has no search tool, so any "sources" the model invented
  // would be fabricated, not evidence. Never trusted.
  return { ...parsed, sources: [], confidence };
}

export type TopicDiscoveryResult = {
  title: string;
  snippet: string;
  link: string;
  sourceOutlet: string | null;
  publishedDate: string | null;
  verdict: Stage1Verdict;
  section: SectionSlug;
  relevanceScore: number;
  subjectTag: string;
  specificSubject: string;
  searchSummaries: SearchSummary[];
};

export type SkippedTopic = { title: string; link: string; reason: string };

/**
 * Cheap keyword pre-filter only — independently defined here, mirrors the
 * pattern/intent of NEGATIVE_HEADLINE_RE in agents/newsApiSync.ts (read there,
 * not imported or modified: "Fast reject before AI — crime, tragedy, serious
 * accidents, national partisan frame (headline-level)"). Applied BEFORE Stage 1's
 * Stage 1 OpenAI call purely to save a call on the most obvious keyword
 * matches (explicit "murder", "shooting", etc.) — it is NOT the authority on
 * crime/tragedy exclusion. It mirrors the existing pattern's exact keyword set,
 * so it will not catch every crime/tragedy headline on its own (e.g. a death
 * reported without one of these specific words passes this cheap filter). The
 * actual authority is the excludeAsCrimeTragedy judgment the Stage 1 model makes
 * on every topic that reaches it, which judges content regardless of wording —
 * see runStage1VerdictForCandidate / runStage1QuickPassForCandidate.
 */
const NEGATIVE_HEADLINE_RE =
  /murder|homicide|mass\s*shooting|killed in (a )?shooting|fatal (crash|collision|accident)|deadly (crash|collision|wreck)|terror(ist|ism)?|suicide|sexual assault|kidnap|rape\b|school\s*shooting|armed robbery|stabbed|shot dead|police\s+shooting|charged with|sentenced to|arrested for|domestic violence|child abuse|overdose death|capitol\s*riot|january\s*6|impeachment|white\s*house|mar[- ]a[- ]lago|\bGOP\b|\bDNC\b|presidential\s*campaign|midterm\s*election|election\s*fraud|stop\s*the\s*steal|congressional\s*hearing|supreme\s*court\s*(rules?|decides)/i;

function passesEditorialAppropriatenessGate(item: RawNewsItem): boolean {
  const blob = `${item.title}\n${item.snippet || ''}`;
  return !NEGATIVE_HEADLINE_RE.test(blob);
}

/** Usage/concurrency governor for Stage 1 — mirrors newsApiSync.ts's SerpRunUsage pattern. */
export type Stage1Usage = {
  /** Candidates dispatched into Stage 1 (kept as the STAGE1_CANDIDATE_CAP gate/log — NOT the same as total OpenAI calls now that each candidate can cost 1 or 2 calls; see quickPassCalls/fullPassCalls for that). */
  apiCalls: number;
  /** Dropped by the cheap NEGATIVE_HEADLINE_RE keyword pre-filter, before any OpenAI call. */
  editorialGateDropped: number;
  proceededToStage1: number;
  /** Dropped by the Stage 1 model's excludeAsCrimeTragedy judgment (the actual authority), independent of locality verdict. */
  crimeTragedyDropped: number;
  /** Dropped by the Stage 1 model's editorialFit judgment (tone/brand fit, NOT locality or crime/tragedy — a topic can be locally real, non-tragic, and still off-brand). */
  editorialFitDropped: number;
  hardStopped: boolean;
  hardStopReason?: string;
  hardStopAtCount?: number;
  /** Cheap no-search pre-pass calls made — one per candidate that reached Stage 1. */
  quickPassCalls: number;
  /** Of quickPassCalls, how many were accepted outright (high confidence, direct-local/national-skip) — these candidates never made the expensive web_search call. */
  quickPassResolved: number;
  /** Expensive web_search-grounded calls made — one per candidate the quick pass didn't resolve. quickPassResolved + fullPassCalls == proceededToStage1 (minus any candidate whose quick pass itself errored before either count could be attributed — see quick-pass error handling below). */
  fullPassCalls: number;
};

/**
 * Runs Stage 1 (+ Stage 2) for the capped candidate pool in batches of
 * STAGE1_BATCH_SIZE, never dispatching more than STAGE1_CANDIDATE_CAP
 * candidates total for the run (see apiCalls' doc comment — that cap is on
 * candidates, not raw OpenAI calls, now that each candidate costs 1 or 2
 * calls). If the pool somehow exceeds the cap, remaining candidates are
 * marked skipped (not silently dropped) and the run continues with
 * whatever completed — it does not fail the whole run.
 *
 * Before any candidate reaches an OpenAI call, it must pass
 * passesEditorialAppropriatenessGate; failures are logged and skipped here
 * without spending an API call or counting against usage.apiCalls. Every
 * candidate that does pass first gets ONE cheap no-search quick-pass call;
 * only candidates it doesn't resolve with high confidence get the
 * expensive web_search-grounded call — see runStage1QuickPassForCandidate.
 */
async function runStage1Batched(
  candidates: RawNewsItem[]
): Promise<{ kept: TopicDiscoveryResult[]; skipped: SkippedTopic[]; usage: Stage1Usage }> {
  const usage: Stage1Usage = {
    apiCalls: 0,
    editorialGateDropped: 0,
    proceededToStage1: 0,
    crimeTragedyDropped: 0,
    editorialFitDropped: 0,
    hardStopped: false,
    quickPassCalls: 0,
    quickPassResolved: 0,
    fullPassCalls: 0,
  };
  const kept: TopicDiscoveryResult[] = [];
  const skipped: SkippedTopic[] = [];

  const eligible: RawNewsItem[] = [];
  for (const c of candidates) {
    if (!passesEditorialAppropriatenessGate(c)) {
      usage.editorialGateDropped += 1;
      skipped.push({
        title: c.title,
        link: c.link,
        reason: 'editorial-gate: crime/tragedy/national-partisan headline pattern (pre-Stage-1, no API call spent)',
      });
      console.log(`[topic-discovery] SKIP (editorial-gate): "${c.title.slice(0, 90)}"`);
      continue;
    }
    eligible.push(c);
  }
  usage.proceededToStage1 = eligible.length;
  console.log(
    `[topic-discovery] Editorial gate: ${usage.editorialGateDropped} dropped, ${usage.proceededToStage1} proceeded to Stage 1 (of ${candidates.length} candidates).`
  );

  const candidatesForStage1 = eligible;

  let idx = 0;
  while (idx < candidatesForStage1.length) {
    if (usage.apiCalls >= STAGE1_CANDIDATE_CAP) {
      usage.hardStopped = true;
      usage.hardStopAtCount = usage.apiCalls;
      usage.hardStopReason = `STAGE1_CANDIDATE_CAP (${STAGE1_CANDIDATE_CAP}) reached; ${candidatesForStage1.length - idx} candidate(s) not processed.`;
      console.warn(`[topic-discovery] STAGE 1 HARD STOP: ${usage.hardStopReason}`);
      for (const remaining of candidatesForStage1.slice(idx)) {
        skipped.push({
          title: remaining.title,
          link: remaining.link,
          reason: 'not-processed: STAGE1_CANDIDATE_CAP hard stop',
        });
      }
      break;
    }

    const roomLeft = STAGE1_CANDIDATE_CAP - usage.apiCalls;
    const batchSize = Math.min(STAGE1_BATCH_SIZE, roomLeft, candidatesForStage1.length - idx);
    const batch = candidatesForStage1.slice(idx, idx + batchSize);
    idx += batchSize;

    console.log(
      `[topic-discovery] Stage 1: dispatching batch of ${batch.length} (apiCalls so far: ${usage.apiCalls}/${STAGE1_CANDIDATE_CAP})`
    );

    const settled = await Promise.all(
      batch.map(async (item) => {
        usage.apiCalls += 1;
        try {
          // Cheap pre-pass first, always — one no-search call per candidate.
          // A thrown/unparseable quick pass is NOT fatal to the candidate;
          // it just means "no cheap answer available," same as an
          // explicit low-confidence result — either way we fall through
          // to the expensive verified pass below.
          usage.quickPassCalls += 1;
          const quick = await runStage1QuickPassForCandidate(item).catch((e) => {
            console.warn(
              `[topic-discovery] Stage 1 quick-pass error for "${item.title.slice(0, 80)}" (falling through to full pass): ${e instanceof Error ? e.message : e}`
            );
            return null;
          });

          if (quick && quickPassIsHighConfidence(quick)) {
            usage.quickPassResolved += 1;
            console.log(
              `[topic-discovery] Stage 1 quick-pass HIGH CONFIDENCE (${quick.verdict}): "${item.title.slice(0, 90)}" — web_search pass skipped.`
            );
            return { item, verdictResult: quick as Stage1VerdictResult, error: null as string | null };
          }

          usage.fullPassCalls += 1;
          const verdictResult = await runStage1VerdictForCandidate(item);
          return { item, verdictResult, error: null as string | null };
        } catch (e) {
          return {
            item,
            verdictResult: null as Stage1VerdictResult | null,
            error: e instanceof Error ? e.message : String(e),
          };
        }
      })
    );

    for (const r of settled) {
      if (r.error || !r.verdictResult) {
        console.warn(`[topic-discovery] Stage 1 error for "${r.item.title.slice(0, 80)}": ${r.error}`);
        skipped.push({
          title: r.item.title,
          link: r.item.link,
          reason: `stage1-error: ${r.error ?? 'unknown'}`,
        });
        continue;
      }

      const v = r.verdictResult;

      // Crime/tragedy exclusion is checked before, and independent of, the
      // locality verdict — a direct-local, national-reframe, or
      // national-verify-local topic can still be crime/tragedy content and
      // must be excluded the same way a national-skip topic is.
      if (v.excludeAsCrimeTragedy) {
        usage.crimeTragedyDropped += 1;
        skipped.push({
          title: r.item.title,
          link: r.item.link,
          reason: `crime-tragedy: ${v.crimeTragedyReason || '(no reason given)'}`,
        });
        console.log(
          `[topic-discovery] SKIP (crime-tragedy, verdict was ${v.verdict}): "${r.item.title.slice(0, 90)}" — ${v.crimeTragedyReason || '(no reason given)'}`
        );
        continue;
      }

      // Editorial-fit exclusion — separate dimension from locality and
      // crime/tragedy, checked the same way (regardless of verdict): a
      // topic can be locally real, non-tragic, and still tonally wrong
      // for the site.
      if (!v.editorialFit) {
        usage.editorialFitDropped += 1;
        skipped.push({
          title: r.item.title,
          link: r.item.link,
          reason: `editorial-fit: ${v.editorialFitReason || '(no reason given)'}`,
        });
        console.log(
          `[topic-discovery] SKIP (editorial-fit, verdict was ${v.verdict}): "${r.item.title.slice(0, 90)}" — ${v.editorialFitReason || '(no reason given)'}`
        );
        continue;
      }

      // Scoped health-wellness-az locality exception (2026-09-06, Shawn's
      // call): health-wellness is a lifestyle-interest category here, not
      // local news, so national evergreen health/wellness content (a
      // study, a general wellness piece) should NOT be dropped purely for
      // lacking an Arizona connection. The prompt above (see
      // buildStage1ClassificationCriteria) already instructs the model not
      // to return "national-skip" for this reason on health-wellness-az
      // candidates and to self-assign section="health-wellness" instead —
      // this is a belt-and-suspenders backstop for the case the model
      // still returns national-skip anyway (imperfect prompt compliance):
      // the verdict is let through rather than dropped, and section is
      // force-corrected to health-wellness since a national-skip verdict's
      // section is never model-assigned (parseStage1Fields defaults an
      // unassigned section to 'news', which would be wrong here). Every
      // other query class is completely unaffected — national-skip still
      // drops them exactly as before. Crime/tragedy and editorialFit were
      // already fully enforced above, unconditionally, before this point.
      const isHealthWellnessLocalityException =
        v.verdict === 'national-skip' && r.item.queryClass === 'health-wellness-az';

      if (v.verdict === 'national-skip' && !isHealthWellnessLocalityException) {
        skipped.push({
          title: r.item.title,
          link: r.item.link,
          reason: v.skipReason || '(no reason given)',
        });
        console.log(
          `[topic-discovery] SKIP (national-skip): "${r.item.title.slice(0, 90)}" — ${v.skipReason || '(no reason given)'}`
        );
        continue;
      }

      if (isHealthWellnessLocalityException) {
        console.log(
          `[topic-discovery] KEEP override (health-wellness-az locality exception — verdict was national-skip: ${v.skipReason || '(no reason given)'}): "${r.item.title.slice(0, 90)}"`
        );
      }

      const section: SectionSlug = isHealthWellnessLocalityException ? 'health-wellness' : v.section;

      kept.push({
        title: r.item.title,
        snippet: r.item.snippet ?? '',
        link: r.item.link,
        sourceOutlet: r.item.sourceOutlet ?? null,
        publishedDate: r.item.publishedDate ? r.item.publishedDate.toISOString() : null,
        verdict: v.verdict,
        section,
        relevanceScore: v.relevanceScore,
        subjectTag: v.subjectTag,
        specificSubject: v.specificSubject,
        searchSummaries: v.sources,
      });
      console.log(
        `[topic-discovery] KEEP (${v.verdict}, section=${section}, tag=${v.subjectTag}, specificSubject="${v.specificSubject}", score=${v.relevanceScore}): "${r.item.title.slice(0, 90)}"`
      );
    }
  }

  return { kept, skipped, usage };
}

// ---------------------------------------------------------------------------
// Shadow-mode comparison against today's live 5-slot pipeline output
// ---------------------------------------------------------------------------

const ASTRO_STORY_RE = /meteor|eclipse|comet|aurora|stargaz|planet(?:ary)?\s+align|solar\s+flare|supermoon|\blunar\b/i;

type SanityGoogleNewsPostRow = {
  title?: string;
  section?: string;
  originalSourceUrl?: string;
  publishedAt?: string;
};

/** Read-only query against Sanity for comparison purposes only. Never writes/patches/creates. */
async function fetchTodaysGoogleNewsPostsFromSanity(): Promise<SanityGoogleNewsPostRow[]> {
  try {
    const client = getSanityClient();
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const rows = await client.fetch<SanityGoogleNewsPostRow[]>(
      `*[_type == "post" && contentSource == "google_news" && publishedAt >= $start]{ title, section, originalSourceUrl, publishedAt } | order(publishedAt desc)`,
      { start: startOfDay.toISOString() }
    );
    return rows || [];
  } catch (e) {
    console.warn(
      '[topic-discovery] Comparison: failed to read today\'s google_news posts from Sanity (read-only):',
      e instanceof Error ? e.message : e
    );
    return [];
  }
}

export type ComparisonResult = {
  todaysExistingGoogleNewsPosts: SanityGoogleNewsPostRow[];
  missedByOldSlots: {
    title: string;
    link: string;
    queryClass: QueryClass;
    verdict: Stage1Verdict;
    section: SectionSlug;
    relevanceScore: number;
  }[];
  astronomyStyleTest: { hit: boolean; examples: { title: string; link: string }[] };
  sectionMismatchesVsRigidSlot1: {
    title: string;
    link: string;
    assignedSection: SectionSlug;
    oldRigidSlot1SectionWouldHaveBeen: 'news';
  }[];
  cannabis: { survivingCount: number; note: string };
};

async function compareAgainstTodaysSlotOutput(
  pool: RawNewsItem[],
  kept: TopicDiscoveryResult[]
): Promise<ComparisonResult> {
  const poolByLink = new Map(pool.map((it) => [it.link, it]));

  // (a) Stories only findable via the national-with-potential-local-angle class —
  // none of the 5 old slots' fixed query lists target this territory at all, so
  // anything kept from this class is structurally invisible to the old pipeline.
  const missedByOldSlots = kept
    .map((k) => ({ k, raw: poolByLink.get(k.link) }))
    .filter((x): x is { k: TopicDiscoveryResult; raw: RawNewsItem } =>
      x.raw !== undefined && x.raw.queryClass === 'national-with-potential-local-angle'
    )
    .map(({ k, raw }) => ({
      title: k.title,
      link: k.link,
      queryClass: raw.queryClass,
      verdict: k.verdict,
      section: k.section,
      relevanceScore: k.relevanceScore,
    }));

  const astronomyHits = kept.filter(
    (k) => ASTRO_STORY_RE.test(k.title) || ASTRO_STORY_RE.test(k.snippet)
  );

  // (b) Under the old pipeline, anything found via slot-1-style generic local
  // queries always gets section="news" (resolveGoogleNewsPrimaryCategorySlug,
  // slot-1-local case), regardless of actual content. Flag kept topics found via
  // the local-native class whose real content-based section isn't "news".
  const sectionMismatchesVsRigidSlot1 = kept
    .map((k) => ({ k, raw: poolByLink.get(k.link) }))
    .filter((x): x is { k: TopicDiscoveryResult; raw: RawNewsItem } =>
      x.raw !== undefined && x.raw.queryClass === 'local-native' && x.k.section !== 'news'
    )
    .map(({ k }) => ({
      title: k.title,
      link: k.link,
      assignedSection: k.section,
      oldRigidSlot1SectionWouldHaveBeen: 'news' as const,
    }));

  // (c) Old slot-4 (AZ cannabis) went from 270 pooled results to zero published
  // with no diagnosable log trail. This module now has a dedicated cannabis-az
  // Stage 0 query class plus a CANNABIS_RESERVED_SLOTS reserved sub-quota of
  // the capped pool, specifically so cannabis-az doesn't have to win a pure
  // combined-recency race against same-day breaking local/national news (it
  // was confirmed to lose that race entirely despite healthy raw volume).
  // Report both the final kept count and how many cannabis-az candidates made
  // it into the capped pool at all — every cannabis-az topic's Stage 1
  // verdict/skip reason is visible in the run's KEEP/SKIP log lines, so a
  // zero here (if it happens) is diagnosable, unlike old slot-4's collapse.
  const cannabisCount = kept.filter((k) => k.section === 'cannabis').length;
  const cannabisInCappedPool = pool.filter((it) => it.queryClass === 'cannabis-az').length;

  const todaysExistingGoogleNewsPosts = await fetchTodaysGoogleNewsPostsFromSanity();

  return {
    todaysExistingGoogleNewsPosts,
    missedByOldSlots,
    astronomyStyleTest: {
      hit: astronomyHits.length > 0,
      examples: astronomyHits.map((k) => ({ title: k.title, link: k.link })),
    },
    sectionMismatchesVsRigidSlot1,
    cannabis: {
      survivingCount: cannabisCount,
      note:
        cannabisCount > 0
          ? `${cannabisCount} kept topic(s) landed in section=cannabis. ${cannabisInCappedPool} cannabis-az candidate(s) reached the capped pool this run, via the dedicated cannabis-az query lane + ${CANNABIS_RESERVED_SLOTS}-slot reserved quota.`
          : `No cannabis-section topics survived to kept this run. ${cannabisInCappedPool} cannabis-az candidate(s) reached the capped pool (dedicated query lane + ${CANNABIS_RESERVED_SLOTS}-slot reserved quota are both in place as of this build) — check each cannabis-az topic's Stage 1 verdict/skip reason in this run's log to see exactly why, rather than treating this as an unexplained collapse like old slot-4's.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Shadow-mode run
// ---------------------------------------------------------------------------

export type Stage0DedupeCounts = {
  rawCount: number;
  lowValueStubExcludedCount: number;
  exactDedupedCount: number;
  nearDedupedCount: number;
  cappedCount: number;
};

export type ShadowRunResult = {
  kept: TopicDiscoveryResult[];
  skipped: SkippedTopic[];
  nearDuplicateMerges: NearDuplicateMerge[];
  nearDedupedPool: RawNewsItem[];
  dedupeCounts: Stage0DedupeCounts;
  reservedCannabisItems: RawNewsItem[];
  reservedLifestyleItems: RawNewsItem[];
  reservedSportsItems: RawNewsItem[];
  reservedHealthWellnessItems: RawNewsItem[];
  stage0Usage: Stage0Usage;
  stage1Usage: Stage1Usage;
  wallClockMs: number;
  comparison: ComparisonResult;
  outPath: string;
};

function writeShadowLog(payload: unknown): string {
  mkdirSync(SHADOW_OUTPUT_DIR, { recursive: true });
  const filename = `topic-discovery-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  const outPath = join(SHADOW_OUTPUT_DIR, filename);
  writeFileSync(outPath, JSON.stringify(payload, null, 2));
  return outPath;
}

/**
 * Runs Stage 0 → Stage 1/2 against live SerpAPI + OpenAI, logs the full
 * result to a file outside the repo, and returns it. Never publishes to
 * Sanity, never calls syncNewsApiToSanity, never touches the existing
 * 5-slot pipeline.
 */
export async function runTopicDiscoveryShadow(): Promise<ShadowRunResult> {
  if (!config.serpApi.apiKey) {
    throw new Error('SERPAPI_API_KEY is not set');
  }
  if (!config.openai.apiKey) {
    throw new Error('OPENAI_API_KEY is not set (required for Stage 1)');
  }

  resetOpenAiUsageTotals();
  const startedAt = Date.now();
  console.log('[topic-discovery] ========== SHADOW MODE run start ==========');

  const {
    pool,
    rawCount,
    exactDedupedCount,
    nearDedupedCount,
    nearDedupedPool,
    nearDuplicateMerges,
    lowValueStubExcludedCount,
    reservedCannabisItems,
    reservedLifestyleItems,
    reservedSportsItems,
    reservedHealthWellnessItems,
    usage: stage0Usage,
  } = await runStage0Discovery();
  const { kept, skipped, usage: stage1Usage } = await runStage1Batched(pool);

  const wallClockMs = Date.now() - startedAt;

  const dedupeCounts: Stage0DedupeCounts = {
    rawCount,
    lowValueStubExcludedCount,
    exactDedupedCount,
    nearDedupedCount,
    cappedCount: pool.length,
  };

  console.log(
    `[topic-discovery] Dedupe pipeline: raw=${dedupeCounts.rawCount} → stub-excluded=${dedupeCounts.lowValueStubExcludedCount} → exact-dedupe=${dedupeCounts.exactDedupedCount} → near-dedupe=${dedupeCounts.nearDedupedCount} (${nearDuplicateMerges.length} merged) → capped=${dedupeCounts.cappedCount}`
  );
  console.log(
    `[topic-discovery] Cannabis reserved quota filled: ${reservedCannabisItems.length}/${CANNABIS_RESERVED_SLOTS} — ${reservedCannabisItems.map((it) => `"${it.title.slice(0, 60)}"`).join(', ') || '(none)'}`
  );
  console.log(
    `[topic-discovery] Lifestyle reserved quota filled: ${reservedLifestyleItems.length}/${LIFESTYLE_RESERVED_SLOTS} — ${reservedLifestyleItems.map((it) => `"${it.title.slice(0, 60)}"`).join(', ') || '(none)'}`
  );
  console.log(
    `[topic-discovery] Sports reserved quota filled: ${reservedSportsItems.length}/${SPORTS_RESERVED_SLOTS} — ${reservedSportsItems.map((it) => `"${it.title.slice(0, 60)}"`).join(', ') || '(none)'}`
  );
  console.log(
    `[topic-discovery] Health-wellness reserved quota filled: ${reservedHealthWellnessItems.length}/${HEALTH_WELLNESS_RESERVED_SLOTS} — ${reservedHealthWellnessItems.map((it) => `"${it.title.slice(0, 60)}"`).join(', ') || '(none)'}`
  );
  console.log(
    `[topic-discovery] Editorial gate (keyword pre-filter): ${stage1Usage.editorialGateDropped} dropped before Stage 1, ${stage1Usage.proceededToStage1} proceeded to Stage 1 (of ${pool.length} capped candidates).`
  );
  console.log(
    `[topic-discovery] Crime/tragedy exclusion (Stage 1 model judgment): ${stage1Usage.crimeTragedyDropped} dropped.`
  );
  console.log(
    `[topic-discovery] Editorial-fit exclusion (Stage 1 model judgment, tone-fit not locality): ${stage1Usage.editorialFitDropped} dropped.`
  );
  console.log(
    `[topic-discovery] Stage 1 done: ${stage1Usage.apiCalls} candidate(s) processed — ${stage1Usage.quickPassCalls} quick-pass call(s) (${stage1Usage.quickPassResolved} resolved without search), ${stage1Usage.fullPassCalls} full web_search-pass call(s), ${stage1Usage.quickPassCalls + stage1Usage.fullPassCalls} OpenAI call(s) total, hardStopped=${stage1Usage.hardStopped}${
      stage1Usage.hardStopReason ? ` (${stage1Usage.hardStopReason})` : ''
    }`
  );
  const openAiUsage = getOpenAiUsageTotals();
  console.log(
    `[topic-discovery] OpenAI token usage — quick-pass: ${openAiUsage.quickPass.calls} call(s), ${openAiUsage.quickPass.inputTokens} input + ${openAiUsage.quickPass.outputTokens} output tokens; full web_search-pass: ${openAiUsage.fullPass.calls} call(s), ${openAiUsage.fullPass.inputTokens} input + ${openAiUsage.fullPass.outputTokens} output tokens.`
  );
  console.log(`[topic-discovery] kept=${kept.length}, skipped=${skipped.length}`);
  console.log(`[topic-discovery] wall-clock: ${(wallClockMs / 1000).toFixed(1)}s`);

  const comparison = await compareAgainstTodaysSlotOutput(pool, kept);

  const outPath = writeShadowLog({
    generatedAt: new Date().toISOString(),
    wallClockMs,
    stage0: {
      queries: STAGE0_QUERIES.length,
      serpApiCalls: stage0Usage.apiCalls,
      serpApiErrors: stage0Usage.errors,
      serpApiErrorSample: stage0Usage.errorSample,
      rawResults: dedupeCounts.rawCount,
      lowValueStubExcludedCount: dedupeCounts.lowValueStubExcludedCount,
      lowValueStubDomains: [...LOW_VALUE_STUB_DOMAINS],
      exactDedupedResults: dedupeCounts.exactDedupedCount,
      nearDedupedResults: dedupeCounts.nearDedupedCount,
      // Full pre-cap pool — the ~260-item set the STAGE1_CANDIDATE_CAP recency
      // cut is applied to. Persisted in full (not just a sample) so a future
      // investigation can search it directly, rather than only ever seeing
      // the post-cap 20 the way today's investigation was limited to.
      nearDedupedPool: nearDedupedPool.map((it) => ({
        title: it.title,
        link: it.link,
        queryClass: it.queryClass,
        sourceOutlet: it.sourceOutlet ?? null,
        publishedDate: it.publishedDate ? it.publishedDate.toISOString() : null,
        // OBSERVE-ONLY (see flagPossibleNearDupes) — never merged, just flagged for review.
        possibleNearDupe: it.possibleNearDupe ?? false,
        possibleNearDupeReason: it.possibleNearDupeReason ?? null,
      })),
      nearDuplicateMerges,
      cappedPoolSize: dedupeCounts.cappedCount,
      cap: STAGE1_CANDIDATE_CAP,
      cannabisReservedSlots: CANNABIS_RESERVED_SLOTS,
      reservedCannabisItems: reservedCannabisItems.map((it) => ({ title: it.title, link: it.link })),
      lifestyleReservedSlots: LIFESTYLE_RESERVED_SLOTS,
      reservedLifestyleItems: reservedLifestyleItems.map((it) => ({ title: it.title, link: it.link })),
      sportsReservedSlots: SPORTS_RESERVED_SLOTS,
      reservedSportsItems: reservedSportsItems.map((it) => ({ title: it.title, link: it.link })),
      healthWellnessReservedSlots: HEALTH_WELLNESS_RESERVED_SLOTS,
      reservedHealthWellnessItems: reservedHealthWellnessItems.map((it) => ({ title: it.title, link: it.link })),
    },
    stage1: stage1Usage,
    kept,
    skipped,
    comparison,
  });
  console.log(`[topic-discovery] ========== SHADOW MODE run end — log: ${outPath} ==========`);

  return {
    kept,
    skipped,
    nearDuplicateMerges,
    nearDedupedPool,
    dedupeCounts,
    reservedCannabisItems,
    reservedLifestyleItems,
    reservedSportsItems,
    reservedHealthWellnessItems,
    stage0Usage,
    stage1Usage,
    wallClockMs,
    comparison,
    outPath,
  };
}

if (require.main === module) {
  runTopicDiscoveryShadow()
    .then((result) => {
      console.log('\n\n########## SHADOW MODE SUMMARY ##########');
      console.log(`Stage 0 SerpAPI calls: ${result.stage0Usage.apiCalls}, errors: ${result.stage0Usage.errors}`);
      console.log(
        `Dedupe pipeline: raw=${result.dedupeCounts.rawCount} → stub-excluded=${result.dedupeCounts.lowValueStubExcludedCount} → exact-dedupe=${result.dedupeCounts.exactDedupedCount} → near-dedupe=${result.dedupeCounts.nearDedupedCount} (${result.nearDuplicateMerges.length} merged) → capped=${result.dedupeCounts.cappedCount}`
      );
      console.log(
        `Editorial gate (keyword pre-filter): ${result.stage1Usage.editorialGateDropped} dropped, ${result.stage1Usage.proceededToStage1} proceeded to Stage 1`
      );
      console.log(
        `Crime/tragedy exclusion (Stage 1 model judgment): ${result.stage1Usage.crimeTragedyDropped} dropped`
      );
      console.log(
        `Editorial-fit exclusion (Stage 1 model judgment, tone-fit not locality): ${result.stage1Usage.editorialFitDropped} dropped`
      );
      console.log(
        `Stage 1 candidates: ${result.stage1Usage.apiCalls} (cap=${STAGE1_CANDIDATE_CAP}, hardStopped=${result.stage1Usage.hardStopped}${
          result.stage1Usage.hardStopReason ? `, reason=${result.stage1Usage.hardStopReason}` : ''
        })`
      );
      console.log(
        `Stage 1 OpenAI calls: ${result.stage1Usage.quickPassCalls} quick-pass + ${result.stage1Usage.fullPassCalls} full web_search-pass = ${result.stage1Usage.quickPassCalls + result.stage1Usage.fullPassCalls} total (${result.stage1Usage.quickPassResolved}/${result.stage1Usage.quickPassCalls} quick-pass calls resolved without search)`
      );
      console.log(`Wall-clock: ${(result.wallClockMs / 1000).toFixed(1)}s`);
      console.log(`Kept: ${result.kept.length}, Skipped: ${result.skipped.length}`);
      console.log(`Output log: ${result.outPath}`);
      console.log(
        `\nCannabis reserved quota: ${result.reservedCannabisItems.length}/${CANNABIS_RESERVED_SLOTS} filled`
      );
      console.log(
        JSON.stringify(
          result.reservedCannabisItems.map((it) => ({ title: it.title, link: it.link })),
          null,
          2
        )
      );
      console.log(
        `\nLifestyle reserved quota: ${result.reservedLifestyleItems.length}/${LIFESTYLE_RESERVED_SLOTS} filled`
      );
      console.log(
        JSON.stringify(
          result.reservedLifestyleItems.map((it) => ({ title: it.title, link: it.link })),
          null,
          2
        )
      );
      console.log(
        `\nSports reserved quota: ${result.reservedSportsItems.length}/${SPORTS_RESERVED_SLOTS} filled`
      );
      console.log(
        JSON.stringify(
          result.reservedSportsItems.map((it) => ({ title: it.title, link: it.link })),
          null,
          2
        )
      );
      console.log(
        `\nLow-value schedule-stub sources excluded before dedupe: ${result.dedupeCounts.lowValueStubExcludedCount}`
      );
      console.log('\n--- Near-duplicates merged (Stage 0, pre-cap) ---');
      console.log(JSON.stringify(result.nearDuplicateMerges, null, 2));
      console.log('\n--- (a) Topics only findable via national-with-potential-local-angle class ---');
      console.log(JSON.stringify(result.comparison.missedByOldSlots, null, 2));
      console.log('\n--- Astronomy/celestial-event test (solar-eclipse-shaped story check) ---');
      console.log(JSON.stringify(result.comparison.astronomyStyleTest, null, 2));
      console.log('\n--- (b) Section assignments that would differ from old rigid slot-1 logic ---');
      console.log(JSON.stringify(result.comparison.sectionMismatchesVsRigidSlot1, null, 2));
      console.log('\n--- (c) Cannabis content surviving this module\'s filters ---');
      console.log(JSON.stringify(result.comparison.cannabis, null, 2));
      console.log('\n--- Today\'s existing google_news Sanity posts (old pipeline, read-only) ---');
      console.log(JSON.stringify(result.comparison.todaysExistingGoogleNewsPosts, null, 2));
    })
    .catch((err) => {
      console.error('[topic-discovery] Fatal:', err);
      process.exit(1);
    });
}
