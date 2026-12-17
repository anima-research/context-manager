- The short proof that a kv-unified plan need not change runs its passes over
  the context graph in a function of their own. Before, they often ran in
  Bun's unoptimized code: on a made-up store of 350,000 messages a failing
  proof then took 0.7 to 0.8 s instead of 0.1 s. Its result is the same.
