import os from 'node:os';

// Expand libuv's worker threadpool before any sharp/fs threadpool work starts so
// multi-core CPUs don't bottleneck at Node's default of 4 threads during batch WebP compression.
if (!process.env.UV_THREADPOOL_SIZE) {
  const parallelism = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  process.env.UV_THREADPOOL_SIZE = String(Math.min(32, Math.max(8, parallelism || 8)));
}
