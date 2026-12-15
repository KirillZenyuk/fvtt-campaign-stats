# Campaign Stats

A Foundry VTT V14 module for collecting and reviewing campaign statistics.

The first implementation target is DnD5e with Midi-QOL as the preferred combat data source. The module will focus on applied damage, healing, attacks, crits, item/spell usage, combat summaries, actor views, global views, and a dedicated GM view.

## Installation and updates

After the first successful GitHub release, open **Add-on Modules → Install Module** in Foundry Setup and paste this [manifest URL](https://github.com/KirillZenyuk/fvtt-campaign-stats/releases/latest/download/module.json).

```text
https://github.com/KirillZenyuk/fvtt-campaign-stats/releases/latest/download/module.json
```

Foundry uses the same URL when you select **Update** or **Update All**. The manifest and ZIP must be accessible to the Foundry server without a GitHub login.

Each push to `main` runs the tests. To publish an update, increase `version` in `package.json` before pushing. For a new version, the workflow creates a matching Git tag and publishes `module.json` and `module.zip`. The release manifest copies the package version and points to the ZIP for that exact tag. Pushes with a version that has already been published skip publication.

## Development

Install or symlink this repository into your Foundry user data modules directory:

```text
Data/modules/fvtt-campaign-stats
```

Then enable **Campaign Stats** in the world module settings.

The dashboard shell is available as a dedicated sidebar tab. It is also available from the browser console:

```js
game.modules.get("fvtt-campaign-stats").api.openDashboard()
```

## Current implementation

- Normalized attack, damage, healing, item-use, and combat start/end/round/turn events, with stable deduplication ids.
- Actor/token UUIDs and snapshots of party membership, token disposition, and native DnD5e summon attribution.
- One active GM owns storage writes; other clients can forward event observations through the module socket.
- World compendium storage, indexed by chunk metadata. New event payloads are limited to 500 events or 256 KiB per chunk, with a 32 KiB limit per event.
- Migration of the original daily chunks without changing their event bodies. Newer, unsupported schemas are refused.
- Unlimited retention, diagnostics, GM confirmation before clearing history, and player access controls for the UI shell.
- Midi-QOL applied damage/healing collection and a Global party table, with live refresh and optional player access to filtered totals. Damage-card Undo/Apply cycles update the totals without deleting raw history.
- Completed Midi-QOL workflows record item/spell uses and final attack rolls, hit/miss outcomes, crits, and fumbles. Global includes attack accuracy, per-character attack totals, item use counts, and favorite attacks/spells.
- Foundry combat lifecycle collection works independently of Midi-QOL. Combat View selects saved encounters and shows observed rounds/turn positions, start/end timestamps, elapsed minutes, and the party's scoped totals. Deleting the combat document preserves its saved statistics.
- With Midi-QOL inactive, the active GM records native D&D5e attack and activity usage cards from chat. This fallback shares the existing storage and statistics views.
- Actor View selects a historical party character and switches between Character, Summons, and Together. All modes show campaign totals, attacks/item uses, favorites, rankings, and combat participation with scoped counters and links to Combat View. Deleted actors and fully undone activity remain selectable until history is cleared.
- GM View provides local private campaign/combat summaries: damage and healing by disposition and participant group, hostile ability rankings, party harm/recovery, and damage per observed round. Only the active GM can load these summaries; they are excluded from the public socket protocol.
- Global, Combat, and Actor include item/spell total damage, damage per recorded use, and efficiency rankings. Efficiency uses known non-critical raw maxima and the configured minimum of measured completed uses; coverage is shown alongside the item rows.
- An active-GM **GM tools** panel exports raw events or all aggregates to JSON, clears history with confirmation, and inspects storage counts, payload size, versions, collector status, and the last saved event.
- Clickable column headings sort public statistics, Actor combat history, and private GM tables independently, with direction indicators and keyboard-accessible controls.

**Current slice:** enable collection and Midi-QOL integration, complete an item workflow or apply damage/healing, then open **Global**, select an encounter in **Combat**, or choose a character in **Actor**. With Midi-QOL inactive, native attack and activity usage cards also contribute statistics. Actor can show the character's own contribution, linked summons, or both together. The active GM can also use **GM View** for private summaries and **GM tools** for export, reset, and diagnostics. Tables show attacks and item uses alongside actual HP plus temporary HP lost and actual HP restored, excluding overkill/overhealing. Undo on a new damage/healing card removes that HP application from totals; Apply records a new application once. Players can see any recorded party character when `allowPlayerView` is enabled. Broader formula coverage remains upcoming work. Combat lifecycle works without Midi.

Native chat fallback observes new committed D&D5e `attack` and `usage` messages on the active GM. Each usage card counts once, including spells with no rolls; associated attack cards count their individual evaluated d20 rolls without adding uses. Source/item/activity references and the current combat position are retained. Kept d20 results and native critical/fumble flags are recorded; missing flags, targets, and hit outcomes stay unknown. Cards are deduplicated by message/roll identity. This follows [Foundry's document creation hook](https://foundryvtt.com/api/v14/functions/hookEvents.createDocument.html) and [D&D5e's chat associations](https://github.com/foundryvtt/dnd5e/blob/6.1.x/module/documents/chat-message.mjs).

Fallback is paused whenever Midi-QOL is active, even if `collectFromMidiQol` is off; tagged Midi cards are also skipped. It does not read old chat history, process card edits/rerolls/deletions, or infer hits, applied damage/healing, maxima, or spell slot level. Standalone attack cards do not prove an item activation. Generic `/r`, checks, saves, old untyped cards, and messages whose content is unavailable to the active GM are skipped. Collection pauses without an active GM and does not replay skipped cards. Zero HP counters mean no recorded HP application. Diagnostics reports this collector as `foundryChat`; the dashboard explains its coverage when Midi is inactive. Live validation remains deferred.

Click a statistics column heading to sort and click again to reverse. A newly selected numeric column starts descending, names start ascending, and the arrow shows the current direction. Accuracy, average damage, efficiency, and coverage use raw numeric values; unknown values and efficiency below the minimum-use threshold stay last in either direction. Equal values retain their original order. Each view/table remembers its own selection while the dashboard instance exists, including live refreshes and character/combat changes; reloading the page resets it. Sorting changes presentation only: stored events, API aggregates, favorites, rankings, and exports keep their original ordering and values. Metric-leader summaries and diagnostic collector statuses keep their fixed layout.

**GM tools** applies to the entire campaign, independently of the selected dashboard view. Both JSON exports include private data and are available only on the active GM client. Raw export preserves saved events, ids, Undo references, and legacy fields; aggregate export rebuilds Global, Combat, Actor, and GM results from one history read with the captured configuration. Exports include a format version, export time, world/module identity, schema/software versions, and source event count. Downloads use Foundry's [local file helper](https://foundryvtt.com/api/v14/functions/foundry.utils.saveDataToFile.html). The UI reports that a download was requested; the browser controls saving. Exports assemble the complete history in memory. Import/restore and streaming export are not implemented.

Diagnostics loads one payload chunk selected by the latest event timestamp. Payload size excludes Foundry document/index overhead. Raw last-event details are visible only in the expanded active-GM panel; opening public statistics does not load this inspection. Buttons stay disabled during an operation, cancellation leaves history intact, and failed downloads can be retried. Clearing invalidates all summary caches even when a deletion attempt fails. Settings remain configuration-only.

Item rankings are per character and item UUID, with separate spell leaders. Total damage includes all active attributed applied damage. Average damage divides by recorded completed uses, including misses/non-damaging uses; it stays unknown if any in-scope damage workflow cannot be matched to a use. Efficiency is the sum of applied damage from known-maximum observations divided by their summed non-critical raw maxima, before saves/resistance/vulnerability and HP caps. Unknown maxima are excluded from both sides of the ratio. Critical damage only increases the numerator, so efficiency can exceed 100%. Only distinct completed uses with at least one known maximum count toward `minimumUsesForEfficiency` (default 3); several AoE targets are one use. Changing this setting refreshes all three public scopes without changing saved events.

Maximum collection supports ordinary dice and finite numeric constants with signed sums/differences, nested parentheses, multiplication by a constant expression, and division by a non-zero constant expression. Operator precedence and both range endpoints are respected: `2 * (1d6 + 3)` has maximum 18, while `10 - (1d6 + 2)` has maximum 7. Products of two random expressions, random divisors, powers, math functions, pools, modified dice, and unsafe/unbounded expressions remain unknown. Native pre-critical configuration supplies a numeric bound; a formula digest after configuration detects later formula changes. Evaluated non-critical source rolls are reparsed from their original formula instead of treating simplified rolled totals as maxima. Parsing never evaluates dice. The chosen Midi damage selector must match all relevant base/bonus/other roll totals for that target. Mixed healing/temp HP, missing metadata, changed formulas, or unmatched roll buckets stay unknown. Only numeric maxima enter event history. The item table shows known-max / recorded-damage observation coverage. These statistics describe measured applications: absent applications and unchanged HP do not generate inferred damage records, so efficiency is not a full-cast utilization measure when that history is missing. Old records are not rewritten to manufacture maxima or uses.

GM View separates friendly/hostile/neutral/unknown disposition from Party/Summons/Other membership; missing source references have an Unattributed group. Friendly NPCs and hostile party characters retain both classifications. Hostile abilities are grouped by item UUID and ranked by applied damage to the party, then total damage; uses count completed workflows and applications count individual HP changes. Party rows rank damage application frequency and combine base-actor token copies. Healing means actual HP restored, rather than an inferred amount required. Combat pressure is descriptive: selected combats show party damage per distinct observed round; no CR/XP difficulty rating is inferred. NPCs do not receive character profiles. Per-summoner contributions are available in Actor; GM-side grouping continues to use each event's original references.

The private GM endpoint reads local GM storage with authority checks before and after awaited reads, and uses a separate cache from public party summaries. A second GM sees an active-GM notice in GM View; other client scopes retain their existing public-summary permissions. Private GM summaries are not broadcast, even when player viewing is enabled.

Actor profiles use saved party membership and base actor UUIDs, so multiple unlinked copies of the same character share a profile and identical display names do not merge different actors. The latest recorded party reference supplies the profile name, without looking up live actors. NPCs and summons do not receive party profiles. Character mode retains direct counters; Summons credits linked creatures' actions and received effects to the selected owner; Together includes both. Combined totals are rebuilt from unique events, so an owner healing a summon contributes one application while retaining both outgoing and received HP counters. Attacks keep original source/roll identities, and items keep their UUIDs and measurement thresholds. The selected mode and table sorting survive refreshes and character/view changes until page reload.

Summon credit uses each event's saved summoner UUID, matched to a character recorded as Party anywhere in the history, including recorded synthetic/base actor aliases. A later party reference may make an older saved summon link resolvable. Unknown or ambiguous owners, manual/unrecognized summons, and nested summon chains are not guessed. Changing a summoner on later events does not move earlier contributions. Fully undone summon encounters stay in personal history; permitted players can open known party-summon encounters through Combat View. Out-of-combat activity creates no combat-history row. Global and Combat retain direct character totals, and **View combat** opens that party-wide view. Existing storage is not rewritten; JSON aggregate exports include all three personal modes and per-combat summon/combined counters.

Combat View counts distinct recorded round numbers and round/turn positions, so rewinding and revisiting a position does not inflate those counts. Collection starting mid-combat does not invent a start time or unseen turns. Elapsed time is wall-clock time between an observed start and end, including pauses; it stays unknown if either boundary is missing or the same Combat document has multiple recorded runs after reset/restart. Reset/restart shares one saved encounter entry per Combat UUID. The active GM can inspect encounters with no party activity; socket viewers receive only encounters with recorded party activity and party aggregates, without enemy identities or abilities.

One completed workflow counts as one item use, including non-damaging spells and multi-target casts. Spell uses are a subset of item uses. An attack counts once per final roll; hits/misses count per target. Native critical/fumble flags are retained, so modified critical thresholds work. Accuracy excludes unknown outcomes when Midi hit checking is disabled/unavailable or no target is selected. Favorites are ranked separately for each character's item: attack roll count for attacks, use count for spells. Earlier rerolls and aborted workflows are not recorded. Damage-card Undo does not remove the completed item's use or attack roll.

Undo support covers tagged damage/healing cards created with this collector version. Old records remain readable; cards without application identities and the separate full-workflow Undo app are not corrected automatically. Granting temporary HP is not ordinary healing. Damage-card multiplier actions that drop the tagged context remain outside this collector's scope.

The HP collector uses `midi-qol.preTargetDamageApplication` to attach source/item context and `dnd5e.preApplyDamage` to sample HP before application. It observes the result through `updateActor` for Midi 14.7's direct HP updates and through `dnd5e.applyDamage` for the paired damage hooks. The workflow collector uses `midi-qol.RollComplete` for uses and final attacks. Unattributed/manual HP edits are not collected. The integration follows the [Midi-QOL v14 workflow](https://gitlab.com/tposney/midi-qol/-/blob/v14/src/module/Workflow.ts) and [damage application code](https://gitlab.com/tposney/midi-qol/-/blob/v14/src/module/GMAction.ts).

Maximum capture follows D&D5e's [roll configuration lifecycle](https://github.com/foundryvtt/dnd5e/blob/6.1.x/module/dice/basic-roll.mjs) and [critical damage construction](https://github.com/foundryvtt/dnd5e/blob/6.1.x/module/dice/damage-roll.mjs), using `dnd5e.postBuildDamageRollConfig` and `dnd5e.postDamageRollConfiguration`. Expression analysis uses Foundry V14's [Roll terms and original formula](https://foundryvtt.com/api/v14/classes/foundry.dice.Roll.html) and [parenthetical terms](https://foundryvtt.com/api/v14/classes/foundry.dice.terms.ParentheticalTerm.html). Integrations that omit these hooks can leave critical maxima unknown. See the [verification results](docs/event-storage.md#verification) for the tested Foundry and Midi versions.

No build step or runtime dependencies are required. Run the automated checks with Node.js 22 or later:

```shell
npm test
```

Inspect the collection channel, active writer, storage counts, payload size, and installed versions:

```js
game.modules.get("fvtt-campaign-stats").api.getDiagnostics()
```

Read the selected combat's metadata and party summary (omit the UUID for the most recently recorded encounter):

```js
await game.modules.get("fvtt-campaign-stats").api.getCombatSummary("Combat.exampleId")
```

Read a historical character's campaign summary and combat participation (use its base Actor UUID; omit it to select the first recorded name alphabetically):

```js
await game.modules.get("fvtt-campaign-stats").api.getActorSummary("Actor.exampleId")
```

On the active GM, read the private whole-campaign summary or pass a Combat UUID for one encounter:

```js
await game.modules.get("fvtt-campaign-stats").api.getGmSummary()
```

The same tools are available to the active GM from the console:

```js
const api = game.modules.get("fvtt-campaign-stats").api
await api.maintenance.exportRawEvents()
await api.maintenance.exportAggregates()
await api.maintenance.inspect()
await api.maintenance.clearEvents() // Confirmation dialog; storage.clearEvents remains an alias.
```

See [the development plan](docs/development-plan.md) for the agreed behavior and [the event/storage contract](docs/event-storage.md) for API examples and verification steps.
