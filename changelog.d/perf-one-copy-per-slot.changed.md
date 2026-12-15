- The managers that share a store handle and a message slot (a resident's, its
  subconscious's, an observer's) now share one parsed copy of the slot's
  messages, where each held its own. An append, edit or removal through any of
  them no longer makes the others read the whole slot again, and opening one
  more reads nothing. A message anywhere in the slot is read from that copy,
  so chronicle no longer builds a second, native copy of the slot for it.
