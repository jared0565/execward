# Risk register: the log of re-scores

Task G.3. The PRD's Governance section asks for the threat table to be re-scored every
month and after any incident. Each re-score gets one entry here, newest first. The
scores themselves live in `docs/decisions/0.1.10-threat-scores.md` and the PRD.

An entry says: the date, why it was done (monthly, incident or gate), what changed,
who decided, and when the next one is due.

| Date | Why | What changed | Who decided | Record |
|---|---|---|---|---|
| 2026-12-20 | December's monthly re-score | **One score changed: row 19, forced pauses, from Low, Low to Medium, Medium.** One refused call now closes every project to the caller until the owner acts, and it happened once by a test mistake. The other 18 scores stay. Four events since the last re-score are set out in the record; none was an attack | Proposed by Claude. Signed off by the project owner on 2026-12-20 ("Accept the re-score"), shown the one change and its reason, not the table row by row | `docs/decisions/G.3-threat-rescore-2026-12.md` |
| 2026-11-26 | Before Gate 2. Also counts as November's monthly re-score | No score changed. Two reviews by another model family have now found 20 gaps between them, all acted on; the scores assume controls that hold | Proposed by Claude. The project owner told Claude to carry on without waiting for approval and has not read the scores row by row | `docs/decisions/2.3.3-threat-rescore.md` |
| 2026-11-22 | First scoring | All 19 rows scored | Proposed by Claude, signed off by the project owner | `docs/decisions/0.1.10-threat-scores.md` |

**Next re-score due by 2027-01-26**, or sooner after any incident, and again before the
first tool that writes is switched on.

## Incidents

No security incident is recorded up to 2026-12-20. The drill of 2026-11-24 was a
rehearsal, not an incident.

Four events between 2026-11-26 and 2026-12-20 were looked at in December's re-score and
are set out in its record. None was an attack:

- 2026-11-29: a working session's own test call was refused on production and paused a
  project. The queue item it raised was still open on 2026-12-20.
- 2026-11-23 to 2026-11-30: GitHub ran the paid sandbox tests by itself, 238 times, with
  nobody asked.
- 2026-12-07 to 2026-12-19: a critical advisory in development tools was patched nine
  days after the project's own 72-hour limit.
- 2026-12-19: the project owner set the kill switch. Asked on 2026-12-20, the owner said
  it was a precaution about spending, not a security incident. It was still set that day.
