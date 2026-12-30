- On a store that says where it keeps each item of a list (a chronicle with
  `getStateItemPlaces`, which no published release has yet), messages keep their
  content and larger metadata in the store until something reads them. Planning
  works from facts measured once per message and kept with the store's index.
  This takes effect from 5,000 messages (`CONTEXT_MANAGER_LIGHT_FROM`), and the
  newest 1,000 stay whole (`CONTEXT_MANAGER_WHOLE_TAIL`). Requests are the same.
  On every published chronicle nothing changes.
- `scripts/measure-messages.ts <store>` measures such a store's messages before
  its first start.
