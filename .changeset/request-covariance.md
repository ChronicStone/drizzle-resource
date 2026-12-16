---
"drizzle-resource": patch
"@drizzle-resource/core": patch
---

A request typed for some of a resource's fields now passes to the resource: `QueryRequestInput<"status" | "id">` is assignable to `typeof resource.$infer.request`. The filter builder's members are method signatures, so a helper can build a request for the few fields it uses and hand it to the resource. A field the resource lacks is still a type error.
