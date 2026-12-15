- Adding a message no longer prices the whole history again: the
  post-strip estimates keep each message's price while the history only
  grows, and judge again only the messages that send an image. What a
  compile sends is unchanged. With `toolResultMaxLastN` replacing results,
  every message is still priced, since a new result can change an older one.
