- With `kv-unified`, a summary that crosses a window edge could make its
  sources look unmerged and trigger an extra solve on every turn. Latent
  demand now skips groups whose sources all have stored parents. Mixed
  groups can still trigger a merge of their unmerged neighbours.
