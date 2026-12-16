---
"drizzle-resource": patch
"@drizzle-resource/vine": patch
"@drizzle-resource/zod": patch
"@drizzle-resource/valibot": patch
---

A validated request that names no search fields now keeps `fields: []`, and the engine searches the defaults the caller's `query.access` leaves. Before, the schema copied every default search field into the request, so a client whose access rule hides one default search field got a 403 on every plain list request.

The Vine schema also reads a `null` search value as an empty search. Adonis sends an empty string as `null` (`convertEmptyStringsToNull`), and the validated request used to come out without `search.value`.

`QueryRequestVineSchema` takes a second, optional type parameter for the payload's field keys. Widen it to `string` (`QueryRequestVineSchema<Field, string>`) for a client whose keys are not typed against the resource, such as a generic table, while the validated output stays typed.
