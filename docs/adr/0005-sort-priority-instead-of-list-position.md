# Sort priority instead of a list position

A tenant wants to say which of its bookables come first in its lists and embeds, and until now nothing did: the HTML interface showed the bookables in reverse order of the database, the JSON interface in its order. We decided that every bookable carries a sort priority (glossary „Sortierpriorität“, `sortPriority`): a whole number from 0 to 100, higher stands further ahead, 50 by default, kept on the bookable and changed with it, by whoever may change the bookable. Saving is lenient: the entity rounds a value to a whole number, then holds it to 0..100, and makes a missing or non-numeric value 50 - in one place (`entities/bookable/sort-priority.js`), never an error. The alternative was an ordered list per tenant, maintained by drag and drop. We dropped it because of what the prototype (ECCdigital/tickets#1514) showed: dragging between two equal values leaves no number in between, so the whole list has to be renumbered - with 16 rooms one move changes 15 bookables - and beyond 101 bookables a position no longer holds in 0..100 at all. Fixed steps (low, normal, high) were dropped too: a value between two steps, such as 90 sent over the API, cannot be shown unambiguously.

## Consequences

- A bookable changes alone: setting its priority writes this one bookable, never its neighbours, and two bookables may share a value.
- Equal values need a tie-break, which the order of the bookables names (newest first); the priority alone is no total order.
- No new right: `manageBookables` with `updateAny` or `updateOwn` covers the field like any other.
- A bookable stored before the field reads as 50, before and after its migration, so the order does not change with the migration run.
- The field is public: the public projection (ADR 0003) decides records, not fields, and leaves it on.
