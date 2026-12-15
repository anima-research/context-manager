- MessageStores on one store handle and message slot share one parsed copy of
  its messages, where each held its own. A write through any of them no longer
  makes the others read the whole slot again, and a lookup of an older message
  no longer makes chronicle keep a second, native copy of the slot.
