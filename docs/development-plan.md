# Campaign Stats development plan

This file preserves the recovered plan and the decisions agreed with the user.

## Target

Foundry VTT V14, current compatible DnD5e and Midi-QOL versions. Record actual installed versions in diagnostics rather than treating “latest” as a fixed API version. Midi-QOL is the preferred combat source; the module must also work with it disabled.

## Product rules

- Dedicated sidebar entry and dashboard window; module settings contain configuration.
- Global, Combat, Actor, and GM View scopes. Summary tiles and compact sortable tables, Modesto/Signika, Foundry-like styling, no large chart dependency for MVP.
- When player viewing is enabled, players can see the whole party. GM summaries, raw history, export, and reset tools remain GM-only. Public party totals reach players through the module socket.
- Store all raw events indefinitely. No automatic pruning. Clearing requires GM confirmation.
- Only the active GM writes. Other clients may report normalized observations over the module socket. Without a GM, skip events with a debug message; no replay buffer in MVP.
- Keep configuration/schema version and optional cached summaries in world settings. Keep the event log in world compendium JournalEntry flags. IndexedDB is not authoritative.
- Use a storage adapter contract. CompendiumChunkStorageAdapter is the MVP backend; ExternalSqliteStorageAdapter is a future option, not an implemented backend.

## Participants

Track profile membership independently from combat side. Assigned player characters and player-owned character actors belong to Party. Other NPCs remain Other, even when a player owns them. Recognized native summons have their own Summon group and a summoner actor UUID.

Determine side from token disposition: friendly -> ally, hostile -> enemy, neutral -> neutral, secret/unknown -> unknown. Without a token, use prototype disposition. Token linkage is not a membership criterion. Save actor UUID, base actor UUID, and token UUID separately; unlinked copies must remain distinguishable.

Snapshot names, player ids, group, side, and summoner on each event so changing ownership/disposition or deleting a token does not rewrite history. Resolve native DnD5e summon origin items where possible; unknown/manual summons stay Other. Actor now shows direct and summon contributions separately, with a combined total recomputed from unique events. Saved summoner UUIDs must match a historically recorded party character or an unambiguous recorded synthetic/base alias. Unknown owners and nested summon chains are excluded from personal attribution, without creating NPC profiles. Global/Combat and private GM group totals retain their existing direct classifications.

## Collection and metrics

Midi-QOL: attack rolls, hits/misses, crits/fumbles, applied damage/healing, item/spell uses, and source/target links. Do not retain damage by type. Observe completed HP application, not merely workflow completion. Hook contracts must be checked against the installed versions.

Foundry fallback: native D&D5e attack/usage chat cards and combat lifecycle (start/end, rounds, turns, combat UUID/name/timestamps). Only the active GM observes new committed chat cards, with stable message/roll identities; no history backfill or edit/reroll reconciliation. Native hit results and applied HP are not inferred. Checks, saves, generic rolls, and old untyped cards are outside the current normalized model. Fallback pauses whenever Midi-QOL is active, including with its collection setting off, and skips Midi-tagged cards. HP delta fallback can be diagnostic/secondary, not the main source of attributed damage.

Normalized event types: attack, damage, healing, itemUse, combatStart, combatEnd, combatRound, combatTurn. Combat references also retain round/turn snapshots for attributed actions. Lifecycle collection observes committed create/update/delete Combat hooks on the active GM, independently of Midi. Reset to round zero records an end; switching the active tracker does not. Starting collection or reloading mid-combat never synthesizes a start timestamp. Each Combat UUID has one history entry even after reset/restart; observed position counts exclude revisits. Elapsed wall-clock time is shown only for a single observed start/end pair.

- Damage dealt/taken: actual HP plus temporary HP removed, capped at the actual loss; exclude overkill.
- Healing done/received: actual restored HP; exclude overhealing. Granting temporary HP is not ordinary healing.
- Damage efficiency: sum of applied damage / sum of non-critical maximum possible damage across affected targets. Critical damage increases the numerator only; efficiency can exceed 100%.
- One AoE cast counts as one item/spell use, even when it emits several target damage events.
- Completed workflows contribute one item use and the final attack roll. Hits/misses count per target; rolls/crits/fumbles count once even with multiple targets. Accuracy excludes unknown outcomes when hit checking is disabled/unavailable or no target is selected. Earlier rerolls and aborted workflows are skipped. Damage-card Undo affects HP applications, not completed uses/rolls.
- Keep an unknown maximum as null and exclude it from efficiency calculations; do not guess a denominator.
- Rank favorite attacks/spells by use count; also show total damage, average damage, and efficiency. Default minimum use count for efficiency rankings is 3.

Aggregate globally, by combat, actor, and item/spell. GM View describes opposing sides, dangerous abilities, party damage received, healing required, and combat difficulty. It does not create full NPC profiles. Day/session UI is deferred.

## Milestones

1. Completed: initial manifest, settings, sidebar, and dashboard shell.
2. Completed in code: normalized events and actor references; bounded indexed compendium chunks; schema migration; serial writes; active GM channel; diagnostics; UI permissions and navigation. Automated tests cover these with Foundry API stubs.
3. Applied damage and healing implemented: actual HP/temp HP loss or restored HP -> stored event -> Global/Combat/Actor. Tagged damage/healing card Undo/Apply is handled with append-only reversal references, including after GM handoff/reload. Does not collect manual HP edits or unattached/old damage cards, or correct the separate full-workflow Undo app. Completed-workflow attacks/uses, Foundry combat lifecycle, and conservative non-critical maximum capture are implemented. Efficiency supports ordinary dice/constant sums and differences, nested parentheses, and constant multiplication/division with correct precedence and signed ranges. Evaluated non-critical rolls are reparsed from original formulas without evaluating dice. Unsupported/random scaling, modified dice, opaque terms, unsafe expressions, and mismatched source rolls stay unknown. Native D&D5e chat fallback records attack rolls and one use per activity usage card with Midi-QOL inactive, including non-damaging spells. Its diagnostics and coverage hint are integrated; automated checks cover deduplication, authority changes, Midi isolation, batch limits, and write recovery.
4. All four views are implemented in code. Global, Combat, and Actor share direct party damage/healing, attacks, accuracy, uses, favorites, and item/spell total-damage, damage-per-use, and efficiency rankings. Average damage requires uses matching all observed damage workflows; efficiency excludes unknown maxima and requires the configured minimum of distinct completed uses with known samples. Coverage is visible and native unchanged-HP/missing applications are not inferred. Combat retains observed lifecycle metadata; Actor retains historical membership and per-character combat participation. Actor also has Character/Summons/Together modes for totals, items/rankings, and combat history. Combined applications are counted once, including owner/summon interactions; source-specific roll/use identities and global Undo references are preserved. Recognized party-summon encounters become visible in the public combat catalog. GM View adds private disposition/group totals, hostile abilities, party harm/recovery, and observed-round pressure. It creates no NPC profiles or inferred CR/XP rating and is read locally by the active GM. Statistics tables and Actor combat history have sortable columns with separate in-memory state per view/table through refreshes and scope changes. Personal contribution mode persists across actor/view changes without affecting Global/Combat direct totals, storage, or GM-side classification. Aggregate exports include all three modes. Broader formula/measurement coverage remains future work.
5. Completed in code: active-GM dashboard tools export raw events and all four aggregate scopes as versioned JSON, clear history through the existing GM confirmation, and inspect counts, payload size, versions, collector status, and one latest-event chunk. Exports rebuild from one raw history read; downloads and inspection stay local with authority checks around awaited reads. Failed/cancelled actions preserve or refresh state appropriately; duplicate UI actions are blocked while busy. Browser saving and visual rendering remain part of live verification. Import/restore and streaming exports are deferred.
6. Live verification: manifest and sidebar on Foundry V14; GM/player and multiple-GM sessions; Midi-QOL enabled/disabled; attack, miss, crit, applied damage, healing, and a multi-target spell; table header clicks/keyboard navigation and sort retention during refreshes and scope changes. This has not been performed in a running Foundry world.
