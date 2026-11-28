# 01. Product Opportunity Brief: merge duplicate companies in HighLevel

**Target:** HighLevel CRM, Companies (the "Businesses" object). **Team fit:** SDE III Backend, Contacts (Remote India).
**Status of the feature (checked 2026-11-28):** requested, not shipped.

## The problem

Agencies run HighLevel sub-accounts where companies arrive from many places: CSV imports, forms, integrations, and sales reps typing them in. The same business ends up as two or three company records ("Acme Plumbing", "ACME Plumbing, Inc.", a copy with no website). Contacts, opportunities and notes are then split across the copies, so nobody sees the full history of the account, and reports by company are wrong.

HighLevel can find look-alike records, but there is no way to merge two companies. The workaround is manual: move each contact, deal and note to one record by hand, then delete the other, and hope nothing was missed.

## Evidence

| Signal | Source |
|---|---|
| "Company Merge" request, 209 votes, open since January 2023, status **Planned** | [ideas.gohighlevel.com/company-object/p/company-merge](https://ideas.gohighlevel.com/company-object/p/company-merge) |
| A HighLevel staff reply on that request: "Merge is still on our roadmap" | same thread |
| Contacts can now belong to several companies (Labs feature, shipped 2026-10-27). Merging must now also dedupe those links | HighLevel changelog |
| Public API exposes company CRUD (`/businesses`), so an add-on can read and update companies | [HighLevel API docs: Businesses](https://marketplace.gohighlevel.com/docs/ghl/businesses/businesses/) |

What is *not* evidence: I have no data on how many duplicates a typical account has. The business impact below is reasoned, not measured.

## Proposed feature

A safe, reversible **company merge**, with detection built in:

```
Scan ──► Review candidates ──► Preview field by field ──► Merge ──► (Undo within 7 days)
 score each pair       pick survivor, choose        move contacts, deals,
 with reasons          the value per field          notes; delete the copy
```

1. **Find duplicates.** Score pairs on normalized domain, phone, address and name similarity. Count disagreement too, so two branches of one brand that share a website are not flagged.
2. **Preview.** Show every field side by side. Default: keep the non-empty value, and on conflict take the newer record's value. The user can override any field.
3. **Merge.** Re-point every contact, opportunity and note to the surviving company, dedupe multi-company contact links, apply the chosen fields, then delete the copy.
4. **Audit and undo.** Every merge is logged with who did it and what changed. Undo brings the copy back and moves its links back. It never overwrites edits made after the merge.

## Why HighLevel should care

- **Data trust:** account history in one place, and correct per-company reporting.
- **Less manual cleanup** for agencies, who run many sub-accounts and do this by hand today.
- **Safety is the hard part.** A merge touches many records through an API that can fail halfway. A merge that can leave data split, or cannot be undone, is worse than no merge. That is why this request needs backend design, not just a button.
- **It is already on their roadmap**, so this is a working proposal for a planned feature, not an unasked-for idea.

## Why this is worth building

It is the highest-scoring item in my research (Part 14: score 8.65 of 10). It has three years of public demand and a staff statement that it is planned. It belongs to the team that is hiring. It also exercises exactly the backend skills the role lists: data consistency across associations, idempotent jobs, retries, concurrency, and audit trails.
